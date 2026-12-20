import fs from "fs";
import os from "os";
import {
  KIRA_VM_CPU_FALLBACK_ENABLED,
  KIRA_VM_CPU_FALLBACK_MAX_LOAD_RATIO,
  KIRA_VM_CPU_FALLBACK_COOLDOWN_SEC_OVERRIDE,
  KIRA_VM_CPU_FALLBACK_THREADS_OVERRIDE,
  KIRA_VM_CPU_FALLBACK_PRESET_OVERRIDE,
  KIRA_VM_CPU_FALLBACK_MIN_FREE_MEM_MB_OVERRIDE,
} from "../config.js";

export interface VmHardwareSample {
  cpuCores: number;
  cpuModel: string;
  totalMemBytes: number;
  availableMemBytes: number;
  loadAvg1m: number;
  platform: NodeJS.Platform;
}

export interface VmCpuFallbackProfile {
  enabled: boolean;
  cpuCores: number;
  cpuModel: string;
  totalMemBytes: number;
  availableMemBytes: number;
  loadAvg1m: number;
  loadRatio: number;
  maxLoadRatio: number;
  minFreeMemBytes: number;
  threadsPerEncode: number;
  x264Preset: string;
  maxConcurrentJobs: number;
  cooldownMs: number;
  interQualityPauseMs: number;
}

export interface VmCpuFallbackGateResult {
  allowed: boolean;
  reason: string | null;
  waitMs: number;
}

/**
 * Reads MemAvailable from /proc/meminfo on Linux (which accurately includes reclaimable
 * OS page cache, unlike os.freemem()), falling back to os.freemem() on non-Linux hosts.
 */
export function readAvailableMemoryBytes(): number {
  if (process.platform === "linux") {
    try {
      const raw = fs.readFileSync("/proc/meminfo", "utf8");
      const match = raw.match(/^MemAvailable:\s+(\d+)\s+kB$/m);
      if (match) {
        const kb = Number.parseInt(match[1], 10);
        if (Number.isFinite(kb) && kb > 0) {
          return kb * 1024;
        }
      }
    } catch {
      // Fallback to os.freemem()
    }
  }
  return os.freemem();
}

/**
 * Inspects the host VM's current CPU/RAM capability and calculates a conservative,
 * non-overloading software libx264 profile:
 * - Strictly 1 concurrent fallback transcode at a time.
 * - Uses at most 50% of logical CPU cores (capped at 8 threads, floor 1) so Fastify,
 *   Main Backend, PostgreSQL, Transmission, Inngest, and VM direct-remux remain responsive.
 * - Chooses `veryfast` on <=4-core or <6 GB RAM VMs, and `faster` on larger VMs.
 * - Scales inter-job cooldown frequency by VM size (5m on <=2 cores, 3m on 3-4 cores, 2m on 5+ cores).
 */
export function inspectVmCapability(sampleOverride?: Partial<VmHardwareSample>): VmCpuFallbackProfile {
  const cpus = os.cpus();
  const platform = sampleOverride?.platform ?? process.platform;
  const cpuCores = Math.max(1, Math.floor(sampleOverride?.cpuCores ?? (cpus.length || 1)));
  const cpuModel = sampleOverride?.cpuModel ?? (cpus[0]?.model?.trim() || "unknown");
  const totalMemBytes = Math.max(
    512 * 1024 * 1024,
    sampleOverride?.totalMemBytes ?? os.totalmem(),
  );
  const availableMemBytes = Math.max(
    0,
    sampleOverride?.availableMemBytes ?? readAvailableMemoryBytes(),
  );
  const rawLoad1m =
    sampleOverride?.loadAvg1m !== undefined
      ? sampleOverride.loadAvg1m
      : platform === "linux"
        ? os.loadavg()[0] || 0
        : 0;
  const loadAvg1m = Math.max(0, Number.isFinite(rawLoad1m) ? rawLoad1m : 0);
  const loadRatio = cpuCores > 0 ? loadAvg1m / cpuCores : 0;

  const totalMemGb = totalMemBytes / 1024 ** 3;

  // Never exceed 50% of host cores (capped at 8) unless explicitly overridden
  let autoThreads: number;
  if (cpuCores <= 2) {
    autoThreads = 1;
  } else if (cpuCores <= 4) {
    autoThreads = 2;
  } else {
    autoThreads = Math.max(2, Math.min(8, Math.floor(cpuCores * 0.5)));
  }

  const threadsPerEncode =
    KIRA_VM_CPU_FALLBACK_THREADS_OVERRIDE !== null
      ? Math.max(1, Math.min(cpuCores, KIRA_VM_CPU_FALLBACK_THREADS_OVERRIDE))
      : autoThreads;

  const x264Preset =
    KIRA_VM_CPU_FALLBACK_PRESET_OVERRIDE ??
    (cpuCores <= 4 || totalMemGb < 6 ? "veryfast" : "faster");

  // Decent pacing cooldown between consecutive VM CPU transcode jobs so the VM stays cool & responsive
  const autoCooldownSec = cpuCores <= 2 ? 300 : cpuCores <= 4 ? 180 : 120;
  const cooldownSec =
    KIRA_VM_CPU_FALLBACK_COOLDOWN_SEC_OVERRIDE !== null
      ? KIRA_VM_CPU_FALLBACK_COOLDOWN_SEC_OVERRIDE
      : autoCooldownSec;

  // Keep a safe free-RAM floor (20% of RAM, clamped to [384 MiB, 1024 MiB])
  const autoMinFreeMemBytes = Math.max(
    384 * 1024 * 1024,
    Math.min(1024 * 1024 * 1024, Math.floor(totalMemBytes * 0.2)),
  );
  const minFreeMemBytes =
    KIRA_VM_CPU_FALLBACK_MIN_FREE_MEM_MB_OVERRIDE !== null
      ? KIRA_VM_CPU_FALLBACK_MIN_FREE_MEM_MB_OVERRIDE * 1024 * 1024
      : autoMinFreeMemBytes;

  return {
    enabled: KIRA_VM_CPU_FALLBACK_ENABLED,
    cpuCores,
    cpuModel,
    totalMemBytes,
    availableMemBytes,
    loadAvg1m: Number(loadAvg1m.toFixed(2)),
    loadRatio: Number(loadRatio.toFixed(2)),
    maxLoadRatio: KIRA_VM_CPU_FALLBACK_MAX_LOAD_RATIO,
    minFreeMemBytes,
    threadsPerEncode,
    x264Preset,
    maxConcurrentJobs: 1,
    cooldownMs: cooldownSec * 1000,
    interQualityPauseMs: cpuCores <= 2 ? 10_000 : 5_000,
  };
}

/**
 * Evaluates whether it is currently safe to launch an on-VM CPU fallback transcode job
 * without overloading the host VM.
 */
export function evaluateVmCpuFallbackGate(
  profile: VmCpuFallbackProfile,
  state: {
    activeVmCpuFallbackCount: number;
    activeVmRemuxCount: number;
    nextAllowedAt: number;
    nowMs?: number;
    ignoreCooldown?: boolean;
  },
): VmCpuFallbackGateResult {
  const nowMs = state.nowMs ?? Date.now();

  if (!profile.enabled) {
    return {
      allowed: false,
      reason: "On-VM CPU fallback is disabled (KIRA_VM_CPU_FALLBACK_ENABLED=false)",
      waitMs: 0,
    };
  }

  if (state.activeVmCpuFallbackCount >= profile.maxConcurrentJobs) {
    return {
      allowed: false,
      reason: `VM CPU fallback already running (${state.activeVmCpuFallbackCount}/${profile.maxConcurrentJobs} active job)`,
      waitMs: 0,
    };
  }

  if (!state.ignoreCooldown && state.nextAllowedAt > nowMs) {
    const waitMs = state.nextAllowedAt - nowMs;
    return {
      allowed: false,
      reason: `Pacing cooldown between VM CPU encodes (${Math.ceil(waitMs / 1000)}s remaining)`,
      waitMs,
    };
  }

  if (profile.cpuCores <= 2 && state.activeVmRemuxCount > 0) {
    return {
      allowed: false,
      reason: `Deferring VM CPU encode while ${state.activeVmRemuxCount} local H.264 remux job(s) run on ${profile.cpuCores}-core VM`,
      waitMs: 15_000,
    };
  }

  if (profile.loadRatio > profile.maxLoadRatio) {
    return {
      allowed: false,
      reason: `VM CPU load (${profile.loadAvg1m.toFixed(2)} across ${profile.cpuCores} cores = ${Math.round(profile.loadRatio * 100)}%) exceeds ${Math.round(profile.maxLoadRatio * 100)}% safe ceiling`,
      waitMs: 30_000,
    };
  }

  if (profile.availableMemBytes < profile.minFreeMemBytes) {
    const availMb = Math.round(profile.availableMemBytes / (1024 * 1024));
    const minMb = Math.round(profile.minFreeMemBytes / (1024 * 1024));
    return {
      allowed: false,
      reason: `VM available RAM (${availMb} MiB) is below safe floor (${minMb} MiB)`,
      waitMs: 30_000,
    };
  }

  return { allowed: true, reason: null, waitMs: 0 };
}
