import {
  KAGGLE_HEALTH_POLL_INTERVAL_MS,
  KAGGLE_HEALTH_PROBE_TIMEOUT_MS,
  KAGGLE_MAX_NOTEBOOKS_PER_ACCOUNT,
  loadAccountsFromEnv,
} from "../config.js";
import type { KaggleAccount, KaggleAccountHealthState } from "./types.js";
import { log } from "../utils/logger.js";

export interface KaggleAccountHealthRecord {
  username: string;
  health: KaggleAccountHealthState;
  healthy: boolean;
  reason: string | null;
  lastCheckedAt: string | null;
  lastHealthyAt: string | null;
  degradedSince: string | null;
  consecutiveFailures: number;
  httpStatus: number | null;
}

export interface KaggleProbeResult {
  ok: boolean;
  httpStatus: number | null;
  reason: string | null;
  isAuthError: boolean;
  isRateLimit: boolean;
}

export type KaggleAccountProbeFn = (account: KaggleAccount) => Promise<KaggleProbeResult>;

function isBearerToken(key: string): boolean {
  return Boolean(key && key.trim().toUpperCase().startsWith("KGAT_"));
}

function buildKaggleAuthHeader(username: string, key: string): string {
  const cleanKey = (key || "").trim();
  if (isBearerToken(cleanKey)) {
    return `Bearer ${cleanKey}`;
  }
  return "Basic " + Buffer.from(`${username}:${cleanKey}`).toString("base64");
}

/**
 * Classifies whether a Kaggle API error message indicates an authentication,
 * permission, or account-level failure (401/403 non-rate-limit) that should
 * immediately mark the account as degraded.
 */
export function isKaggleAuthOrAccountError(errOrMsg: unknown): boolean {
  const msg = String(errOrMsg instanceof Error ? errOrMsg.message : errOrMsg || "");
  if (!msg) return false;
  const lower = msg.toLowerCase();
  // Rate limits wrapped in 403 are transient, not account auth failures
  if (
    lower.includes("too many requests") ||
    lower.includes("rate limit") ||
    lower.includes("throttl")
  ) {
    return false;
  }
  return (
    /\bhttp\s*401\b/i.test(msg) ||
    /\bhttp\s*403\b/i.test(msg) ||
    /\bunauthenticated\b/i.test(msg) ||
    /\bunauthorized\b/i.test(msg) ||
    /\bauth_or_permission_error\b/i.test(msg) ||
    /\binvalid (?:api )?(?:key|token|credentials)\b/i.test(msg) ||
    /\baccount (?:suspended|disabled|banned|locked|deactivated)\b/i.test(msg) ||
    /\bpermission(?:s)?\b.*\bdenied\b/i.test(msg)
  );
}

/**
 * Extracts HTTP status code from a Kaggle API error string if present.
 */
export function extractHttpStatusFromError(errOrMsg: unknown): number | null {
  const msg = String(errOrMsg instanceof Error ? errOrMsg.message : errOrMsg || "");
  const m = msg.match(/\bHTTP\s+(\d{3})\b/i);
  if (!m) return null;
  const code = parseInt(m[1], 10);
  return Number.isFinite(code) ? code : null;
}

/**
 * Default lightweight authenticated Kaggle health probe.
 * Uses GET /api/v1/kernels/list?user=<username>&pageSize=1 which strictly enforces authentication
 * (returns HTTP 200 JSON array for valid accounts and HTTP 401 Unauthenticated for expired/revoked tokens;
 * unlike /datasets/list?group=my which Kaggle silently returns 200 [] on even for unauthenticated requests).
 * Fails fast on 401/403 (zero retries); retries once on transient network/5xx errors.
 */
export async function defaultProbeKaggleAccount(
  account: KaggleAccount,
  timeoutMs: number = KAGGLE_HEALTH_PROBE_TIMEOUT_MS,
): Promise<KaggleProbeResult> {
  const url = `https://www.kaggle.com/api/v1/kernels/list?user=${encodeURIComponent(account.username)}&pageSize=1`;
  const authHeader = buildKaggleAuthHeader(account.username, account.key);
  const headers: Record<string, string> = {
    Authorization: authHeader,
    Accept: "application/json",
    "User-Agent": "AniLight-Worker/3.0",
  };

  for (let attempt = 1; attempt <= 2; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (netErr: any) {
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      return {
        ok: false,
        httpStatus: null,
        reason: `Network error: ${netErr?.message || String(netErr)}`,
        isAuthError: false,
        isRateLimit: false,
      };
    }

    // Legacy non-KGAT_ keys may require Bearer fallback if Basic returns 401/403
    if (
      (res.status === 401 || res.status === 403) &&
      !isBearerToken(account.key) &&
      !headers.Authorization.startsWith("Bearer")
    ) {
      try {
        const retryRes = await fetch(url, {
          method: "GET",
          headers: { ...headers, Authorization: `Bearer ${account.key.trim()}` },
          signal: AbortSignal.timeout(timeoutMs),
        });
        res = retryRes;
      } catch {}
    }

    if (res.ok) {
      const text = await res.text().catch(() => "");
      // Guard against Kaggle returning HTTP 200 with an error payload
      try {
        const parsed = text ? JSON.parse(text) : null;
        if (parsed && !Array.isArray(parsed) && typeof parsed === "object" && (parsed.error || parsed.code === 401 || parsed.code === 403)) {
          const errDetail = String(parsed.error || parsed.message || "Auth error in response body");
          return {
            ok: false,
            httpStatus: typeof parsed.code === "number" ? parsed.code : res.status,
            reason: errDetail.slice(0, 200),
            isAuthError: true,
            isRateLimit: false,
          };
        }
      } catch {
        // Non-JSON 200 is treated as healthy
      }
      return {
        ok: true,
        httpStatus: res.status,
        reason: null,
        isAuthError: false,
        isRateLimit: false,
      };
    }

    const bodyText = (await res.text().catch(() => "")).slice(0, 200);
    const lowerBody = bodyText.toLowerCase();
    const isRateLimit =
      res.status === 429 ||
      (res.status === 403 &&
        (lowerBody.includes("too many requests") ||
          lowerBody.includes("rate limit") ||
          lowerBody.includes("throttl")));

    if (isRateLimit) {
      return {
        ok: false,
        httpStatus: res.status,
        reason: `HTTP ${res.status} rate limited`,
        isAuthError: false,
        isRateLimit: true,
      };
    }

    if (res.status === 401 || res.status === 403) {
      let detail = bodyText;
      try {
        const parsed = JSON.parse(bodyText);
        if (parsed?.message) detail = String(parsed.message);
      } catch {}
      return {
        ok: false,
        httpStatus: res.status,
        reason: `HTTP ${res.status}${detail ? ` ${detail}` : " Unauthenticated"}`,
        isAuthError: true,
        isRateLimit: false,
      };
    }

    const isTransient = [500, 502, 503, 504, 520, 522, 524].includes(res.status);
    if (isTransient && attempt < 2) {
      await new Promise((r) => setTimeout(r, 1500));
      continue;
    }

    return {
      ok: false,
      httpStatus: res.status,
      reason: `HTTP ${res.status}${bodyText ? `: ${bodyText}` : ""}`,
      isAuthError: false,
      isRateLimit: false,
    };
  }

  return {
    ok: false,
    httpStatus: null,
    reason: "Health probe exhausted retries",
    isAuthError: false,
    isRateLimit: false,
  };
}

export class KaggleAccountHealthManager {
  private readonly records = new Map<string, KaggleAccountHealthRecord>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollIntervalMs: number = KAGGLE_HEALTH_POLL_INTERVAL_MS;
  private lastPollAt: number | null = null;
  private inFlightCheck: Promise<KaggleAccountHealthRecord[]> | null = null;
  private initialCheckPromise: Promise<KaggleAccountHealthRecord[]> | null = null;
  private hasStartedPolling = false;
  private probeFn: KaggleAccountProbeFn;
  private onStateChangeCb: ((summary: { allDegraded: boolean; healthyCount: number; degradedCount: number }) => void) | null = null;
  private lastAllDegradedState: boolean | null = null;

  // Round-robin state across healthy Kaggle accounts
  private roundRobinCursor = 0;
  private lastAccountsFingerprint = "";

  constructor(probeFn: KaggleAccountProbeFn = defaultProbeKaggleAccount) {
    this.probeFn = probeFn;
  }

  public setProbeFnForTests(probeFn: KaggleAccountProbeFn): void {
    this.probeFn = probeFn;
  }

  public resetForTests(): void {
    this.stopPolling();
    this.records.clear();
    this.lastPollAt = null;
    this.inFlightCheck = null;
    this.initialCheckPromise = null;
    this.hasStartedPolling = false;
    this.onStateChangeCb = null;
    this.lastAllDegradedState = null;
    this.roundRobinCursor = 0;
    this.lastAccountsFingerprint = "";
    this.probeFn = defaultProbeKaggleAccount;
  }

  private defaultPaceMs(): number {
    const raw = process.env.KIRA_KAGGLE_MIN_INTERVAL_MS;
    if (raw !== undefined && raw.trim() !== "") {
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isNaN(parsed) && parsed >= 0) return parsed;
    }
    return 1500;
  }

  private getOrInitRecord(username: string): KaggleAccountHealthRecord {
    let rec = this.records.get(username);
    if (!rec) {
      rec = {
        username,
        health: "unknown",
        healthy: true,
        reason: null,
        lastCheckedAt: null,
        lastHealthyAt: null,
        degradedSince: null,
        consecutiveFailures: 0,
        httpStatus: null,
      };
      this.records.set(username, rec);
    }
    return rec;
  }

  public markHealthy(username: string, httpStatus: number | null = 200): KaggleAccountHealthRecord {
    const nowIso = new Date().toISOString();
    const prev = this.getOrInitRecord(username);
    const wasDegraded = prev.health === "degraded";
    const updated: KaggleAccountHealthRecord = {
      username,
      health: "healthy",
      healthy: true,
      reason: null,
      lastCheckedAt: nowIso,
      lastHealthyAt: nowIso,
      degradedSince: null,
      consecutiveFailures: 0,
      httpStatus,
    };
    this.records.set(username, updated);
    if (wasDegraded) {
      log.success("Kaggle:Health", `Account @${username} RECOVERED and is back in the healthy round-robin pool.`);
    }
    return updated;
  }

  public markDegraded(
    username: string,
    reason: string,
    httpStatus: number | null = null,
  ): KaggleAccountHealthRecord {
    const nowIso = new Date().toISOString();
    const prev = this.getOrInitRecord(username);
    const wasHealthyOrUnknown = prev.health !== "degraded";
    const updated: KaggleAccountHealthRecord = {
      username,
      health: "degraded",
      healthy: false,
      reason: reason.slice(0, 260),
      lastCheckedAt: nowIso,
      lastHealthyAt: prev.lastHealthyAt,
      degradedSince: prev.degradedSince || nowIso,
      consecutiveFailures: prev.consecutiveFailures + 1,
      httpStatus,
    };
    this.records.set(username, updated);
    if (wasHealthyOrUnknown) {
      log.warn("Kaggle:Health", `Account @${username} marked DEGRADED (${updated.reason}). Removed from round-robin pool.`);
    }
    this.notifyIfClusterTransitioned();
    return updated;
  }

  public isAccountDegraded(username: string): boolean {
    const rec = this.records.get(username);
    return rec?.health === "degraded";
  }

  public getAccountRecord(username: string): KaggleAccountHealthRecord {
    const existing = this.records.get(username);
    if (existing) return { ...existing };
    return {
      username,
      health: "unknown",
      healthy: true,
      reason: null,
      lastCheckedAt: null,
      lastHealthyAt: null,
      degradedSince: null,
      consecutiveFailures: 0,
      httpStatus: null,
    };
  }

  public getHealthyAccounts(accounts?: KaggleAccount[]): KaggleAccount[] {
    const list = accounts ?? loadAccountsFromEnv().kaggleAccounts;
    return list.filter((a) => !this.isAccountDegraded(a.username));
  }

  public areAllAccountsDegraded(accounts?: KaggleAccount[]): boolean {
    const list = accounts ?? loadAccountsFromEnv().kaggleAccounts;
    if (list.length === 0) return true;
    return list.every((a) => this.isAccountDegraded(a.username));
  }

  public getSummary(accounts?: KaggleAccount[]): {
    healthyCount: number;
    degradedCount: number;
    unknownCount: number;
    totalCount: number;
    allDegraded: boolean;
    lastPollAt: string | null;
    pollIntervalSeconds: number;
  } {
    const list = accounts ?? loadAccountsFromEnv().kaggleAccounts;
    let healthyCount = 0;
    let degradedCount = 0;
    let unknownCount = 0;

    for (const a of list) {
      const rec = this.records.get(a.username);
      if (!rec || rec.health === "unknown") {
        unknownCount++;
      } else if (rec.health === "degraded") {
        degradedCount++;
      } else {
        healthyCount++;
      }
    }

    return {
      healthyCount,
      degradedCount,
      unknownCount,
      totalCount: list.length,
      allDegraded: list.length === 0 || degradedCount === list.length,
      lastPollAt: this.lastPollAt ? new Date(this.lastPollAt).toISOString() : null,
      pollIntervalSeconds: Math.round(this.pollIntervalMs / 1000),
    };
  }

  private notifyIfClusterTransitioned(accounts?: KaggleAccount[]): void {
    const summary = this.getSummary(accounts);
    if (this.lastAllDegradedState !== null && this.lastAllDegradedState !== summary.allDegraded) {
      if (summary.allDegraded) {
        log.warn(
          "Kaggle:Health",
          `ALL ${summary.totalCount} Kaggle account(s) are DEGRADED! On-VM CPU fallback will handle staged Pipeline 2 jobs safely until any Kaggle account recovers.`,
        );
      } else {
        log.success(
          "Kaggle:Health",
          `Kaggle pool recovered (${summary.healthyCount}/${summary.totalCount} healthy). Returning Pipeline 2 jobs to Kaggle round-robin.`,
        );
      }
      if (this.onStateChangeCb) {
        try {
          this.onStateChangeCb({
            allDegraded: summary.allDegraded,
            healthyCount: summary.healthyCount,
            degradedCount: summary.degradedCount,
          });
        } catch {}
      }
    }
    this.lastAllDegradedState = summary.allDegraded;
  }

  /**
   * Probes all configured Kaggle accounts sequentially (paced gently to avoid HTTP 429).
   * Updates each account's health record and prunes removed accounts.
   */
  public async checkAllAccounts(options: {
    accounts?: KaggleAccount[];
    paceMs?: number;
    reason?: string;
  } = {}): Promise<KaggleAccountHealthRecord[]> {
    if (this.inFlightCheck) {
      return await this.inFlightCheck;
    }

    const run = async (): Promise<KaggleAccountHealthRecord[]> => {
      const accounts = options.accounts ?? loadAccountsFromEnv().kaggleAccounts;
      const configuredNames = new Set(accounts.map((a) => a.username));
      for (const existingName of Array.from(this.records.keys())) {
        if (!configuredNames.has(existingName)) {
          this.records.delete(existingName);
        }
      }

      if (accounts.length === 0) {
        this.lastPollAt = Date.now();
        this.notifyIfClusterTransitioned(accounts);
        return [];
      }

      const paceMs = options.paceMs ?? this.defaultPaceMs();
      const results: KaggleAccountHealthRecord[] = [];

      for (let i = 0; i < accounts.length; i++) {
        const acc = accounts[i];
        if (i > 0 && paceMs > 0) {
          await new Promise((r) => setTimeout(r, paceMs));
        }

        const prev = this.getOrInitRecord(acc.username);
        let probe: KaggleProbeResult;
        try {
          probe = await this.probeFn(acc);
        } catch (err: any) {
          probe = {
            ok: false,
            httpStatus: extractHttpStatusFromError(err),
            reason: err?.message || String(err),
            isAuthError: isKaggleAuthOrAccountError(err),
            isRateLimit: false,
          };
        }

        const nowIso = new Date().toISOString();

        if (probe.ok) {
          results.push(this.markHealthy(acc.username, probe.httpStatus ?? 200));
        } else if (probe.isRateLimit && prev.health === "healthy" && prev.consecutiveFailures < 2) {
          // Single transient 429 on an already-healthy account: keep healthy, note warning
          const updated: KaggleAccountHealthRecord = {
            ...prev,
            lastCheckedAt: nowIso,
            consecutiveFailures: prev.consecutiveFailures + 1,
            httpStatus: probe.httpStatus,
          };
          this.records.set(acc.username, updated);
          log.warn(
            "Kaggle:Health",
            `Account @${acc.username} health probe hit transient HTTP 429 (${updated.consecutiveFailures}/3); keeping healthy for now.`,
          );
          results.push(updated);
        } else {
          const reason = probe.reason || `Health check failed (HTTP ${probe.httpStatus ?? "network"})`;
          results.push(this.markDegraded(acc.username, reason, probe.httpStatus));
        }
      }

      this.lastPollAt = Date.now();
      const healthyList = results.filter((r) => r.healthy).map((r) => `@${r.username}`);
      const degradedList = results.filter((r) => !r.healthy).map((r) => `@${r.username}`);
      const tag = options.reason ? ` (${options.reason})` : "";

      if (degradedList.length === 0) {
        log.success(
          "Kaggle:Health",
          `Health poll${tag}: ALL ${results.length} Kaggle account(s) healthy [${healthyList.join(", ")}].`,
        );
      } else if (healthyList.length === 0) {
        log.warn(
          "Kaggle:Health",
          `Health poll${tag}: 0/${results.length} Kaggle accounts healthy! All degraded [${degradedList.join(", ")}].`,
        );
      } else {
        log.warn(
          "Kaggle:Health",
          `Health poll${tag}: ${healthyList.length}/${results.length} healthy [${healthyList.join(", ")}]; degraded [${degradedList.join(", ")}] skipped in round-robin.`,
        );
      }

      this.notifyIfClusterTransitioned(accounts);
      return results;
    };

    const promise = run().finally(() => {
      if (this.inFlightCheck === promise) {
        this.inFlightCheck = null;
      }
    });
    this.inFlightCheck = promise;
    return await promise;
  }

  public async checkAllAccountsIfDue(options: {
    accounts?: KaggleAccount[];
    force?: boolean;
    reason?: string;
  } = {}): Promise<KaggleAccountHealthRecord[] | null> {
    if (!options.force && this.lastPollAt !== null && Date.now() - this.lastPollAt < this.pollIntervalMs) {
      return null;
    }
    return await this.checkAllAccounts({
      accounts: options.accounts,
      reason: options.reason || "scheduled_poll",
    });
  }

  /**
   * Starts the initial startup Kaggle health check immediately and schedules periodic polling.
   */
  public startPolling(options: {
    intervalMs?: number;
    onStateChange?: (summary: { allDegraded: boolean; healthyCount: number; degradedCount: number }) => void;
  } = {}): void {
    this.pollIntervalMs = Math.max(30_000, options.intervalMs ?? KAGGLE_HEALTH_POLL_INTERVAL_MS);
    if (options.onStateChange) {
      this.onStateChangeCb = options.onStateChange;
    }
    if (this.hasStartedPolling) return;
    this.hasStartedPolling = true;

    log.info(
      "Kaggle:Health",
      `Starting initial Kaggle account health check + periodic polling every ${Math.round(this.pollIntervalMs / 1000)}s...`,
    );

    this.initialCheckPromise = this.checkAllAccounts({ reason: "startup" }).catch((err: any) => {
      log.warn("Kaggle:Health", `Initial Kaggle health check warning: ${err?.message || err}`);
      return [];
    });

    this.pollTimer = setInterval(() => {
      this.checkAllAccounts({ reason: "periodic_poll" }).catch((err: any) => {
        log.warn("Kaggle:Health", `Periodic Kaggle health poll warning: ${err?.message || err}`);
      });
    }, this.pollIntervalMs);

    if (typeof this.pollTimer.unref === "function") {
      this.pollTimer.unref();
    }
  }

  public stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.hasStartedPolling = false;
  }

  /**
   * Awaits the initial startup health check if polling was started and the first check is still running.
   */
  public async ensureInitialCheck(): Promise<void> {
    if (this.initialCheckPromise) {
      await this.initialCheckPromise.catch(() => {});
    }
  }

  /**
   * Selects the next healthy Kaggle account in true round-robin + least-loaded order:
   * - Strictly EXCLUDES degraded accounts (failed auth / failed health check).
   * - Excludes accounts in `excludeUsernames`.
   * - Excludes accounts at or above `maxTasksPerAccount` (when `enforceSlotLimit` is true).
   * - Prefers non-queued-stalled healthy accounts; if all healthy accounts are in queued-stall
   *   cooldown, returns `null` unless `allowQueuedStallFallback` is true.
   * - Among accounts tied for the fewest active tasks, picks the first one starting at
   *   `roundRobinCursor` (wrapping around) and advances the cursor past the selected account.
   */
  public selectNextHealthyAccount(params: {
    accounts?: KaggleAccount[];
    usageMap?: Record<string, number>;
    queuedStallCooldownUntil?: Map<string, number>;
    excludeUsernames?: Set<string>;
    maxTasksPerAccount?: number;
    enforceSlotLimit?: boolean;
    allowQueuedStallFallback?: boolean;
    advanceCursor?: boolean;
    nowMs?: number;
  }): {
    account: KaggleAccount | null;
    activeCount: number;
    allDegraded: boolean;
    allHealthyStalled: boolean;
    minStallWaitMs: number;
  } {
    const accounts = params.accounts ?? loadAccountsFromEnv().kaggleAccounts;
    const usageMap = params.usageMap ?? {};
    const stallMap = params.queuedStallCooldownUntil;
    const excluded = params.excludeUsernames ?? new Set<string>();
    const maxTasks = params.maxTasksPerAccount ?? KAGGLE_MAX_NOTEBOOKS_PER_ACCOUNT;
    const enforceSlotLimit = params.enforceSlotLimit ?? true;
    const allowQueuedStallFallback = params.allowQueuedStallFallback ?? false;
    const advanceCursor = params.advanceCursor ?? true;
    const nowMs = params.nowMs ?? Date.now();

    const fingerprint = accounts.map((a) => a.username).join("|");
    if (fingerprint !== this.lastAccountsFingerprint) {
      this.lastAccountsFingerprint = fingerprint;
      this.roundRobinCursor = 0;
    }

    if (accounts.length === 0) {
      return { account: null, activeCount: 0, allDegraded: true, allHealthyStalled: false, minStallWaitMs: 0 };
    }

    const healthyAll = accounts
      .map((account, index) => ({
        account,
        index,
        activeCount: usageMap[account.username] || 0,
        cooldownUntil: stallMap?.get(account.username) || 0,
      }))
      .filter((item) => !this.isAccountDegraded(item.account.username));

    if (healthyAll.length === 0) {
      return { account: null, activeCount: 0, allDegraded: true, allHealthyStalled: false, minStallWaitMs: 0 };
    }

    const eligible = healthyAll.filter((item) => {
      if (excluded.has(item.account.username)) return false;
      if (enforceSlotLimit && item.activeCount >= maxTasks) return false;
      return true;
    });

    if (eligible.length === 0) {
      return { account: null, activeCount: 0, allDegraded: false, allHealthyStalled: false, minStallWaitMs: 0 };
    }

    const nonStalled = eligible.filter((item) => item.cooldownUntil <= nowMs);
    let pool = nonStalled;
    let allHealthyStalled = false;
    let minStallWaitMs = 0;

    if (pool.length === 0) {
      allHealthyStalled = true;
      const earliest = Math.min(...eligible.map((e) => e.cooldownUntil));
      minStallWaitMs = Math.max(0, earliest - nowMs);
      if (!allowQueuedStallFallback) {
        return { account: null, activeCount: 0, allDegraded: false, allHealthyStalled: true, minStallWaitMs };
      }
      pool = eligible;
    }

    // Choose least-loaded tier, breaking ties in strict round-robin order starting from roundRobinCursor
    const minActive = Math.min(...pool.map((p) => p.activeCount));
    const tied = pool.filter((p) => p.activeCount === minActive);

    const n = accounts.length;
    const start = ((this.roundRobinCursor % n) + n) % n;
    tied.sort((a, b) => {
      const distA = (a.index - start + n) % n;
      const distB = (b.index - start + n) % n;
      return distA - distB;
    });

    const chosen = tied[0];
    if (advanceCursor) {
      this.roundRobinCursor = (chosen.index + 1) % n;
    }

    return {
      account: chosen.account,
      activeCount: chosen.activeCount,
      allDegraded: false,
      allHealthyStalled,
      minStallWaitMs,
    };
  }
}

export const kaggleHealthMonitor = new KaggleAccountHealthManager();
