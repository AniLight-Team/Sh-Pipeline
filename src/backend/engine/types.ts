export interface KaggleAccount {
  username: string;
  key: string;
}

export interface HuggingFaceAccount {
  owner: string;
  bucket: string;
  token: string;
}

export interface AnimeToshoItem {
  id?: number;
  title: string;
  link?: string;
  torrent_url?: string;
  magnet_uri?: string;
  seeders?: number;
  leechers?: number;
  size?: number;
  info_hash?: string;
  article_url?: string;
  date?: number;
  num_files?: number;
  anidb_aid?: number | string | null;
  is_seadex?: boolean;
  provider?: "animetosho" | "tsukihime";
  tsukihime_id?: number;
  tsukihime_episode_no?: number | null;
  tsukihime_seeders_known?: boolean;
  audiolangs?: string[];
  sublangs?: string[];
  group_name?: string;
}

export type VideoResolutionQuality = "1080p" | "720p" | "480p";

export type CandidateSelectionTier =
  | "h264_multi"
  | "h264_single_1080p"
  | "hevc_av1_gpu";

export type PipelineExecutionType = "vm_remux" | "kaggle_gpu";

export type PipelineExecutionPolicy = "all" | "vm_remux_only" | "kaggle_gpu_only";
export type StreamType = "sub" | "dub";
export type JobKind = "release" | "stream_refresh" | "caption_refresh";

export interface ParsedReleaseTitle {
  group: string;
  groupLower: string;
  singleEp: number | null;
  relativeEpisode?: number;
  epRange: [number, number] | null;
  seasonNum: number | null;
  isBatch: boolean;
  isSeasonBatch?: boolean;
  isDualAudio: boolean;
  isEnglishDub: boolean;
  lacksSubtitles: boolean;
  isForeign: boolean;
  hasConfirmedEnglishSub?: boolean;
  hasForeignBranding?: boolean;
  isCam: boolean;
  isBluray: boolean;
  isWeb: boolean;
  isHevcOrAv1: boolean;
  isH264?: boolean;
  isHevc?: boolean;
  isAv1?: boolean;
  is1080p?: boolean;
  is720p?: boolean;
  is480p?: boolean;
  resolution?: VideoResolutionQuality;
  isBonusOrExtra: boolean;
  isWeirdOrPromo: boolean;
  isUnsupportedContainer: boolean;
  titleRaw?: string;
}

export interface ReleaseQualityEntry {
  quality: VideoResolutionQuality;
  item: AnimeToshoItem;
  effectiveEp: number | string;
  score: number;
}

export interface ReleaseCandidateBundle {
  group: string;
  groupLower: string;
  isH264: boolean;
  isDualAudio: boolean;
  isEnglishDub: boolean;
  isSolo: boolean;
  selectionTier: CandidateSelectionTier;
  pipelineType: PipelineExecutionType;
  bundleScore: number;
  primaryEntry: ReleaseQualityEntry;
  qualities: Partial<Record<VideoResolutionQuality, ReleaseQualityEntry>>;
}

export interface ClassifiedAudioTrack {
  streamIndex: number;
  audioIndex: number;
  language: string;
  title: string;
  channels: number;
  codec: string;
  isCommentary: boolean;
  isDefault: boolean;
}

export interface MkvStreamProbe {
  video: any[];
  audio: any[];
  subtitles: any[];
  isDualAudio: boolean;
  classifiedAudio: ClassifiedAudioTrack[];
  japaneseStreamIndex: number | null;
  englishStreamIndex: number | null;
  videoCodec?: string;
  pixelFormat?: string;
  width?: number;
  height?: number;
  isBrowserCompatibleH264?: boolean;
}

export interface R2SubtitleRecord {
  anime_id: number;
  episode_number: number;
  type: "sub" | "dub";
  language: string;
  path: string;
  role?: string;
  label?: string;
  url?: string;
  default_sub?: boolean;
  default_dub?: boolean;
}

export interface HfStoreRecord {
  anime_id: number;
  episode_number: number;
  type: string;
  quality: string;
  sha256: string;
  metadata: Record<string, any>;
  huggingface: {
    owner: string;
    repo: string;
    path: string;
    downloadUrl: string;
  };
}

export interface KiraBatchUploadItem {
  jobId: number;
  localFilePath: string;
  remoteFilename: string;
  sizeBytes: number;
}

export interface KiraBatchManifestItem {
  jobId: number;
  filename: string;
  animeId: number;
  anilistId?: number;
  anidbId?: number;
  episodeNumber: number;
  tracks: [string, number][];
  hf: HuggingFaceAccount;
  mode?: "remux" | "transcode";
  qualityFiles?: Partial<Record<VideoResolutionQuality, string>>;
  outputQualities?: Exclude<VideoResolutionQuality, "1080p">[];
}

export interface KiraBatchHfRecord extends HfStoreRecord {
  job_id?: number;
}

export interface KiraBatchKernelOutput {
  records: KiraBatchHfRecord[];
  completedJobIds: number[];
  failedJobs: { jobId: number; error: string }[];
}

export interface PipelineEncodedSource {
  quality: string;
  url: string;
  downloadUrl: string;
  sha256: string;
  sizeBytes?: number;
}

export interface PipelineSubtitleTrack {
  language: string;
  label: string;
  role: "dialogue" | "signs" | "sdh";
  path: string;
  url: string;
  isDefault: boolean;
}

export interface PipelineEpisodeResult {
  jobId: number;
  anilistId?: number | null;
  animeId?: number | null;
  anidbId?: number | null;
  episodeNumber: number;
  type: "sub" | "dub";
  kind?: JobKind | "quality_backfill";
  sourceJobId?: number | null;
  sourceUrl?: string;
  sources: PipelineEncodedSource[];
  subtitles: PipelineSubtitleTrack[];
  metadata?: Record<string, any>;
  completedAt: string;
  allTrackPayloads?: PipelineEpisodeResult[];
}

export interface EnqueueRequest {
  anilistId?: number;
  animeId?: number;
  anidbId?: number;
  episodeNumbers?: number[];
  episodes?: {
    episodeNumber: number;
    types: StreamType[];
    sourceJobId?: number | null;
    sourceUrl?: string;
    manualTsukihimeTorrentId?: number;
  }[];
  kind?: JobKind;
  requestId?: string;
  types?: ("sub" | "dub")[];
  knownTitles?: string[];
  episodeCount?: number;
  metadata?: Record<string, any>;
  executionPolicy?: PipelineExecutionPolicy;
  manualTsukihimeTorrentId?: number;
}

export interface EnqueueResponse {
  queuedJobs: {
    id: number;
    anilistId?: number | null;
    animeId?: number | null;
    anidbId?: number | null;
    episodeNumber: number;
    types: ("sub" | "dub")[];
  }[];
  skippedExisting: number;
}

export interface ActiveBatchSummary {
  id: number;
  status: string;
  pipelineType?: PipelineExecutionType;
  kaggleUsername: string | null;
  datasetSlug: string | null;
  kernelSlug: string | null;
  jobCount: number;
  totalBytes: number;
  elapsedSeconds: number;
  heartbeatAt: string;
  mode?: "vm_remux" | "kaggle_gpu";
  lastError?: string | null;
}

export type KaggleAccountHealthState = "healthy" | "degraded" | "unknown";

export interface KaggleAccountStatus {
  username: string;
  activeTasks: number;
  maxTasks: number;
  isBusy: boolean;
  slots: boolean[];
  health: KaggleAccountHealthState;
  healthy: boolean;
  degradedReason?: string | null;
  lastCheckedAt?: string | null;
  lastHealthyAt?: string | null;
  degradedSince?: string | null;
  consecutiveFailures?: number;
  inQueuedStallCooldown?: boolean;
  cooldownUntil?: string | null;
}

export interface VmCpuFallbackTelemetry {
  enabled: boolean;
  active: boolean; // True when all Kaggle accounts are degraded/unavailable and fallback is engaged
  activeJobs: number;
  maxConcurrentJobs: number;
  cpuCores: number;
  cpuModel: string;
  totalMemBytes: number;
  availableMemBytes: number;
  loadAvg1m: number;
  loadRatio: number;
  maxLoadRatio: number;
  threadsPerEncode: number;
  x264Preset: string;
  cooldownSeconds: number;
  nextAllowedAt: string | null;
  canStartNow: boolean;
  throttleReason: string | null;
}

export interface StagedFileDiskEntry {
  filename: string;
  fullPath: string;
  sizeBytes: number;
  modifiedAt: string;
  isDirectory: boolean;
  jobId: number | null;
  anilistId: number | null;
  animeTitle: string | null;
  episodeNumber: number | null;
  quality: VideoResolutionQuality | null;
  pipelineType: PipelineExecutionType | null;
  jobStatus: string | null;
  isOrphan: boolean;
}

export interface StorageInspectionReport {
  stagingDir: string;
  downloadDir: string;
  totalDiskBytes: number;
  maxStagingBytes: number;
  freeDiskBytes: number;
  fileCount: number;
  orphanCount: number;
  orphanBytes: number;
  files: StagedFileDiskEntry[];
}

export interface PipelineStats {
  executionPolicy: PipelineExecutionPolicy;
  activeBatch: ActiveBatchSummary | null;
  activeBatches: ActiveBatchSummary[];
  concurrency: {
    active: number;
    max: number; // total healthy kaggle accounts * maxPerAccount
    accountsCount: number;
    healthyAccountsCount?: number;
    degradedAccountsCount?: number;
    allKaggleDegraded?: boolean;
    maxPerAccount: number;
    computeMode?: "cpu" | "gpu";
    x264Preset?: string;
    vmActive?: number;
    vmMax?: number;
    vmCpuFallbackActive?: number;
    vmCpuFallbackMax?: number;
    discoveryConcurrency?: number;
  };
  vmCpuFallback?: VmCpuFallbackTelemetry;
  kaggleHealth?: {
    healthyCount: number;
    degradedCount: number;
    totalCount: number;
    allDegraded: boolean;
    lastPollAt: string | null;
    pollIntervalSeconds: number;
  };
  queue: {
    queued: number;
    downloading: number;
    staged: number;
    encoding: number;
    completed: number;
    failed: number;
    paused: number;
    skipped: number;
    total: number;
    stagedRemux?: number;
    stagedGpu?: number;
  };
  storage: {
    stagedBytes: number;
    stagedCount: number;
    maxBatchItems: number;
    maxBatchBytes?: number;
    maxStagingBytes: number;
    minFreeBytes: number;
    stagingDir: string;
    downloadDir?: string;
    isAtCapacity?: boolean;
  };
  accounts: {
    kaggle: KaggleAccountStatus[];
    huggingFace: { owner: string; bucket: string }[];
  };
  engine: {
    isRunning: boolean;
    isPaused: boolean;
    uptimeSeconds: number;
    lastWatchdogRun: string | null;
    pendingCallbacks?: number;
    executionPolicy?: PipelineExecutionPolicy;
    kaggleComputeMode?: "cpu" | "gpu";
  };
}

export interface AnimeResolvedMetadata {
  anilistId: number;
  animeId?: number;
  anidbId?: number;
  malId?: number;
  tsukihimeId?: number;
  titleRomaji?: string;
  titleEnglish?: string;
  titleNative?: string;
  primaryTitle: string;
  synonyms: string[];
  totalEpisodes?: number;
  coverImage?: string;
  status?: string;
  source: string;
}

