import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "kira-pipeline-tests-"));
try {
  const result = spawnSync(process.execPath, [
    "--import", "tsx", "--test",
    "src/backend/engine/pipeline.test.ts",
    "src/backend/engine/kaggle-cleanup.test.ts",
    "src/backend/engine/kaggle-health-fallback.test.ts",
    "src/backend/engine/hf-upload.test.ts",
    "src/backend/engine/animetosho.client.test.ts",
    "src/backend/engine/discovery-titles.test.ts",
    "src/backend/engine/episode-offset.test.ts",
    "src/backend/engine/episode-offset-sbr.test.ts",
    "src/backend/engine/release-filter.test.ts",
    "src/backend/engine/sub-language.test.ts",
    "src/backend/engine/torrent-file-selection.test.ts",
    "src/backend/engine/quality-backfill-discovery.test.ts",
    "src/backend/engine/quality-backfill.test.ts",
    "src/backend/engine/retry-policy.test.ts",
    "src/backend/engine/tsukihime.client.test.ts",
  ], {
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL: "", DEFAULT_DOWNLOAD_DIR: temp, KIRA_STAGING_DIR: path.join(temp, "staging"),
      DOTENV_CONFIG_QUIET: "true", KIRA_MAX_STAGING_GB: "56", KIRA_BATCH_MAX_GB: "10",
      KIRA_KAGGLE_MIN_INTERVAL_MS: "0",
      KIRA_DISCOVERY_CONCURRENCY: "16", KIRA_DISCOVERY_PER_ANIME_CONCURRENCY: "8", KIRA_VM_MAX_CONCURRENT_BATCHES: "2", KIRA_VM_FFMPEG_THREADS: "2" },
  });
  process.exitCode = result.status ?? 1;
} finally { fs.rmSync(temp, { recursive: true, force: true }); }
