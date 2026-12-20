import { useDialog } from "../hooks/useDialog.js";
import React, { useState } from "react";
import { X, Cpu, CheckCircle2, Zap, AlertTriangle, RefreshCw, Server } from "lucide-react";
import type { PipelineStats } from "../../backend/engine/types.js";
import { api } from "../api.js";

interface KaggleAccountsModalProps {
  isOpen: boolean;
  onClose: () => void;
  stats: PipelineStats | null;
  onNotice?: (message: string) => void;
}

export function KaggleAccountsModal({ isOpen, onClose, stats, onNotice }: KaggleAccountsModalProps) {
  useDialog(isOpen, onClose);
  const [checking, setChecking] = useState(false);

  if (!isOpen) return null;

  const accounts = stats?.accounts?.kaggle || [];
  const activeBatches = stats?.activeBatches || [];
  const computeMode = stats?.concurrency?.computeMode ?? "cpu";
  const isGpuMode = computeMode === "gpu";
  const x264Preset = stats?.concurrency?.x264Preset || "faster";
  const maxPerAccount = stats?.concurrency?.maxPerAccount || accounts[0]?.maxTasks || (isGpuMode ? 2 : 3);
  const healthyCount = stats?.kaggleHealth?.healthyCount ?? accounts.filter((a) => a.health === "healthy").length;
  const degradedCount = stats?.kaggleHealth?.degradedCount ?? accounts.filter((a) => a.health === "degraded").length;
  const unknownCount = accounts.filter((a) => a.health === "unknown").length;
  const allDegraded = stats?.kaggleHealth?.allDegraded ?? (accounts.length === 0 || degradedCount === accounts.length);
  const pollIntervalSec = stats?.kaggleHealth?.pollIntervalSeconds || 3600;
  const pollIntervalLabel =
    pollIntervalSec >= 3600
      ? `${Number((pollIntervalSec / 3600).toFixed(1))}h`
      : `${Math.max(1, Math.round(pollIntervalSec / 60))}m`;
  const totalSlots = stats?.concurrency?.max ?? (allDegraded ? 0 : Math.max(maxPerAccount, healthyCount * maxPerAccount));
  const activeSlots = stats?.concurrency?.active || 0;
  const computeDesc = isGpuMode ? "T4×2 GPU" : `CPU libx264 (${x264Preset})`;
  const vmFallback = stats?.vmCpuFallback;

  const handleRecheckHealth = async () => {
    if (checking) return;
    setChecking(true);
    try {
      const res = await api("/api/system/check-kaggle-health", { method: "POST" });
      onNotice?.(res.message || "Kaggle health check completed.");
    } catch (err) {
      onNotice?.(err instanceof Error ? err.message : "Health check failed.");
    } finally {
      setChecking(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="kaggle-modal-title"
      className="fixed inset-0 z-50 bg-[#302e2a]/35 backdrop-blur-sm flex items-center justify-center p-4"
    >
      <div className="surface-panel rounded-xl max-w-2xl w-full p-6 shadow-2xl relative max-h-[90vh] overflow-y-auto">
        <div className="flex items-start justify-between pb-4 border-b border-[#e6e3db]">
          <div className="flex items-center gap-3 pr-8">
            <div className="w-9 h-9 rounded-lg bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center text-[#9a563b] shrink-0">
              <Cpu className="w-4 h-4" />
            </div>
            <div>
              <h3 id="kaggle-modal-title" className="text-base font-bold text-[#302e2a]">
                Kaggle {isGpuMode ? "GPU" : "CPU"} Cluster & Account Pool
              </h3>
              <p className="text-xs text-[#817a70] mt-0.5">
                {healthyCount}/{accounts.length} healthy {accounts.length === 1 ? "account" : "accounts"} in round-robin · {maxPerAccount} {computeDesc} slots/account ({totalSlots} active pool slots)
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleRecheckHealth}
              disabled={checking}
              className="btn-secondary px-2.5 py-1.5 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${checking ? "animate-spin" : ""}`} />
              <span>{checking ? "Checking..." : "Check Health"}</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close Kaggle cluster modal"
              className="btn-secondary w-8 h-8 rounded-lg flex items-center justify-center text-[#716c63] hover:text-[#302e2a] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Cluster Summary Bar */}
        <div className="my-4 p-4 rounded-lg bg-[#f5f3ed] border border-[#e6e3db] flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-xs text-[#716c63]">
              Active Concurrent {isGpuMode ? "GPU" : "CPU"} Sessions
            </div>
            <div className="text-xl font-bold font-mono tabular-nums text-[#302e2a] mt-0.5">
              {activeSlots}{" "}
              <span className="text-xs text-[#817a70] font-normal">/ {totalSlots} healthy slots</span>
            </div>
          </div>
          <div className="text-xs font-mono text-right">
            {allDegraded ? (
              <span className="text-[#ad4a3e] font-semibold">All Kaggle Accounts Degraded</span>
            ) : unknownCount > 0 && healthyCount === 0 ? (
              <span className="text-[#716c63]">Checking Kaggle Account Health...</span>
            ) : degradedCount > 0 ? (
              <span className="text-[#92703e]">
                Degraded Pool ({healthyCount}/{accounts.length} Healthy · Round-Robin)
              </span>
            ) : activeSlots >= totalSlots && totalSlots > 0 ? (
              <span className="text-[#92703e]">Cluster at Full Capacity</span>
            ) : activeSlots > 0 ? (
              <span className="text-[#9a563b]">Active Encoding ({activeSlots} running)</span>
            ) : (
              <span className="text-[#52734c]">All Healthy · Slots Available</span>
            )}
            {stats?.kaggleHealth?.lastPollAt && (
              <div className="text-[11px] text-[#817a70] mt-0.5">
                Last poll: {new Date(stats.kaggleHealth.lastPollAt).toLocaleTimeString()} (every {pollIntervalLabel})
              </div>
            )}
          </div>
        </div>

        {/* On-VM CPU Fallback Status Banner (shown when all Kaggle accounts are degraded or fallback is running) */}
        {vmFallback && (allDegraded || vmFallback.activeJobs > 0) && (
          <div className="mb-4 p-4 rounded-lg bg-[#fbf6ee] border border-[#e3c9a4]">
            <div className="flex items-center justify-between gap-2 mb-1.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-[#7a4b1f]">
                <Server className="w-4 h-4 shrink-0" />
                <span>
                  On-VM CPU Fallback {vmFallback.active ? "Engaged" : "Standby"} (libx264 · {vmFallback.x264Preset})
                </span>
              </div>
              <span className="text-xs font-mono text-[#7a4b1f]">
                {vmFallback.activeJobs}/{vmFallback.maxConcurrentJobs} active
              </span>
            </div>
            <p className="text-xs text-[#6f5d47]">
              VM capability: {vmFallback.cpuCores} vCPU ({vmFallback.threadsPerEncode} threads cap, nice 19),{" "}
              {(vmFallback.availableMemBytes / 1024 ** 3).toFixed(1)}/{(vmFallback.totalMemBytes / 1024 ** 3).toFixed(1)} GB RAM free,{" "}
              load {vmFallback.loadAvg1m.toFixed(2)} ({Math.round(vmFallback.loadRatio * 100)}% / {Math.round(vmFallback.maxLoadRatio * 100)}% max),{" "}
              {vmFallback.cooldownSeconds}s cooldown between episodes.
            </p>
            {vmFallback.throttleReason && vmFallback.activeJobs === 0 && (
              <p className="text-[11px] font-mono text-[#92703e] mt-1">
                Throttle: {vmFallback.throttleReason}
              </p>
            )}
          </div>
        )}

        {/* Account Cards */}
        <div className="space-y-3">
          <h4 className="text-xs font-semibold text-[#716c63]">
            Account Health & Round-Robin Slot Allocation
          </h4>

          {accounts.length === 0 ? (
            <div className="p-6 text-center text-[#817a70] text-xs rounded-lg bg-[#f5f3ed] border border-[#e6e3db]">
              No Kaggle accounts found in environment (KAGGLE_ACCOUNTS).
            </div>
          ) : (
            accounts.map((acc, idx) => {
              const accountBatches = activeBatches.filter((b) => b.kaggleUsername === acc.username);
              const slotCount = Math.max(1, acc.maxTasks || maxPerAccount);
              const isDegraded = acc.health === "degraded";
              const isUnknown = acc.health === "unknown";
              const slotGridClass =
                slotCount >= 4
                  ? "grid grid-cols-2 sm:grid-cols-4 gap-2.5"
                  : slotCount === 3
                    ? "grid grid-cols-3 gap-2.5"
                    : "grid grid-cols-2 gap-2.5";

              return (
                <div
                  key={acc.username || idx}
                  className={`p-4 rounded-lg border ${
                    isDegraded
                      ? "bg-[#fcf5f4] border-[#e8c5c0]"
                      : "bg-[#f5f3ed] border-[#e6e3db]"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
                    <div className="flex items-center gap-2 font-mono text-xs">
                      <span className="font-semibold text-[#302e2a]">@{acc.username}</span>
                      <span className="text-[#817a70]">· #{idx + 1}</span>
                      {isDegraded ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#ad4a3e]/10 text-[#ad4a3e] border border-[#ad4a3e]/30 text-[11px]">
                          <AlertTriangle className="w-3 h-3" />
                          Degraded
                        </span>
                      ) : isUnknown ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#817a70]/10 text-[#716c63] border border-[#e6e3db] text-[11px]">
                          Pending check
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#52734c]/10 text-[#52734c] border border-[#52734c]/30 text-[11px]">
                          <CheckCircle2 className="w-3 h-3" />
                          Healthy
                        </span>
                      )}
                      {acc.inQueuedStallCooldown && !isDegraded && (
                        <span className="px-2 py-0.5 rounded-full bg-[#92703e]/10 text-[#92703e] border border-[#92703e]/30 text-[11px]">
                          Queue cooldown
                        </span>
                      )}
                    </div>
                    <span className="text-xs font-mono tabular-nums text-[#716c63]">
                      {acc.activeTasks} / {slotCount} slots active
                    </span>
                  </div>

                  {isDegraded && acc.degradedReason && (
                    <div className="mb-2.5 text-[11px] font-mono text-[#ad4a3e] break-words">
                      Skipped in round-robin · {acc.degradedReason}
                    </div>
                  )}

                  <div className={slotGridClass}>
                    {Array.from({ length: slotCount }, (_, slotIdx) => {
                      const isOccupied = Boolean(acc.slots?.[slotIdx] ?? acc.activeTasks >= slotIdx + 1);
                      return (
                        <div
                          key={slotIdx}
                          className={`p-2.5 rounded-lg border text-xs font-mono flex items-center justify-between ${
                            isDegraded
                              ? "bg-[#fffefa]/60 border-[#e8c5c0] text-[#ad4a3e]/70"
                              : isOccupied
                                ? "bg-indigo-500/10 border-indigo-500/30 text-[#302e2a]"
                                : "bg-[#fffefa] border-[#e6e3db] text-[#817a70]"
                          }`}
                        >
                          <div className="flex items-center gap-2">
                            <Zap
                              className={`w-3.5 h-3.5 ${
                                isDegraded
                                  ? "text-[#ad4a3e]/60"
                                  : isOccupied
                                    ? "text-[#9a563b]"
                                    : "text-[#817a70]"
                              }`}
                            />
                            <span>Slot {slotIdx + 1}</span>
                          </div>
                          <span>{isDegraded ? "Paused" : isOccupied ? "Running" : "Idle"}</span>
                        </div>
                      );
                    })}
                  </div>

                  {accountBatches.length > 0 && (
                    <div className="mt-3 pt-2.5 border-t border-[#e6e3db] flex flex-wrap gap-3">
                      {accountBatches.map((b) => (
                        <div
                          key={b.id}
                          className="flex items-center gap-1.5 text-xs font-mono text-[#5b554a]"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5 text-[#52734c]" />
                          <span>Batch #{b.id} ({b.jobCount} files)</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        <div className="mt-5 pt-4 border-t border-[#e6e3db] flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="btn-secondary px-4 py-2 rounded-lg text-xs font-medium cursor-pointer"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
