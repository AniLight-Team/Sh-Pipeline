import { ReleaseFilter } from "./release-filter.js";
import { SubtitleManager } from "./subtitles.manager.js";

export interface SubAuditJobRow {
  id: number;
  anilistId: number | null;
  animeId: number | null;
  anidbId: number | null;
  episodeNumber: number;
  status: string;
  types: string[] | null;
  torrentTitle: string | null;
  releaseGroup: string | null;
  knownTitles: string[] | null;
  lastError: string | null;
  metadata: Record<string, any> | null;
  subtitlesPayload: any[] | null;
  resultPayload: any | null;
  stagedFilePath?: string | null;
  stagedQualities?: Record<string, string> | null;
  batchId?: number | null;
  createdAt: Date | string;
  updatedAt: Date | string;
  completedAt: Date | string | null;
}

export interface AuditedSubtitleSummary {
  language: string;
  label: string;
  role: string;
  isDefault: boolean;
  isEnglish: boolean;
  isSigns: boolean;
}

export interface SubJobInspection {
  job: SubAuditJobRow;
  animeTitle: string;
  isManualOverride: boolean;
  hasForeignTitle: boolean;
  hasForeignBranding: boolean;
  lacksSubtitlesTitle: boolean;
  subtitles: AuditedSubtitleSummary[];
  hasEnglishDialogue: boolean;
  hasNonEnglishDefault: boolean;
  reasons: string[];
  isHealthyCompleted: boolean;
}

export type EpisodeAuditCategory =
  | "NEEDS_BACKRUN_BAD_COMPLETED"
  | "NEEDS_BACKRUN_BAD_STAGED"
  | "NEEDS_BACKRUN_FAILED"
  | "ALREADY_CORRECTED"
  | "IN_PROGRESS"
  | "HEALTHY";

export interface EpisodeSubAuditDecision {
  episodeKey: string;
  anilistId: number | null;
  animeId: number | null;
  anidbId: number | null;
  animeTitle: string;
  episodeNumber: number;
  category: EpisodeAuditCategory;
  primaryJob: SubJobInspection;
  priorBadJobs: SubJobInspection[];
  allJobs: SubJobInspection[];
  reason: string;
}

function toTimestamp(value: Date | string | null | undefined): number {
  if (!value) return 0;
  const ts = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(ts) ? ts : 0;
}

function isSignsSubtitle(role: string | null | undefined, label: string | null | undefined, language: string): boolean {
  if (String(role || "").toLowerCase() === "signs") return true;
  if (/-signs(?:-\d+)?$/i.test(language)) return true;
  const lbl = String(label || "").toLowerCase();
  return /\b(?:signs?|songs?|forced|typeset)\b/i.test(lbl) && !/\b(?:full|dialogue|sdh|cc)\b/i.test(lbl);
}

function isEnglishTrack(language: string, label: string): boolean {
  if (SubtitleManager.isEnglishLanguageCode(language)) return true;
  const raw = language.trim().toLowerCase();
  if (!raw || raw === "und" || /^sub\d+$/.test(raw)) {
    return SubtitleManager.inferLanguageFromTitle(label) === "en";
  }
  return false;
}

export function extractJobSubTracks(job: SubAuditJobRow): AuditedSubtitleSummary[] {
  const tracks: AuditedSubtitleSummary[] = [];
  const rawPayload = Array.isArray(job.subtitlesPayload) ? job.subtitlesPayload : [];
  const subRecords = rawPayload.filter((r) => !r?.type || r.type === "sub");

  if (subRecords.length > 0) {
    for (const r of subRecords) {
      const language = String(r.language || r.lang || "").trim();
      const label = String(r.label || r.title || "").trim();
      const role = String(r.role || "dialogue").trim().toLowerCase();
      tracks.push({
        language,
        label,
        role,
        isDefault: Boolean(r.default_sub || r.isDefault),
        isEnglish: isEnglishTrack(language, label),
        isSigns: isSignsSubtitle(role, label, language),
      });
    }
    return tracks;
  }

  const rp = job.resultPayload;
  if (!rp || typeof rp !== "object") return tracks;

  const candidates: any[] = [];
  if (Array.isArray(rp.allTrackPayloads)) {
    for (const tp of rp.allTrackPayloads) {
      if (tp?.type === "sub" && Array.isArray(tp.subtitles)) {
        candidates.push(...tp.subtitles);
      }
    }
  }
  if (candidates.length === 0 && (rp.type === "sub" || !rp.type) && Array.isArray(rp.subtitles)) {
    candidates.push(...rp.subtitles);
  }

  for (const s of candidates) {
    const language = String(s.language || s.lang || "").trim();
    const label = String(s.label || s.title || "").trim();
    const role = String(s.role || "dialogue").trim().toLowerCase();
    tracks.push({
      language,
      label,
      role,
      isDefault: Boolean(s.isDefault || s.default_sub),
      isEnglish: isEnglishTrack(language, label),
      isSigns: isSignsSubtitle(role, label, language),
    });
  }

  return tracks;
}

export function inspectSubJob(job: SubAuditJobRow): SubJobInspection {
  const meta = job.metadata ?? {};
  const animeTitle =
    meta.primaryTitle ||
    meta.animeTitle ||
    (Array.isArray(job.knownTitles) && job.knownTitles[0]) ||
    `AniList #${job.anilistId ?? job.animeId ?? job.id}`;
  const isManualOverride = Boolean(meta.manualTsukihimeTorrentId || meta.manualTorrentId);
  const title = (job.torrentTitle || "").trim();
  const knownTitles = Array.isArray(job.knownTitles) ? job.knownTitles : [animeTitle];

  const parsed = title
    ? ReleaseFilter.parseTitle(title, knownTitles, job.releaseGroup ? { title, group_name: job.releaseGroup } : undefined)
    : null;

  const hasForeignTitle = Boolean(parsed?.isForeign);
  const hasForeignBranding = Boolean(parsed?.hasForeignBranding);
  const lacksSubtitlesTitle = Boolean(parsed?.lacksSubtitles);

  const subtitles = extractJobSubTracks(job);
  const hasEnglishDialogue = subtitles.some((s) => s.isEnglish && !s.isSigns);
  const defaultTrack = subtitles.find((s) => s.isDefault);
  const hasNonEnglishDefault = Boolean(defaultTrack && !defaultTrack.isEnglish);

  const reasons: string[] = [];
  if (hasForeignTitle) reasons.push("foreign_torrent_title");
  if (hasForeignBranding) reasons.push("foreign_branded_release");
  if (lacksSubtitlesTitle && !hasForeignTitle) reasons.push("unsubbed_or_raw_title");

  if (job.status === "completed") {
    if (subtitles.length === 0) {
      reasons.push("no_subtitles_recorded");
    } else if (!hasEnglishDialogue) {
      const hasAnyEnglish = subtitles.some((s) => s.isEnglish);
      reasons.push(hasAnyEnglish ? "english_signs_only" : "no_english_subtitles");
    }
    if (hasNonEnglishDefault && defaultTrack) {
      reasons.push(`non_english_default:${defaultTrack.language || "unknown"}`);
    }
  } else if (job.status === "staged") {
    if (subtitles.length > 0 && !hasEnglishDialogue) {
      reasons.push("staged_without_english_subtitles");
    }
    if (hasNonEnglishDefault && defaultTrack) {
      reasons.push(`staged_non_english_default:${defaultTrack.language || "unknown"}`);
    }
  } else if (job.status === "failed" || job.status === "skipped") {
    reasons.push(`status_${job.status}`);
  }

  // A completed job is healthy if it has usable English dialogue/SDH subtitles with an English default
  // AND isn't a foreign/SUBFRENCH release (unless the operator manually pinned it AND English dialogue verified).
  const isHealthyCompleted =
    job.status === "completed" &&
    hasEnglishDialogue &&
    !hasNonEnglishDefault &&
    (isManualOverride || (!hasForeignTitle && !hasForeignBranding && !lacksSubtitlesTitle));

  return {
    job,
    animeTitle: String(animeTitle),
    isManualOverride,
    hasForeignTitle,
    hasForeignBranding,
    lacksSubtitlesTitle,
    subtitles,
    hasEnglishDialogue,
    hasNonEnglishDefault,
    reasons,
    isHealthyCompleted,
  };
}

export function episodeKeyForJob(job: Pick<SubAuditJobRow, "anilistId" | "animeId" | "anidbId" | "episodeNumber" | "id">): string {
  if (job.anilistId) return `anilist:${job.anilistId}:ep:${job.episodeNumber}`;
  if (job.animeId) return `anime:${job.animeId}:ep:${job.episodeNumber}`;
  if (job.anidbId) return `anidb:${job.anidbId}:ep:${job.episodeNumber}`;
  return `job:${job.id}:ep:${job.episodeNumber}`;
}

export function classifyPastWeekSubEpisodes(jobs: SubAuditJobRow[]): EpisodeSubAuditDecision[] {
  const relevant = jobs.filter((job) => {
    const types = Array.isArray(job.types) ? job.types : [];
    if (!types.includes("sub")) return false;
    const kind = job.metadata?.kind;
    if (kind === "quality_backfill") return false;
    return true;
  });

  const groups = new Map<string, SubAuditJobRow[]>();
  for (const job of relevant) {
    const key = episodeKeyForJob(job);
    const list = groups.get(key) ?? [];
    list.push(job);
    groups.set(key, list);
  }

  const decisions: EpisodeSubAuditDecision[] = [];

  for (const [episodeKey, groupJobs] of groups.entries()) {
    const sorted = [...groupJobs].sort((a, b) => {
      const timeDiff =
        Math.max(toTimestamp(b.completedAt), toTimestamp(b.updatedAt), toTimestamp(b.createdAt)) -
        Math.max(toTimestamp(a.completedAt), toTimestamp(a.updatedAt), toTimestamp(a.createdAt));
      return timeDiff !== 0 ? timeDiff : b.id - a.id;
    });
    const inspected = sorted.map(inspectSubJob);

    const completed = inspected.filter((i) => i.job.status === "completed");
    const newestCompleted = completed[0];
    const activeJob = inspected.find((i) =>
      ["queued", "downloading", "encoding", "download_paused"].includes(i.job.status),
    );
    const stagedJob = inspected.find((i) => i.job.status === "staged");
    const badStaged = stagedJob && (
      stagedJob.hasForeignTitle ||
      stagedJob.hasForeignBranding ||
      stagedJob.lacksSubtitlesTitle ||
      (stagedJob.subtitles.length > 0 && !stagedJob.hasEnglishDialogue) ||
      stagedJob.hasNonEnglishDefault
    );

    const priorBadJobs = inspected.filter(
      (i) =>
        i !== newestCompleted &&
        (i.job.status === "failed" ||
          i.job.status === "skipped" ||
          (i.job.status === "completed" && !i.isHealthyCompleted) ||
          i.hasForeignTitle ||
          i.hasForeignBranding),
    );

    const head = newestCompleted ?? activeJob ?? stagedJob ?? inspected[0];
    const base = {
      episodeKey,
      anilistId: head.job.anilistId,
      animeId: head.job.animeId,
      anidbId: head.job.anidbId,
      animeTitle: head.animeTitle,
      episodeNumber: head.job.episodeNumber,
      allJobs: inspected,
    };

    if (activeJob) {
      decisions.push({
        ...base,
        category: "IN_PROGRESS",
        primaryJob: activeJob,
        priorBadJobs,
        reason: `Active job #${activeJob.job.id} (${activeJob.job.status}) is already in progress.`,
      });
      continue;
    }

    if (badStaged && stagedJob) {
      decisions.push({
        ...base,
        category: "NEEDS_BACKRUN_BAD_STAGED",
        primaryJob: stagedJob,
        priorBadJobs,
        reason: `Staged job #${stagedJob.job.id} has suspicious/non-English sub release (${stagedJob.reasons.join(", ")}).`,
      });
      continue;
    }

    if (stagedJob) {
      decisions.push({
        ...base,
        category: "IN_PROGRESS",
        primaryJob: stagedJob,
        priorBadJobs,
        reason: `Staged job #${stagedJob.job.id} has verified English subtitles awaiting encode.`,
      });
      continue;
    }

    if (newestCompleted) {
      if (newestCompleted.isHealthyCompleted) {
        if (priorBadJobs.length > 0) {
          decisions.push({
            ...base,
            category: "ALREADY_CORRECTED",
            primaryJob: newestCompleted,
            priorBadJobs,
            reason: `Already corrected by Job #${newestCompleted.job.id}${newestCompleted.isManualOverride ? " (manual override)" : ""} with verified English subtitles; ${priorBadJobs.length} earlier bad/failed attempt(s) skipped.`,
          });
        } else {
          decisions.push({
            ...base,
            category: "HEALTHY",
            primaryJob: newestCompleted,
            priorBadJobs: [],
            reason: `Healthy completed sub release (Job #${newestCompleted.job.id}).`,
          });
        }
      } else {
        decisions.push({
          ...base,
          category: "NEEDS_BACKRUN_BAD_COMPLETED",
          primaryJob: newestCompleted,
          priorBadJobs,
          reason: `Completed Job #${newestCompleted.job.id} failed English subtitle audit (${newestCompleted.reasons.join(", ")}).`,
        });
      }
      continue;
    }

    const latest = inspected[0];
    decisions.push({
      ...base,
      category: "NEEDS_BACKRUN_FAILED",
      primaryJob: latest,
      priorBadJobs: inspected.slice(1),
      reason: `No healthy completed sub release; latest Job #${latest.job.id} is '${latest.job.status}'${latest.job.lastError ? `: ${latest.job.lastError.slice(0, 140)}` : ""}.`,
    });
  }

  const order: Record<EpisodeAuditCategory, number> = {
    NEEDS_BACKRUN_BAD_COMPLETED: 0,
    NEEDS_BACKRUN_BAD_STAGED: 1,
    NEEDS_BACKRUN_FAILED: 2,
    ALREADY_CORRECTED: 3,
    IN_PROGRESS: 4,
    HEALTHY: 5,
  };

  return decisions.sort(
    (a, b) =>
      order[a.category] - order[b.category] ||
      b.primaryJob.job.id - a.primaryJob.job.id,
  );
}
