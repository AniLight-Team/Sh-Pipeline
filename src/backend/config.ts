import fs from "fs";
import os from "os";
import path from "path";
import dotenv from "dotenv";
import type { HuggingFaceAccount, KaggleAccount } from "./engine/types.js";

dotenv.config();

export class TorrentEntryNotFoundException extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TorrentEntryNotFoundException";
  }
}

export class TorrentDownloadTooSlowException extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TorrentDownloadTooSlowException";
  }
}

// ── Service & Networking Configuration ──────────────────────────
export const PORT = parseInt(
  process.env.PIPELINE_PORT ||
    (process.env.PORT && process.env.PORT !== "3000" ? process.env.PORT : "4050"),
  10,
);
export const HOST = process.env.HOST || "0.0.0.0";
export const NODE_ENV = process.env.NODE_ENV || "development";
export const IS_PROD = NODE_ENV === "production";
export const MAIN_BACKEND_URL = (process.env.MAIN_BACKEND_URL || "http://127.0.0.1:4000").replace(/\/+$/, "");
export const INNGEST_BASE_URL = (process.env.INNGEST_BASE_URL || "http://127.0.0.1:8288").replace(/\/+$/, "");
export const INTERNAL_SECRET = process.env.INTERNAL_SECRET || "";
export const DATABASE_URL = process.env.DATABASE_URL || "";

// ── Captions Cloudflare R2 Credentials ─────────────────────────
export const CAPTIONS_STORAGE_DRIVER: "local" | "r2" =
  (process.env.CAPTIONS_STORAGE_DRIVER || "local").toLowerCase() === "r2" ? "r2" : "local";
export const CAPTIONS_STORAGE_DIR = process.env.CAPTIONS_STORAGE_DIR || "/srv/anilight-captions";
export const CAPTIONS_R2_ACCOUNT_ID = process.env.CAPTIONS_R2_ACCOUNT_ID || "";
export const CAPTIONS_R2_ACCESS_KEY_ID = process.env.CAPTIONS_R2_ACCESS_KEY_ID || "";
export const CAPTIONS_R2_SECRET_ACCESS_KEY = process.env.CAPTIONS_R2_SECRET_ACCESS_KEY || "";
export const CAPTIONS_R2_BUCKET_NAME = process.env.CAPTIONS_R2_BUCKET_NAME || "capthumb";
export const DEFAULT_SUBTITLE_PUBLIC_BASE = (
  process.env.CAPTIONS_PUBLIC_BASE_URL ||
  process.env.SUBTITLE_PUBLIC_BASE_URL ||
  "https://subtl.satella.online"
).replace(/\/+$/, "");

// ── Transmission RPC Configuration ─────────────────────────────
export const DEFAULT_TRANSMISSION_URL = process.env.TRANSMISSION_URL || "https://torrent.anilight.live/transmission/rpc";
export const DEFAULT_TRANSMISSION_LOCAL = process.env.TRANSMISSION_LOCAL_URL || "http://127.0.0.1:9091/transmission/rpc";
export const TRANSMISSION_USER = process.env.TRANSMISSION_USER || "";
export const TRANSMISSION_PASS = process.env.TRANSMISSION_PASS || "";
export const DEFAULT_DOWNLOAD_DIR = process.env.DEFAULT_DOWNLOAD_DIR || "/srv/torrents/complete";

// ── High-Concurrency Stage 1 Discovery & Download Limits ────────
export const KIRA_DISCOVERY_CONCURRENCY = Math.max(
  4,
  parseInt(process.env.KIRA_DISCOVERY_CONCURRENCY || "16", 10),
);
export const KIRA_DISCOVERY_PER_ANIME_CONCURRENCY = Math.max(
  2,
  parseInt(process.env.KIRA_DISCOVERY_PER_ANIME_CONCURRENCY || "8", 10),
);

// ── Thresholds & Performance Limits ────────────────────────────
export const DEFAULT_MIN_SEEDERS = parseInt(process.env.MIN_SEEDERS || "1", 10);
export const TORRENT_DOWNLOAD_TIMEOUT_SEC = parseInt(process.env.TORRENT_DOWNLOAD_TIMEOUT_SEC || "1800", 10);
export const ALLOW_CAM = (process.env.ALLOW_CAM || "true").toLowerCase() === "true";
export const EAGER_VM_DELETE = (process.env.EAGER_VM_DELETE || "true").toLowerCase() === "true";
export const MAX_JOB_ATTEMPTS = Math.max(1, parseInt(process.env.MAX_JOB_ATTEMPTS || "3", 10));
export const MAX_BATCH_ATTEMPTS = Math.max(1, parseInt(process.env.MAX_BATCH_ATTEMPTS || "3", 10));

// ── Kaggle Compute Mode (CPU libx264 default; GPU Dual-T4 optional) ──
export type KaggleComputeMode = "cpu" | "gpu";
export const KAGGLE_COMPUTE_MODE: KaggleComputeMode =
  (process.env.KAGGLE_COMPUTE_MODE || "cpu").trim().toLowerCase() === "gpu" ? "gpu" : "cpu";
export const KAGGLE_CPU_X264_PRESET = (process.env.KAGGLE_CPU_X264_PRESET || "faster").trim() || "faster";

// ── Batching, Queue & SSD Storage Guardrails ───────────────────
export const KIRA_BATCH_WINDOW_MIN = Math.max(1, parseInt(process.env.KIRA_BATCH_WINDOW_MIN || "30", 10));
export const KIRA_BATCH_WINDOW_MS = KIRA_BATCH_WINDOW_MIN * 60 * 1000;
export const KIRA_QUEUE_IDLE_SETTLE_MS = Math.max(10_000, parseInt(process.env.KIRA_QUEUE_IDLE_SETTLE_MS || "30000", 10));
export const KIRA_BATCH_MAX_GB = Math.max(
  1,
  parseInt(process.env.KIRA_BATCH_MAX_GB || (KAGGLE_COMPUTE_MODE === "cpu" ? "6" : "10"), 10),
);
export const KIRA_BATCH_MAX_BYTES = Math.floor(KIRA_BATCH_MAX_GB * 1024 * 1024 * 1024);
export const KIRA_BATCH_SAFE_MAX_BYTES = Math.min(98 * 1024 * 1024 * 1024, KIRA_BATCH_MAX_BYTES);
export const KIRA_BATCH_MAX_ITEMS = Math.max(
  1,
  parseInt(process.env.KIRA_BATCH_MAX_ITEMS || (KAGGLE_COMPUTE_MODE === "cpu" ? "4" : "10"), 10),
); // 4 episodes per CPU batch (10 per GPU batch) so Kaggle CPU runs finish well inside 12h session limits
export const KIRA_MAX_STAGING_GB = Math.max(KIRA_BATCH_MAX_GB, parseInt(process.env.KIRA_MAX_STAGING_GB || "56", 10));
export const KIRA_MAX_STAGING_BYTES = Math.floor(KIRA_MAX_STAGING_GB * 1024 * 1024 * 1024); // Strict 56 GiB cap
export const KIRA_MIN_FREE_SSD_BYTES = Math.floor(Math.max(5, parseInt(process.env.KIRA_MIN_FREE_SSD_GB || "12", 10)) * 1024 * 1024 * 1024);
export const KIRA_PER_DOWNLOAD_RESERVE_BYTES = Math.floor(0.65 * 1024 * 1024 * 1024); // ~665 MB reserve per active download so 16+ concurrent downloads run smoothly within 56 GiB
export const KAGGLE_MAX_NOTEBOOKS_PER_ACCOUNT = Math.max(
  1,
  parseInt(
    process.env.KAGGLE_MAX_NOTEBOOKS_PER_ACCOUNT || (KAGGLE_COMPUTE_MODE === "cpu" ? "3" : "2"),
    10,
  ),
); // Kaggle allows up to 5 concurrent CPU commits (default 3 for stability) or 2 GPU sessions
export const KAGGLE_MAX_QUEUED_MINUTES = Math.max(
  5,
  parseInt(process.env.KAGGLE_MAX_QUEUED_MINUTES || "30", 10),
);
export const KAGGLE_QUEUED_STALL_COOLDOWN_MS =
  Math.max(5, parseInt(process.env.KAGGLE_QUEUED_STALL_COOLDOWN_MIN || "30", 10)) * 60 * 1000;

// ── Kaggle Health Polling Configuration ───────────────────────
export const KAGGLE_HEALTH_POLL_INTERVAL_MS =
  Math.max(30, parseInt(process.env.KAGGLE_HEALTH_POLL_INTERVAL_SEC || "3600", 10)) * 1000;
export const KAGGLE_HEALTH_PROBE_TIMEOUT_MS =
  Math.max(5, parseInt(process.env.KAGGLE_HEALTH_PROBE_TIMEOUT_SEC || "15", 10)) * 1000;

// ── Pipeline 1: Local VM Direct-Remux Batch Guardrails (H.264 Container + Audio Copy/Convert) ──
export const KIRA_VM_MAX_CONCURRENT_BATCHES = Math.max(1, parseInt(process.env.KIRA_VM_MAX_CONCURRENT_BATCHES || "2", 10));
export const KIRA_VM_BATCH_MAX_ITEMS = Math.max(1, parseInt(process.env.KIRA_VM_BATCH_MAX_ITEMS || "8", 10));
export const KIRA_VM_BATCH_SAFE_MAX_BYTES = Math.floor(Math.max(2, parseInt(process.env.KIRA_VM_BATCH_MAX_GB || "12", 10)) * 1024 * 1024 * 1024);
export const KIRA_VM_FFMPEG_THREADS = Math.max(1, parseInt(process.env.KIRA_VM_FFMPEG_THREADS || "2", 10));

// ── Automatic On-VM CPU Fallback (Activated ONLY when ALL Kaggle accounts are degraded/unavailable) ──
export const KIRA_VM_CPU_FALLBACK_ENABLED =
  (process.env.KIRA_VM_CPU_FALLBACK_ENABLED || "true").trim().toLowerCase() !== "false";
export const KIRA_VM_CPU_FALLBACK_MAX_LOAD_RATIO = Math.min(
  0.95,
  Math.max(0.25, parseFloat(process.env.KIRA_VM_CPU_FALLBACK_MAX_LOAD_RATIO || "0.75") || 0.75),
);
export const KIRA_VM_CPU_FALLBACK_COOLDOWN_SEC_OVERRIDE = (() => {
  const raw = (process.env.KIRA_VM_CPU_FALLBACK_COOLDOWN_SEC || "").trim();
  if (!raw) return null;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
})();
export const KIRA_VM_CPU_FALLBACK_THREADS_OVERRIDE = (() => {
  const raw = (process.env.KIRA_VM_CPU_FALLBACK_THREADS || "").trim();
  if (!raw) return null;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : null;
})();
export const KIRA_VM_CPU_FALLBACK_PRESET_OVERRIDE = (() => {
  const raw = (process.env.KIRA_VM_CPU_FALLBACK_PRESET || "").trim();
  return raw && /^[a-z0-9_-]+$/i.test(raw) ? raw : null;
})();
export const KIRA_VM_CPU_FALLBACK_MIN_FREE_MEM_MB_OVERRIDE = (() => {
  const raw = (process.env.KIRA_VM_CPU_FALLBACK_MIN_FREE_MEM_MB || "").trim();
  if (!raw) return null;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 128 ? parsed : null;
})();

export function getMaxConcurrentBatches(): number {
  const { kaggleAccounts } = loadAccountsFromEnv();
  // Total concurrent tasks limit = total number of kaggle accounts * 2 + VM direct-remux slots
  return Math.max(2, kaggleAccounts.length * KAGGLE_MAX_NOTEBOOKS_PER_ACCOUNT) + KIRA_VM_MAX_CONCURRENT_BATCHES;
}

// Backward-compatible alias
export const KIRA_MAX_CONCURRENT_BATCHES = getMaxConcurrentBatches();
export const KIRA_MAX_TOTAL_BATCHES = getMaxConcurrentBatches();

let cachedStagingDir: string | null = null;

export function getKiraStagingDir(): string {
  if (cachedStagingDir) return cachedStagingDir;

  const candidates: string[] = [];
  if (process.env.KIRA_STAGING_DIR) {
    candidates.push(process.env.KIRA_STAGING_DIR);
  }
  if (DEFAULT_DOWNLOAD_DIR) {
    candidates.push(path.join(DEFAULT_DOWNLOAD_DIR, ".kira-staging"));
  }
  candidates.push(path.join(os.tmpdir(), "kira-staging"));

  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      cachedStagingDir = dir;
      return dir;
    } catch {
      // Try fallback
    }
  }

  const fallback = path.join(os.tmpdir(), "kira-staging");
  cachedStagingDir = fallback;
  return fallback;
}

export const BITMAP_SUBTITLE_CODECS = new Set([
  "hdmv_pgs_subtitle",
  "pgssub",
  "dvd_subtitle",
  "dvdsub",
  "dvb_subtitle",
  "dvbsub",
  "xsub",
]);

export function loadAccountsFromEnv(): {
  kaggleAccounts: KaggleAccount[];
  hfAccounts: HuggingFaceAccount[];
} {
  let kaggleAccounts: KaggleAccount[] = [];
  if (process.env.KAGGLE_ACCOUNTS) {
    try {
      const parsed = JSON.parse(process.env.KAGGLE_ACCOUNTS);
      if (Array.isArray(parsed)) {
        kaggleAccounts = parsed
          .filter((a) => a && typeof a.username === "string" && (a.key || a.token))
          .map((a) => ({
            username: a.username.trim(),
            key: String(a.key || a.token).trim(),
          }));
      }
    } catch (e) {
      console.warn("[Config] Failed to parse KAGGLE_ACCOUNTS JSON from ENV:", e);
    }
  } else if (process.env.KAGGLE_USERNAME && (process.env.KAGGLE_KEY || process.env.KAGGLE_API_TOKEN)) {
    kaggleAccounts = [
      {
        username: process.env.KAGGLE_USERNAME.trim(),
        key: (process.env.KAGGLE_KEY || process.env.KAGGLE_API_TOKEN || "").trim(),
      },
    ];
  }

  let hfAccounts: HuggingFaceAccount[] = [];
  if (process.env.HF_ACCOUNTS) {
    try {
      const parsed = JSON.parse(process.env.HF_ACCOUNTS);
      if (Array.isArray(parsed)) {
        hfAccounts = parsed
          .filter((a) => a && a.owner && (a.bucket || a.repo) && a.token)
          .map((a) => ({
            owner: String(a.owner).trim(),
            bucket: String(a.bucket || a.repo).trim(),
            token: String(a.token).trim(),
          }));
      }
    } catch (e) {
      console.warn("[Config] Failed to parse HF_ACCOUNTS JSON from ENV:", e);
    }
  } else if (process.env.HF_OWNER && process.env.HF_BUCKET && process.env.HF_TOKEN) {
    hfAccounts = [
      {
        owner: process.env.HF_OWNER.trim(),
        bucket: process.env.HF_BUCKET.trim(),
        token: process.env.HF_TOKEN.trim(),
      },
    ];
  }

  return { kaggleAccounts, hfAccounts };
}
