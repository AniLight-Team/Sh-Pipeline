import { NonRetriableError } from "inngest";
import { inngest } from "../client.js";
import { db, schema } from "../../db/index.js";
import { eq, asc } from "drizzle-orm";
import { PipelineEngineService } from "../../engine/service.js";
import {
  getMaxConcurrentBatches,
  KIRA_VM_MAX_CONCURRENT_BATCHES,
  KIRA_DISCOVERY_CONCURRENCY,
  KAGGLE_COMPUTE_MODE,
  KAGGLE_MAX_QUEUED_MINUTES,
} from "../../config.js";
import { log } from "../../utils/logger.js";
import { discoveryEvent, queuedDiscoveryCondition } from "../../engine/job-scheduling.js";

export const batchExecuteFn = inngest.createFunction(
  {
    id: "pipeline-batch-execute",
    name: `Pipeline Stage 3: VM Direct-Remux & Kaggle ${KAGGLE_COMPUTE_MODE === "cpu" ? "CPU" : "GPU"} Batch Executor`,
    concurrency: [
      // Allow up to (Kaggle Accounts * maxPerAccount + VM Direct Remux slots) batches to run concurrently
      { limit: Math.max(6, getMaxConcurrentBatches() + KIRA_VM_MAX_CONCURRENT_BATCHES) },
      // Strictly prevent the same batchId from ever executing twice concurrently
      { limit: 1, key: "event.data.batchId" },
    ],
    retries: 2,
    triggers: [{ event: "pipeline/batch.execute" }],
    onFailure: async ({ event, error }: any) => {
      const batchId = Number(event?.data?.event?.data?.batchId || event?.data?.batchId);
      if (batchId && !isNaN(batchId)) {
        await PipelineEngineService.handleBatchFailure(
          batchId,
          error?.message || "Batch execution exhausted retries",
        );
        // Immediately wake recovery watchdog so re-staged jobs seal & retry onto another healthy Kaggle account
        await inngest
          .send({
            name: "pipeline/recovery.run",
            id: `pipeline-recovery-batch-fail-${batchId}-${Date.now()}`,
            data: { reason: "batch_failure_retry", failedBatchId: batchId },
          })
          .catch(() => {});
      }
    },
  },
  async ({ event, step }: any) => {
    const batchId = Number(event.data.batchId);

    const batchInfo = await step.run("inspect-batch-mode", async () => {
      await PipelineEngineService.ensureTables();
      const batch = await db.query.pipelineBatch.findFirst({
        where: eq(schema.pipelineBatch.id, batchId),
      });
      if (!batch) {
        return { exists: false, isVmRemux: false, status: "not_found" };
      }
      return {
        exists: true,
        isVmRemux: PipelineEngineService.isBatchVmRemux(batch),
        status: batch.status,
      };
    });

    if (!batchInfo.exists || batchInfo.status === "completed" || batchInfo.status === "failed") {
      return { status: "already_completed_or_missing", batchId };
    }

    if (batchInfo.isVmRemux) {
      log.info("BatchExecuteFn", `Starting VM Direct-Remux execution (-c:v copy) for Batch #${batchId}`);
      await step.run("execute-vm-direct-remux-batch", async () => {
        await PipelineEngineService.executeVmRemuxBatch(batchId);
      });
    } else {
      const isCpuMode = KAGGLE_COMPUTE_MODE === "cpu";
      const computeLabel = isCpuMode ? "CPU" : "GPU";
      log.info("BatchExecuteFn", `Starting durable multi-step ${computeLabel} execution for Batch #${batchId}`);

      // Phase 1: Prepare manifest & upload dataset to Kaggle GCS (idempotent if already uploaded)
      const prep = await step.run("phase-1-upload-dataset", async () => {
        return await PipelineEngineService.prepareAndUploadBatchDataset(batchId);
      });

      if (prep.empty) {
        return { status: "empty_skipped", batchId };
      }

      // Phase 2: Wait for Kaggle to finish indexing the dataset so /kaggle/input is guaranteed ready
      await step.run("phase-2-wait-dataset-ready", async () => {
        await PipelineEngineService.waitBatchDatasetReady(batchId);
      });

      // Phase 3: Push Kaggle kernel (or re-attach if kernel is already running after a server restart)
      await step.run("phase-3-push-gpu-kernel", async () => {
        await PipelineEngineService.pushBatchKernel(batchId);
      });

      // Phase 4: Durable non-blocking polling loop (paced at 75s intervals to avoid Kaggle 429 rate limits)
      let kernelCompleted = false;
      let hasEnteredRunning = false;
      let consecutiveQueuedPolls = 0;
      const pollIntervalSec = 75;
      const maxPolls = isCpuMode ? 504 : 260; // CPU: 504*75s = 10.5h (inside 12h cap); GPU: 260*75s = ~5.4h
      const timeoutLabel = isCpuMode ? "10.5 hours" : "5.4 hours";
      const maxQueuedPolls = Math.max(4, Math.ceil((KAGGLE_MAX_QUEUED_MINUTES * 60) / pollIntervalSec));

      for (let pollIdx = 1; pollIdx <= maxPolls; pollIdx++) {
        await step.sleep(`wait-kernel-poll-${pollIdx}`, "75s");

        const progress = await step.run(`check-kernel-poll-${pollIdx}`, async () => {
          return await PipelineEngineService.checkBatchKernelProgress(batchId);
        });

        if (progress.state === "completed") {
          kernelCompleted = true;
          break;
        }

        if (progress.state === "failed") {
          const errMsg = progress.errorDetail || `Kaggle ${computeLabel} kernel failed with status: ${progress.rawStatus}`;
          const preserveAttempts =
            progress.rawStatus === "account_rotated" ||
            progress.rawStatus === "auth_or_permission_error";
          await step.run(`cleanup-failed-batch-${pollIdx}`, async () => {
            await PipelineEngineService.handleBatchFailure(batchId, errMsg, {
              preserveJobAttempts: preserveAttempts,
            });
          });
          await step.sendEvent(`trigger-recovery-after-failure-${pollIdx}`, {
            name: "pipeline/recovery.run",
            id: `pipeline-recovery-failed-${batchId}-${pollIdx}`,
            data: { reason: "kernel_failed_retry", failedBatchId: batchId },
          });
          throw new NonRetriableError(errMsg);
        }

        if (progress.rawStatus === "queued" && !hasEnteredRunning) {
          consecutiveQueuedPolls++;
          if (consecutiveQueuedPolls >= maxQueuedPolls) {
            const queuedMinutes = Math.round((consecutiveQueuedPolls * pollIntervalSec) / 60);
            const stalledMsg = isCpuMode
              ? `Kaggle CPU kernel stuck in 'queued' on @${progress.kaggleUsername || "unknown"} for ${queuedMinutes}m (Kaggle CPU scheduler stall or account session lock)`
              : `Kaggle GPU kernel stuck in 'queued' on @${progress.kaggleUsername || "unknown"} for ${queuedMinutes}m (likely weekly GPU quota exhausted or Kaggle scheduler stall)`;
            await step.run(`cleanup-queued-stall-batch-${pollIdx}`, async () => {
              PipelineEngineService.markKaggleAccountQueueStalled(progress.kaggleUsername || null);
              await PipelineEngineService.handleBatchFailure(batchId, stalledMsg, {
                preserveJobAttempts: true,
              });
            });
            await step.sendEvent(`trigger-recovery-after-stall-${pollIdx}`, {
              name: "pipeline/recovery.run",
              id: `pipeline-recovery-stall-${batchId}-${pollIdx}`,
              data: { reason: "queued_stall_retry", failedBatchId: batchId },
            });
            throw new NonRetriableError(stalledMsg);
          }
        } else if (progress.rawStatus && progress.rawStatus !== "queued" && progress.rawStatus !== "polling_transient_err") {
          hasEnteredRunning = true;
          consecutiveQueuedPolls = 0;
        }
      }

      if (!kernelCompleted) {
        const timeoutMsg = `Kaggle ${computeLabel} kernel timed out after ${timeoutLabel}`;
        await step.run("cleanup-timeout-batch", async () => {
          await PipelineEngineService.handleBatchFailure(batchId, timeoutMsg);
        });
        await step.sendEvent("trigger-recovery-after-timeout", {
          name: "pipeline/recovery.run",
          id: `pipeline-recovery-timeout-${batchId}`,
          data: { reason: "kernel_timeout_retry", failedBatchId: batchId },
        });
        throw new NonRetriableError(timeoutMsg);
      }

      // Phase 5: Fetch output, persist results, deliver Main Backend callbacks, and clean up Kaggle & local staging
      await step.run("phase-5-finalize-and-callbacks", async () => {
        await PipelineEngineService.finalizeCompletedBatch(batchId);
      });
    }

    // Phase 6: Check if next available batch(es) can be sealed and dispatched, drain VM remux slots, AND wake up any queued downloads waiting on the 56 GB limit
    const drainResult = await step.run("phase-6-drain-next-batch-slots", async () => {
      await PipelineEngineService.drainVmRemuxQueue();
      await PipelineEngineService.drainVmCpuFallbackQueue();

      const existingCreated = await db
        .select({ id: schema.pipelineBatch.id })
        .from(schema.pipelineBatch)
        .where(eq(schema.pipelineBatch.status, "created"));

      const existingIds = existingCreated.map((b) => b.id);

      const newlySealed = await PipelineEngineService.sealAvailableBatches({
        forceFlush: false,
        triggerReason: "slot_freed_drain",
      });

      const cap = await PipelineEngineService.checkStorageCapacityForDownload();
      let resumedJobs: ReturnType<typeof discoveryEvent>[] = [];

      if (cap.allowed) {
        const queuedRows = await db
          .select()
          .from(schema.pipelineJob)
          .where(queuedDiscoveryCondition())
          .orderBy(asc(schema.pipelineJob.id))
          .limit(KIRA_DISCOVERY_CONCURRENCY);

        resumedJobs = queuedRows.map(job => discoveryEvent(job, "batch-freed"));
      }

      return {
        nextBatches: Array.from(new Set([...existingIds, ...newlySealed])),
        resumedJobs,
      };
    });

    for (const nextId of drainResult.nextBatches) {
      await step.sendEvent(`dispatch-next-batch-${nextId}`, {
        name: "pipeline/batch.execute",
        id: `pipeline-batch-${nextId}-${Date.now()}`,
        data: { batchId: nextId },
      });
    }

    for (const event of drainResult.resumedJobs) {
      await step.sendEvent(`resume-queued-job-${event.data.jobId}`, event);
    }

    return {
      status: "completed",
      batchId,
      mode: batchInfo.isVmRemux ? "vm_remux" : "kaggle_gpu",
      triggeredNextCount: drainResult.nextBatches.length,
      resumedJobsCount: drainResult.resumedJobs.length,
    };
  },
);
