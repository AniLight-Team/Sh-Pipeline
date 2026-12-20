import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  KaggleAccountHealthManager,
  defaultProbeKaggleAccount,
  isKaggleAuthOrAccountError,
  kaggleHealthMonitor,
} from "./kaggle-health.js";
import {
  inspectVmCapability,
  evaluateVmCpuFallbackGate,
} from "./vm-cpu-fallback.js";
import { PipelineEngineService } from "./service.js";
import { KAGGLE_HEALTH_POLL_INTERVAL_MS } from "../config.js";
import type { KaggleAccount } from "./types.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("defaultProbeKaggleAccount checks kernels/list (strict auth), marks 200 healthy, fails fast on 401/403, and defaults poll interval to 1 hour", async () => {
  assert.equal(KAGGLE_HEALTH_POLL_INTERVAL_MS, 3_600_000, "default Kaggle health poll interval must be 1 hour");

  const origFetch = globalThis.fetch;
  try {
    // 1. 200 OK -> healthy
    let calls = 0;
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      calls++;
      assert.equal(String(input), "https://www.kaggle.com/api/v1/kernels/list?user=u1&pageSize=1");
      assert.equal((init?.headers as Record<string, string>)?.Authorization, "Bearer KGAT_valid");
      return jsonResponse([]);
    }) as typeof fetch;

    const okRes = await defaultProbeKaggleAccount({ username: "u1", key: "KGAT_valid" }, 5000);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.httpStatus, 200);
    assert.equal(calls, 1);

    // 2. 401 Unauthenticated -> fails fast (1 request, no Basic downgrade for KGAT_)
    calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return jsonResponse({ code: 401, message: "Unauthenticated" }, 401);
    }) as typeof fetch;

    const unauthRes = await defaultProbeKaggleAccount({ username: "u2", key: "KGAT_revoked" }, 5000);
    assert.equal(unauthRes.ok, false);
    assert.equal(unauthRes.isAuthError, true);
    assert.equal(unauthRes.httpStatus, 401);
    assert.equal(calls, 1);

    // 3. 429 Too Many Requests -> rate-limit flag set, not auth error
    globalThis.fetch = (async () => jsonResponse({ message: "Too Many Requests" }, 429)) as typeof fetch;
    const rlRes = await defaultProbeKaggleAccount({ username: "u3", key: "KGAT_busy" }, 5000);
    assert.equal(rlRes.ok, false);
    assert.equal(rlRes.isRateLimit, true);
    assert.equal(rlRes.isAuthError, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("KaggleAccountHealthManager degrades failed accounts, rotates healthy accounts in round-robin, recovers on poll, and detects all-degraded", async () => {
  const accounts: KaggleAccount[] = [
    { username: "acc_a", key: "KGAT_a" },
    { username: "acc_b", key: "KGAT_b" },
    { username: "acc_c", key: "KGAT_c" },
    { username: "acc_d", key: "KGAT_d" },
  ];

  const statuses: Record<string, { ok: boolean; status: number; auth?: boolean; rl?: boolean }> = {
    acc_a: { ok: true, status: 200 },
    acc_b: { ok: false, status: 401, auth: true },
    acc_c: { ok: true, status: 200 },
    acc_d: { ok: true, status: 200 },
  };

  const manager = new KaggleAccountHealthManager(async (acc) => {
    const s = statuses[acc.username];
    return {
      ok: s.ok,
      httpStatus: s.status,
      reason: s.ok ? null : `HTTP ${s.status} Unauthenticated`,
      isAuthError: Boolean(s.auth),
      isRateLimit: Boolean(s.rl),
    };
  });

  // Before initial check, unknown accounts are NOT falsely counted as confirmed healthy
  const beforeSummary = manager.getSummary(accounts);
  assert.equal(beforeSummary.healthyCount, 0);
  assert.equal(beforeSummary.unknownCount, 4);
  assert.equal(beforeSummary.degradedCount, 0);
  assert.equal(beforeSummary.allDegraded, false);

  // Initial health check: acc_b fails -> degraded; acc_a, acc_c, acc_d healthy
  await manager.checkAllAccounts({ accounts, paceMs: 0, reason: "test_initial" });

  assert.equal(manager.isAccountDegraded("acc_b"), true);
  assert.equal(manager.isAccountDegraded("acc_a"), false);
  assert.equal(manager.areAllAccountsDegraded(accounts), false);
  assert.deepEqual(
    manager.getHealthyAccounts(accounts).map((a) => a.username),
    ["acc_a", "acc_c", "acc_d"],
  );

  // Round-robin rotation strictly skips degraded acc_b across 6 consecutive selections
  const picked: string[] = [];
  for (let i = 0; i < 6; i++) {
    const sel = manager.selectNextHealthyAccount({ accounts, usageMap: {} });
    assert.ok(sel.account);
    picked.push(sel.account.username);
  }
  assert.deepEqual(picked, ["acc_a", "acc_c", "acc_d", "acc_a", "acc_c", "acc_d"]);

  // Single transient 429 on previously-healthy acc_a keeps it healthy
  statuses.acc_a = { ok: false, status: 429, rl: true };
  await manager.checkAllAccounts({ accounts, paceMs: 0, reason: "test_transient_429" });
  assert.equal(manager.isAccountDegraded("acc_a"), false);

  // Restore acc_b on periodic poll -> rejoins round-robin pool
  statuses.acc_a = { ok: true, status: 200 };
  statuses.acc_b = { ok: true, status: 200 };
  await manager.checkAllAccounts({ accounts, paceMs: 0, reason: "test_recovery" });
  assert.equal(manager.isAccountDegraded("acc_b"), false);
  assert.equal(manager.getHealthyAccounts(accounts).length, 4);

  // Now fail ALL 4 accounts -> allDegraded becomes true & selector returns null
  for (const key of Object.keys(statuses)) {
    statuses[key] = { ok: false, status: 401, auth: true };
  }
  await manager.checkAllAccounts({ accounts, paceMs: 0, reason: "test_all_down" });
  assert.equal(manager.areAllAccountsDegraded(accounts), true);
  const none = manager.selectNextHealthyAccount({ accounts, usageMap: {} });
  assert.equal(none.account, null);
  assert.equal(none.allDegraded, true);
});

test("isKaggleAuthOrAccountError distinguishes 401/403 auth errors from 403 rate-limit throttling", () => {
  assert.equal(isKaggleAuthOrAccountError("Kaggle API returned HTTP 401 for url: Unauthenticated"), true);
  assert.equal(isKaggleAuthOrAccountError("Kaggle API returned HTTP 403 for url: Permission denied"), true);
  assert.equal(isKaggleAuthOrAccountError("auth_or_permission_error"), true);
  assert.equal(isKaggleAuthOrAccountError("Kaggle API returned HTTP 403: Too Many Requests rate limit"), false);
  assert.equal(isKaggleAuthOrAccountError("HTTP 429 Too Many Requests"), false);
  assert.equal(isKaggleAuthOrAccountError("ECONNRESET network error"), false);
});

test("inspectVmCapability computes non-overloading thread caps, presets, and pacing cooldowns across VM sizes", () => {
  // Small 2-vCPU / 4 GiB VM
  const small = inspectVmCapability({
    cpuCores: 2,
    cpuModel: "vCPU Small",
    totalMemBytes: 4 * 1024 ** 3,
    availableMemBytes: 2 * 1024 ** 3,
    loadAvg1m: 0.4,
    platform: "linux",
  });
  assert.equal(small.threadsPerEncode, 1);
  assert.equal(small.x264Preset, "veryfast");
  assert.equal(small.maxConcurrentJobs, 1);
  assert.equal(small.cooldownMs, 300_000);

  // Medium 4-vCPU / 8 GiB VM
  const medium = inspectVmCapability({
    cpuCores: 4,
    cpuModel: "vCPU Medium",
    totalMemBytes: 8 * 1024 ** 3,
    availableMemBytes: 4 * 1024 ** 3,
    loadAvg1m: 1.0,
    platform: "linux",
  });
  assert.equal(medium.threadsPerEncode, 2);
  assert.equal(medium.x264Preset, "veryfast");
  assert.equal(medium.cooldownMs, 180_000);

  // Large 8-vCPU / 16 GiB VM
  const large = inspectVmCapability({
    cpuCores: 8,
    cpuModel: "AMD EPYC 8-Core",
    totalMemBytes: 16 * 1024 ** 3,
    availableMemBytes: 10 * 1024 ** 3,
    loadAvg1m: 2.0,
    platform: "linux",
  });
  assert.equal(large.threadsPerEncode, 4);
  assert.equal(large.x264Preset, "faster");
  assert.equal(large.cooldownMs, 120_000);

  // Very large 24-vCPU / 64 GiB VM -> threads capped at 8
  const huge = inspectVmCapability({
    cpuCores: 24,
    cpuModel: "EPYC 24-Core",
    totalMemBytes: 64 * 1024 ** 3,
    availableMemBytes: 48 * 1024 ** 3,
    loadAvg1m: 3.0,
    platform: "linux",
  });
  assert.equal(huge.threadsPerEncode, 8);
  assert.equal(huge.x264Preset, "faster");
  assert.equal(huge.cooldownMs, 120_000);
});

test("evaluateVmCpuFallbackGate blocks overload on high CPU load, low RAM, active job, cooldown, or 2-core remux contention", () => {
  const baseProfile = inspectVmCapability({
    cpuCores: 4,
    cpuModel: "4-core",
    totalMemBytes: 8 * 1024 ** 3,
    availableMemBytes: 4 * 1024 ** 3,
    loadAvg1m: 1.2, // 30% load
    platform: "linux",
  });

  const now = 1_700_000_000_000;

  // Healthy & idle -> allowed
  const ok = evaluateVmCpuFallbackGate(baseProfile, {
    activeVmCpuFallbackCount: 0,
    activeVmRemuxCount: 0,
    nextAllowedAt: 0,
    nowMs: now,
  });
  assert.equal(ok.allowed, true);

  // Active job already running -> blocked
  const busy = evaluateVmCpuFallbackGate(baseProfile, {
    activeVmCpuFallbackCount: 1,
    activeVmRemuxCount: 0,
    nextAllowedAt: 0,
    nowMs: now,
  });
  assert.equal(busy.allowed, false);
  assert.match(busy.reason || "", /already running/i);

  // Inside pacing cooldown -> blocked (unless ignoreCooldown)
  const cooling = evaluateVmCpuFallbackGate(baseProfile, {
    activeVmCpuFallbackCount: 0,
    activeVmRemuxCount: 0,
    nextAllowedAt: now + 90_000,
    nowMs: now,
  });
  assert.equal(cooling.allowed, false);
  assert.match(cooling.reason || "", /cooldown/i);

  const forcedCool = evaluateVmCpuFallbackGate(baseProfile, {
    activeVmCpuFallbackCount: 0,
    activeVmRemuxCount: 0,
    nextAllowedAt: now + 90_000,
    nowMs: now,
    ignoreCooldown: true,
  });
  assert.equal(forcedCool.allowed, true);

  // High 1-min load average (> 75%) -> blocked even with ignoreCooldown
  const overloadedProfile = inspectVmCapability({
    cpuCores: 4,
    cpuModel: "4-core",
    totalMemBytes: 8 * 1024 ** 3,
    availableMemBytes: 4 * 1024 ** 3,
    loadAvg1m: 3.4, // 85% > 75%
    platform: "linux",
  });
  const overloaded = evaluateVmCpuFallbackGate(overloadedProfile, {
    activeVmCpuFallbackCount: 0,
    activeVmRemuxCount: 0,
    nextAllowedAt: 0,
    nowMs: now,
    ignoreCooldown: true,
  });
  assert.equal(overloaded.allowed, false);
  assert.match(overloaded.reason || "", /CPU load/i);

  // Low available RAM -> blocked
  const lowMemProfile = inspectVmCapability({
    cpuCores: 4,
    cpuModel: "4-core",
    totalMemBytes: 8 * 1024 ** 3,
    availableMemBytes: 300 * 1024 ** 2, // 300 MiB < 1024 MiB floor
    loadAvg1m: 0.5,
    platform: "linux",
  });
  const lowMem = evaluateVmCpuFallbackGate(lowMemProfile, {
    activeVmCpuFallbackCount: 0,
    activeVmRemuxCount: 0,
    nextAllowedAt: 0,
    nowMs: now,
  });
  assert.equal(lowMem.allowed, false);
  assert.match(lowMem.reason || "", /available RAM/i);

  // 2-core VM with active local H.264 remux -> defers VM CPU fallback
  const tinyProfile = inspectVmCapability({
    cpuCores: 2,
    cpuModel: "2-core",
    totalMemBytes: 4 * 1024 ** 3,
    availableMemBytes: 2 * 1024 ** 3,
    loadAvg1m: 0.5,
    platform: "linux",
  });
  const remuxContention = evaluateVmCpuFallbackGate(tinyProfile, {
    activeVmCpuFallbackCount: 0,
    activeVmRemuxCount: 1,
    nextAllowedAt: 0,
    nowMs: now,
  });
  assert.equal(remuxContention.allowed, false);
  assert.match(remuxContention.reason || "", /remux/i);
});

test("PipelineEngineService skips degraded Kaggle accounts and protects vm_cpu_fallback checkpoint dirs from orphan cleanup", async () => {
  const prevAccounts = process.env.KAGGLE_ACCOUNTS;
  const { getKiraStagingDir } = await import("../config.js");
  const stagingDir = getKiraStagingDir();
  fs.mkdirSync(stagingDir, { recursive: true });

  const fallbackDir = path.join(stagingDir, "vm_cpu_fallback_999123_deadbeef1234");
  const activeFallbackSet = (PipelineEngineService as any).activeVmCpuFallbackJobIds as Set<number>;

  try {
    kaggleHealthMonitor.resetForTests();
    process.env.KAGGLE_ACCOUNTS = JSON.stringify([
      { username: "deg_1", key: "KGAT_d1" },
      { username: "ok_2", key: "KGAT_o2" },
      { username: "ok_3", key: "KGAT_o3" },
    ]);

    kaggleHealthMonitor.markDegraded("deg_1", "HTTP 401 Unauthenticated", 401);
    kaggleHealthMonitor.markHealthy("ok_2");
    kaggleHealthMonitor.markHealthy("ok_3");

    const first = await (PipelineEngineService as any).selectLeastLoadedKaggleAccount();
    const second = await (PipelineEngineService as any).selectLeastLoadedKaggleAccount();
    const third = await (PipelineEngineService as any).selectLeastLoadedKaggleAccount();
    assert.deepEqual([first.username, second.username, third.username], ["ok_2", "ok_3", "ok_2"]);

    // Degrade remaining accounts -> isVmCpuFallbackActive() flips true & selectAlternateKaggleAccount returns null
    kaggleHealthMonitor.markDegraded("ok_2", "HTTP 401 Unauthenticated", 401);
    kaggleHealthMonitor.markDegraded("ok_3", "HTTP 401 Unauthenticated", 401);
    assert.equal(PipelineEngineService.isVmCpuFallbackActive(), true);
    const alt = await (PipelineEngineService as any).selectAlternateKaggleAccount(new Set(["deg_1"]));
    assert.equal(alt, null);

    // Protect active vm_cpu_fallback_<jobId>_* dir from orphan inspection
    fs.mkdirSync(fallbackDir, { recursive: true });
    fs.writeFileSync(path.join(fallbackDir, "sub_1080p.mp4"), "encoded");
    const oldTime = new Date(Date.now() - 30 * 60 * 1000);
    fs.utimesSync(fallbackDir, oldTime, oldTime);

    activeFallbackSet.add(999123);
    const reportActive = await PipelineEngineService.inspectStagedFilesOnDisk();
    const activeEntry = reportActive.files.find((f) => f.filename === "vm_cpu_fallback_999123_deadbeef1234");
    assert.ok(activeEntry);
    assert.equal(activeEntry.isOrphan, false);
    assert.equal(activeEntry.jobId, 999123);

    activeFallbackSet.delete(999123);
    const reportIdle = await PipelineEngineService.inspectStagedFilesOnDisk();
    const idleEntry = reportIdle.files.find((f) => f.filename === "vm_cpu_fallback_999123_deadbeef1234");
    assert.ok(idleEntry);
    assert.equal(idleEntry.isOrphan, true);
  } finally {
    activeFallbackSet.delete(999123);
    kaggleHealthMonitor.resetForTests();
    fs.rmSync(fallbackDir, { recursive: true, force: true });
    if (prevAccounts === undefined) {
      delete process.env.KAGGLE_ACCOUNTS;
    } else {
      process.env.KAGGLE_ACCOUNTS = prevAccounts;
    }
  }
});
