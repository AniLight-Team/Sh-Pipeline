import { inngest } from "../client.js";
import { db, schema } from "../../db/index.js";
import { eq, inArray, lt, and, asc, sql } from "drizzle-orm";
import { PipelineEngineService } from "../../engine/service.js";
import {
  MAX_JOB_ATTEMPTS,
  MAX_BATCH_ATTEMPTS,
  KIRA_DISCOVERY_CONCURRENCY,
  KAGGLE_COMPUTE_MODE,
} from "../../config.js";
import { log } from "../../utils/logger.js";
import { discoveryEvent, queuedDiscoveryCondition } from "../../engine/job-scheduling.js";

export const recoveryWatchdogFn = inngest.createFunction(
  {
    id: "pipeline-recovery-watchdog",
    name: "Pipeline Stage 4: Self-Healing, Re-Attachment & Callback Watchdog",
    concurrency: {
      limit: 1,
    },
    retries: 1,
    triggers: [
      { cron: "*/2 * * * *" },
      { event: "pipeline/recovery.run" },
    ],
  },
  async ({ step }: any) => {
    const plan = await step.run("reconcile-pipeline-state", async () => {
      await PipelineEngineService.ensureTables();
      PipelineEngineService.markWatchdogRun();

      const now = Date.now();
      const twoMinsAgo = new Date(now - 2 * 60 * 1000);
      const eightMinsAgo = new Date(now - 8 * 60 * 1000);
      const tenMinsAgo = new Date(now - 10 * 60 * 1000);
      const maxRuntimeHours = KAGGLE_COMPUTE_MODE === "cpu" ? 11.5 : 6;
      const maxRuntimeMs = maxRuntimeHours * 3600 * 1000;

      // 0. Poll Kaggle account health if due, reconcile any stuck 'encoding' jobs/batches,
      //    drain Pipeline 1 (2-at-a-time VM Direct-Remux queue), and drain On-VM CPU fallback if all Kaggle accounts are degraded
      await PipelineEngineService.checkAllKaggleAccountsHealthIfDue({ reason: "watchdog" }).catch(() => {});
      await PipelineEngineService.reconcileStuckEncodingStates({ liveKaggleCheck: false });
      await PipelineEngineService.drainVmRemuxQueue();
      await PipelineEngineService.drainVmCpuFallbackQueue();

      // 1. Recover orphaned "queued" jobs that haven't transitioned to downloading after >2m
      const orphanedQueuedJobs = await db
        .select()
        .from(schema.pipelineJob)
        .where(
          and(
            queuedDiscoveryCondition(),
            lt(schema.pipelineJob.updatedAt, twoMinsAgo),
          ),
        )
        .orderBy(sql`${schema.pipelineJob.discoverAfter} asc nulls first`, asc(schema.pipelineJob.updatedAt), asc(schema.pipelineJob.id))
        .limit(KIRA_DISCOVERY_CONCURRENCY);

      // 2. Recover hung "downloading" jobs (no heartbeat for >10m, e.g. after service restart)
      const hungDownloadingJobs = await db
        .select()
        .from(schema.pipelineJob)
        .where(
          and(
            eq(schema.pipelineJob.status, "downloading"),
            lt(schema.pipelineJob.heartbeatAt, tenMinsAgo),
          ),
        );

      const jobsToRediscover: typeof orphanedQueuedJobs = [...orphanedQueuedJobs];

      for (const hj of hungDownloadingJobs) {
        if (hj.attempt < MAX_JOB_ATTEMPTS) {
          log.warn(
            "Watchdog",
            `Recovering hung downloading Job #${hj.id} (attempt ${hj.attempt + 1}/${MAX_JOB_ATTEMPTS})`,
          );
          const [resetJob] = await db
            .update(schema.pipelineJob)
            .set({
              status: "queued",
              attempt: hj.attempt + 1,
              heartbeatAt: new Date(),
              updatedAt: new Date(),
            })
            .where(and(eq(schema.pipelineJob.id, hj.id), eq(schema.pipelineJob.status, "downloading"), lt(schema.pipelineJob.heartbeatAt, tenMinsAgo)))
            .returning();
          if (resetJob) jobsToRediscover.push(resetJob);
        } else {
          await db
            .update(schema.pipelineJob)
            .set({
              status: "failed",
              lastError: "Download timed out on watchdog after max attempts",
              updatedAt: new Date(),
            })
            .where(and(eq(schema.pipelineJob.id, hj.id), eq(schema.pipelineJob.status, "downloading"), lt(schema.pipelineJob.heartbeatAt, tenMinsAgo)));
        }
      }

      // 3. Inspect active batches with stale heartbeats (>8m) and not currently executing in-process
      const staleBatches = await db
        .select()
        .from(schema.pipelineBatch)
        .where(
          and(
            inArray(schema.pipelineBatch.status, ["uploading", "waiting_dataset", "kernel_running"]),
            lt(schema.pipelineBatch.heartbeatAt, eightMinsAgo),
          ),
        );

      const batchesToResume: number[] = [];
      let expiredBatchCount = 0;

      for (const sb of staleBatches) {
        if (PipelineEngineService.isBatchCurrentlyExecutingInProcess(sb.id)) {
          continue;
        }
        const runtimeMs = sb.startedAt ? now - sb.startedAt.getTime() : 0;
        if (runtimeMs < maxRuntimeMs && sb.attempt <= MAX_BATCH_ATTEMPTS) {
          log.info(
            "Watchdog",
            `Re-attaching stale Batch #${sb.id} (status: ${sb.status}, kernel: ${sb.kernelSlug || "none"})`,
          );
          await db
            .update(schema.pipelineBatch)
            .set({ heartbeatAt: new Date(), updatedAt: new Date() })
            .where(eq(schema.pipelineBatch.id, sb.id));
          batchesToResume.push(sb.id);
        } else {
          expiredBatchCount++;
          await PipelineEngineService.handleBatchFailure(
            sb.id,
            `Batch timed out (>${maxRuntimeHours}h max runtime) on watchdog reconciliation`,
          );
        }
      }

      // 4. Find any batches in "created" status waiting for execution
      const pendingCreatedBatches = await db
        .select({ id: schema.pipelineBatch.id })
        .from(schema.pipelineBatch)
        .where(eq(schema.pipelineBatch.status, "created"));

      const pendingBatchIds = pendingCreatedBatches
        .map((b) => b.id)
        .filter((id) => !PipelineEngineService.isBatchCurrentlyExecutingInProcess(id));

      // 5. Seal eligible staged GPU jobs (respecting 10-item cap / 10GB cap / 30m window / 90s GPU idle settle)
      const newlySealedIds = await PipelineEngineService.sealAvailableBatches({
        forceFlush: false,
      });

      // 6. Retry any completed job callbacks that failed while Main Backend (localhost:4000) was restarting
      const redeliveredCallbacks = await PipelineEngineService.retryPendingCallbacks();

      // 6b. Periodically sweep orphaned local staging folders/files & Kaggle kira-batch-* datasets / enc-batch-* notebooks
      const stagedSweep = await PipelineEngineService.cleanupOrphanedStagedFilesIfDue({
        minAgeMinutes: 20,
      });
      const kaggleSweep = await PipelineEngineService.cleanupOrphanedKaggleResourcesIfDue({
        maxDeletesPerAccount: 25,
        minAgeMinutes: 20,
      });

      // 7. Only dispatch queued jobs if staging buffer is below the 56 GB limit and not already actively running in-process
      const cap = await PipelineEngineService.checkStorageCapacityForDownload();
      const jobsAllowedToDispatch = cap.allowed
        ? jobsToRediscover
            .filter((j) => !PipelineEngineService.isJobDiscoveringInProcess(j.id))
            .slice(0, KIRA_DISCOVERY_CONCURRENCY)
        : [];

      const allBatchIdsToDispatch = Array.from(
        new Set([...batchesToResume, ...pendingBatchIds, ...newlySealedIds]),
      );

      return {
        rediscoveredJobs: jobsAllowedToDispatch.map(job => discoveryEvent(job, "watchdog")),
        reattachedBatchCount: batchesToResume.length,
        expiredBatchCount,
        dispatchedBatchIds: allBatchIdsToDispatch,
        redeliveredCallbacks,
        stagedCleanedFiles: stagedSweep.deletedCount,
        kaggleCleanedDatasets: kaggleSweep.deletedDatasets,
        kaggleCleanedKernels: kaggleSweep.deletedKernels,
      };
    });

    // Dispatch rediscovered jobs
    for (const event of plan.rediscoveredJobs) {
      await step.sendEvent(`watchdog-discover-job-${event.data.jobId}`, event);
    }

    // Dispatch created / re-attached / newly sealed batches
    for (const bId of plan.dispatchedBatchIds) {
      await step.sendEvent(`dispatch-watchdog-batch-${bId}`, {
        name: "pipeline/batch.execute",
        id: `pipeline-batch-${bId}-watchdog-${Date.now()}`,
        data: { batchId: bId },
      });
      log.info("Watchdog", `Dispatched execution / re-attachment event for Batch #${bId}`);
    }

    log.info(
      "Watchdog",
      `Reconciliation complete: jobs=${plan.rediscoveredJobs.length}, batches=${plan.dispatchedBatchIds.length}, callbacks=${plan.redeliveredCallbacks}`,
    );
    return { status: "reconciled", plan };
  },
);
