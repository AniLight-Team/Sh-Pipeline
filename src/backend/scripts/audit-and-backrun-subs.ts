import "dotenv/config";
import { and, desc, eq, gte, or, sql } from "drizzle-orm";
import { db, schema } from "../db/index.js";
import { INTERNAL_SECRET, PORT } from "../config.js";
import { PipelineEngineService } from "../engine/service.js";
import { resetRetryMetadata } from "../engine/job-scheduling.js";
import {
  classifyPastWeekSubEpisodes,
  type EpisodeSubAuditDecision,
  type SubAuditJobRow,
} from "../engine/sub-audit.js";

function parseArgs(argv: string[]) {
  let days = 7;
  let apply = false;
  let only: "all" | "bad_completed" | "failed" = "all";
  let json = false;
  let direct = false;
  let filterIds: Set<number> | null = null;

  for (const arg of argv) {
    if (arg === "--apply") apply = true;
    else if (arg === "--dry-run") apply = false;
    else if (arg === "--json") json = true;
    else if (arg === "--direct") direct = true;
    else if (arg.startsWith("--days=")) {
      const parsed = Number.parseInt(arg.slice("--days=".length), 10);
      if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 90) days = parsed;
    } else if (arg.startsWith("--only=")) {
      const val = arg.slice("--only=".length);
      if (val === "all" || val === "bad_completed" || val === "failed") only = val;
    } else if (arg.startsWith("--ids=")) {
      const ids = arg
        .slice("--ids=".length)
        .split(",")
        .map((x) => Number.parseInt(x.trim(), 10))
        .filter((n) => Number.isSafeInteger(n) && n > 0);
      if (ids.length > 0) filterIds = new Set(ids);
    }
  }

  return { days, apply, only, json, direct, filterIds };
}

function formatSubs(d: EpisodeSubAuditDecision): string {
  const subs = d.primaryJob.subtitles;
  if (subs.length === 0) return "none";
  return subs
    .map((s) => `${s.language || "?"}(${s.role})${s.isDefault ? "*" : ""}`)
    .join(", ");
}

async function isLocalPipelineApiHealthy(apiBase: string): Promise<boolean> {
  try {
    const res = await fetch(`${apiBase}/api/health`, { signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function enqueueStreamRefreshViaApiOrDirect(
  apiBase: string,
  useApi: boolean,
  decision: EpisodeSubAuditDecision,
  runTag: string,
): Promise<{ ok: boolean; detail: string }> {
  const job = decision.primaryJob.job;
  const requestId = `sub-eng-backrun-${runTag}-job-${job.id}`;
  const payload = {
    ...(job.anilistId ? { anilistId: job.anilistId } : {}),
    ...(job.animeId ? { animeId: job.animeId } : {}),
    ...(job.anidbId ? { anidbId: job.anidbId } : {}),
    kind: "stream_refresh" as const,
    requestId,
    episodes: [
      {
        episodeNumber: job.episodeNumber,
        types: ["sub" as const],
      },
    ],
    metadata: {
      ...(job.metadata?.primaryTitle ? { primaryTitle: job.metadata.primaryTitle } : {}),
      ...(job.metadata?.tsukihimeId ? { tsukihimeId: job.metadata.tsukihimeId } : {}),
      ...(job.metadata?.malId ? { malId: job.metadata.malId } : {}),
      ...(job.metadata?.totalEpisodes ? { totalEpisodes: job.metadata.totalEpisodes } : {}),
      backrunFromJobId: job.id,
      backrunReason: decision.primaryJob.reasons.join(",") || decision.category,
    },
  };

  if (useApi && INTERNAL_SECRET) {
    const res = await fetch(`${apiBase}/api/pipeline/enqueue`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-secret": INTERNAL_SECRET,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20_000),
    });
    const body = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) {
      return { ok: false, detail: `HTTP ${res.status}: ${body?.error || JSON.stringify(body)}` };
    }
    const newIds = (body.queuedJobs || []).map((q: any) => `#${q.id}`).join(", ");
    return {
      ok: true,
      detail: newIds
        ? `enqueued stream_refresh ${newIds} via API`
        : `skippedExisting=${body.skippedExisting ?? 0} via API`,
    };
  }

  const res = await PipelineEngineService.enqueue(payload);
  const newIds = res.queuedJobs.map((q) => `#${q.id}`).join(", ");
  return {
    ok: true,
    detail: newIds
      ? `enqueued stream_refresh ${newIds} in DB (will be picked up by pipeline heartbeat)`
      : `skippedExisting=${res.skippedExisting} in DB`,
  };
}

async function resetFailedOrBadStagedJob(
  apiBase: string,
  useApi: boolean,
  decision: EpisodeSubAuditDecision,
): Promise<{ ok: boolean; detail: string }> {
  const job = decision.primaryJob.job;
  const now = new Date();
  const nextMeta = resetRetryMetadata(job.metadata ?? undefined);
  // Clear any bad foreign torrent/manual state only for non-manual bad staged/failed jobs
  if (!decision.primaryJob.isManualOverride) {
    delete nextMeta.candidateTitle;
    delete nextMeta.skippedByPolicy;
  }

  const [updated] = await db
    .update(schema.pipelineJob)
    .set({
      status: "queued",
      batchId: null,
      lastError: null,
      attempt: 0,
      discoverAfter: null,
      stagedFilePath: null,
      stagedQualities: null,
      qualitiesPayload: null,
      torrentTitle: null,
      torrentMagnet: null,
      torrentId: null,
      subtitlesPayload: null,
      tracksConfig: null,
      metadata: nextMeta,
      heartbeatAt: now,
      updatedAt: now,
    })
    .where(and(eq(schema.pipelineJob.id, job.id), eq(schema.pipelineJob.status, job.status)))
    .returning();

  if (!updated) {
    return { ok: false, detail: `Job #${job.id} changed status while resetting` };
  }

  await PipelineEngineService.cleanupJobStagedFiles(job as any).catch(() => {});

  if (useApi) {
    const res = await fetch(`${apiBase}/api/jobs/${job.id}/retry`, {
      method: "POST",
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    if (res?.ok) {
      return { ok: true, detail: `cleared bad state & dispatched discovery via API for Job #${job.id}` };
    }
  }

  return {
    ok: true,
    detail: `cleared bad state & reset Job #${job.id} to 'queued' (pipeline heartbeat will dispatch discovery)`,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cutoff = new Date(Date.now() - args.days * 24 * 60 * 60 * 1000);

  await PipelineEngineService.ensureTables();

  const rows = await db
    .select()
    .from(schema.pipelineJob)
    .where(
      and(
        sql`${schema.pipelineJob.types} @> '["sub"]'::jsonb`,
        or(
          gte(schema.pipelineJob.createdAt, cutoff),
          gte(schema.pipelineJob.updatedAt, cutoff),
          gte(schema.pipelineJob.completedAt, cutoff),
        ),
      ),
    )
    .orderBy(desc(schema.pipelineJob.id));

  const decisions = classifyPastWeekSubEpisodes(rows as unknown as SubAuditJobRow[]);

  const counts: Record<string, number> = {};
  for (const d of decisions) counts[d.category] = (counts[d.category] || 0) + 1;

  const actionable = decisions.filter((d) => {
    if (args.filterIds && !args.filterIds.has(d.primaryJob.job.id)) return false;
    if (args.only === "bad_completed") {
      return d.category === "NEEDS_BACKRUN_BAD_COMPLETED" || d.category === "NEEDS_BACKRUN_BAD_STAGED";
    }
    if (args.only === "failed") {
      return d.category === "NEEDS_BACKRUN_FAILED";
    }
    return (
      d.category === "NEEDS_BACKRUN_BAD_COMPLETED" ||
      d.category === "NEEDS_BACKRUN_BAD_STAGED" ||
      d.category === "NEEDS_BACKRUN_FAILED"
    );
  });

  if (args.json && !args.apply) {
    console.log(
      JSON.stringify(
        {
          windowDays: args.days,
          cutoff: cutoff.toISOString(),
          totalSubJobsScanned: rows.length,
          summaryCounts: counts,
          actionable: actionable.map((d) => ({
            category: d.category,
            jobId: d.primaryJob.job.id,
            anilistId: d.anilistId,
            animeId: d.animeId,
            animeTitle: d.animeTitle,
            episodeNumber: d.episodeNumber,
            status: d.primaryJob.job.status,
            torrentTitle: d.primaryJob.job.torrentTitle,
            subtitles: d.primaryJob.subtitles,
            reasons: d.primaryJob.reasons,
            lastError: d.primaryJob.job.lastError,
          })),
          alreadyCorrected: decisions
            .filter((d) => d.category === "ALREADY_CORRECTED")
            .map((d) => ({
              healthyJobId: d.primaryJob.job.id,
              animeTitle: d.animeTitle,
              episodeNumber: d.episodeNumber,
              healthyTorrent: d.primaryJob.job.torrentTitle,
              priorBadJobIds: d.priorBadJobs.map((p) => p.job.id),
            })),
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`\n=== SUB ENGLISH-SUBTITLE AUDIT (past ${args.days} day(s), since ${cutoff.toISOString()}) ===`);
  console.log(`Scanned ${rows.length} 'sub' job(s) across ${decisions.length} unique episode(s).`);
  console.log("Summary:", counts);

  const printSection = (title: string, items: EpisodeSubAuditDecision[]) => {
    console.log(`\n--- ${title} (${items.length}) ---`);
    for (const d of items) {
      const j = d.primaryJob.job;
      console.log(
        `  [Job #${j.id}] ${d.animeTitle} (AniList #${d.anilistId ?? "n/a"}) Ep ${d.episodeNumber} | status=${j.status} | reasons=${d.primaryJob.reasons.join(",") || "none"}`,
      );
      if (j.torrentTitle) console.log(`      torrent: ${j.torrentTitle}`);
      console.log(`      subs:    ${formatSubs(d)}`);
      if (j.lastError) console.log(`      error:   ${j.lastError.slice(0, 180)}`);
      if (d.priorBadJobs.length > 0) {
        console.log(
          `      prior:   ${d.priorBadJobs.map((p) => `#${p.job.id}(${p.job.status}:${p.reasons.join("+")})`).join(", ")}`,
        );
      }
    }
  };

  printSection(
    "BAD COMPLETED SUB RELEASES (need stream_refresh)",
    decisions.filter((d) => d.category === "NEEDS_BACKRUN_BAD_COMPLETED"),
  );
  printSection(
    "BAD STAGED SUB RELEASES (need reset & re-discovery)",
    decisions.filter((d) => d.category === "NEEDS_BACKRUN_BAD_STAGED"),
  );
  printSection(
    "FAILED / SKIPPED SUB RELEASES (need re-discovery)",
    decisions.filter((d) => d.category === "NEEDS_BACKRUN_FAILED"),
  );
  printSection(
    "ALREADY CORRECTED BY NEWER HEALTHY JOB (protected / skipped)",
    decisions.filter((d) => d.category === "ALREADY_CORRECTED"),
  );

  if (!args.apply) {
    console.log(
      `\nDry run complete. ${actionable.length} episode(s) eligible for backrun. Re-run with '--apply' after deploying the fixed code to queue them.`,
    );
    return;
  }

  if (actionable.length === 0) {
    console.log("\nNo actionable episodes to backrun.");
    return;
  }

  const apiBase = `http://127.0.0.1:${PORT}`;
  const useApi = !args.direct && (await isLocalPipelineApiHealthy(apiBase));
  const runTag = new Date().toISOString().slice(0, 10);
  console.log(
    `\n=== APPLYING BACKRUN FOR ${actionable.length} EPISODE(S) (mode=${useApi ? `API ${apiBase}` : "direct DB"}) ===`,
  );

  let okCount = 0;
  let errCount = 0;

  for (const decision of actionable) {
    try {
      const res =
        decision.category === "NEEDS_BACKRUN_BAD_COMPLETED"
          ? await enqueueStreamRefreshViaApiOrDirect(apiBase, useApi, decision, runTag)
          : await resetFailedOrBadStagedJob(apiBase, useApi, decision);
      if (res.ok) {
        okCount++;
        console.log(`  [OK]   ${decision.animeTitle} Ep ${decision.episodeNumber}: ${res.detail}`);
      } else {
        errCount++;
        console.error(`  [ERR]  ${decision.animeTitle} Ep ${decision.episodeNumber}: ${res.detail}`);
      }
    } catch (err: any) {
      errCount++;
      console.error(
        `  [ERR]  ${decision.animeTitle} Ep ${decision.episodeNumber}: ${err?.message || err}`,
      );
    }
  }

  console.log(`\nBackrun finished: ${okCount} queued/reset, ${errCount} error(s).`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Sub audit/backrun failed:", err?.message || err);
    process.exit(1);
  });
