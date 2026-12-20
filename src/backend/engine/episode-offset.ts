import { sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { log } from "../utils/logger.js";
import { AnimeMetadataResolver, type AniListFuzzyDate, type AniListOffsetMedia, type AniListOffsetRelationNode } from "./metadata-resolver.js";
import { ReleaseFilter } from "./release-filter.js";
import type { AnimeToshoItem } from "./types.js";

export interface AnimeDiscoveryRule {
  id: number;
  anilistId: number | null;
  animeId: number | null;
  episodeOffset: number;
  sourceTsukihimeId: number | null;
  sourceAnidbId: number | null;
  searchTitles: string[];
  notes: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface LocalEpisodeScheduleInfo {
  episodeNumber: number;
  title?: string | null;
  /** Original (sub) broadcast air timestamp in Unix epoch seconds. */
  airedAtSec?: number | null;
}

export interface PrequelChainEntry {
  anilistId?: number | null;
  /** Cumulative offset when release numbering continues through (and includes) this prequel. */
  offset: number;
  /** When this prequel started airing (Unix epoch seconds). */
  startSec: number | null;
}

export interface PrequelOffsetContext {
  /** Cumulative episode offsets derived strictly from verified PREQUEL chain(s), sorted ascending. */
  candidateOffsets: number[];
  /** Start dates (Unix epoch seconds) of immediate/chained prequels for premiere falsification. */
  prequelStartDates: number[];
  /** Local episodes with their original (sub) air dates and titles. */
  localEpisodes: LocalEpisodeScheduleInfo[];
  /** The PREQUEL chain nearest-first, each with its cumulative offset and start date. */
  prequelChain?: PrequelChainEntry[];
  /** Episode count of this entry, when known. */
  localEpisodeCount?: number | null;
  /**
   * Cumulative offset of the nearest prequels that share this entry's MAL ID. MAL, and the AniDB-keyed
   * torrent indexes that follow it, then list them as one show (e.g. Steel Ball Run 1st STAGE + 2nd-3rd STAGE).
   */
  mergedPrequelOffset?: number | null;
  /** Where the context came from, for logs. */
  source?: "database" | "anilist" | "anilist_stale" | "none";
}

export interface OffsetDetectionResult {
  offset: number;
  strict: boolean;
  reason: string;
  /**
   * Verified offsets for individual numbering schemes (see ReleaseFilter.numberingSchemeKey).
   * A release whose scheme is listed here only matches `targetEp + offset`, whatever the global offset is,
   * so cumulative (S06E12) and per-entry (S07E11) numbering can both be used for the same episode.
   */
  schemeOffsets?: Record<string, number>;
  /**
   * Numbering schemes whose uploads contradict the global offset without proving another one
   * (e.g. a lone S07E11 next to verified cumulative S06E12 releases). Their releases are skipped.
   */
  excludedSchemes?: string[];
  evidence?: {
    candidateOffset: number;
    exactAirDateMatches: number;
    zeroExactAirDateMatches: number;
    earlyViolations: number;
    zeroEarlyViolations: number;
    titleMatches: number;
    zeroTitleMatches: number;
    prequelDateMatches: number;
  };
}

const HOUR_SEC = 3600;
const DAY_SEC = 86_400;
const AIR_DATE_EARLY_TOLERANCE_SEC = 36 * HOUR_SEC; // Allow timezone/early web premiere up to 36h before airedAt
const AIR_DATE_LATE_EXACT_SEC = 60 * HOUR_SEC; // Allow up to 60h after airedAt for exact match
const AIR_DATE_VIOLATION_EARLY_SEC = 72 * HOUR_SEC; // > 72h before airedAt cannot be this episode
const AIR_DATE_DELAY_MAX_SEC = 21 * DAY_SEC; // Legal broadcast delay window (up to 3 weeks)

const GENERIC_EPISODE_TITLE =
  /^(?:episode|ep|ova|ona|special|recap|prologue|finale|interlude|part|stage|chapter|act)?\s*#?\d*(?:\.\d+)?$/i;

export function normalizeEpisodeSubTitle(raw: string | null | undefined): string {
  if (!raw) return "";
  let cleaned = raw
    .normalize("NFKC")
    .normalize("NFD")
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
    .normalize("NFC")
    .trim();
  if (!cleaned || GENERIC_EPISODE_TITLE.test(cleaned)) return "";
  cleaned = cleaned
    .replace(/^(?:episode|ep|act|chapter|stage|part)\s*#?\d+[\s.:—–-]+/i, "")
    .replace(/['’`]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
  const significant = cleaned.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
  if (significant < 6 || GENERIC_EPISODE_TITLE.test(cleaned)) return "";
  return cleaned;
}

function isBatchDropSchedule(episodes: LocalEpisodeScheduleInfo[]): boolean {
  const dated = episodes
    .map(ep => ep.airedAtSec)
    .filter((sec): sec is number => typeof sec === "number" && Number.isFinite(sec) && sec > 0)
    .sort((a, b) => a - b);
  if (dated.length < 3) return false;
  let sameDayPairs = 0;
  for (let i = 1; i < dated.length; i++) {
    if (dated[i] - dated[i - 1] <= DAY_SEC) sameDayPairs++;
  }
  // If half or more adjacent episodes dropped within 24h (e.g. Netflix full-cour batch drop),
  // air dates cannot distinguish offsets.
  return sameDayPairs >= Math.ceil((dated.length - 1) / 2);
}

/**
 * Pure, evidence-backed cumulative episode offset detector.
 *
 * Guarantees zero impact on normal anime:
 * - Never invents arbitrary offsets: only evaluates offsets `K > 0` present in `context.candidateOffsets`
 *   (derived from real PREQUEL relations).
 * - Uses earliest healthy torrent upload timestamps per episode against original (`sub`) air dates,
 *   making it resilient to late fansubs, archive re-encodes, and mid-season broadcast delays.
 * - Uses asymmetric early-violation detection so a delayed mid-season episode never tricks the
 *   detector into shifting a normal anime OR flipping a true offset back to 0.
 * - Also verifies episode titles (for Netflix/WEB-DL rips with episode titles in filenames) and
 *   prequel-matched Tsukihime `episode_no` mappings.
 */
interface EpisodeReleaseObservation {
  /** Episode number as written in the release title. */
  ep: number;
  /** Upload time in Unix epoch seconds, when known. */
  sec: number | null;
  /** Release title normalized for episode-title matching. */
  normalizedTitle: string;
  /** Tsukihime's own episode number for the release, when verified. */
  indexed?: number;
  /** See ReleaseFilter.numberingSchemeKey. */
  schemeKey: string | null;
}

function normalizeReleaseText(raw: string): string {
  return raw
    .normalize("NFKC")
    .normalize("NFD")
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
    .normalize("NFC")
    .replace(/['’`]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}

function collectEpisodeReleaseObservations(
  torrents: AnimeToshoItem[],
  knownTitles?: (string | null | undefined)[],
): EpisodeReleaseObservation[] {
  const observations: EpisodeReleaseObservation[] = [];
  for (const item of torrents) {
    if (!item?.title?.trim() || ReleaseFilter.hasWatermarkedSource(item.title)) continue;
    if ((item.seeders ?? 1) <= 0) continue;
    const verified = item.provider === "tsukihime" || Number(item.anidb_aid) > 0;
    if (knownTitles?.length && !ReleaseFilter.matchesSeriesTitle(item.title, knownTitles, {
      allowUnmarkedSeason: verified,
      allowVerifiedSeason: verified,
    })) {
      continue;
    }
    const parsed = ReleaseFilter.parseTitle(item.title, knownTitles, item);
    if (
      parsed.isBatch ||
      parsed.isBonusOrExtra ||
      parsed.isWeirdOrPromo ||
      parsed.isUnsupportedContainer ||
      parsed.seasonNum === 0 ||
      parsed.singleEp === null ||
      parsed.singleEp <= 0
    ) {
      continue;
    }

    const rawDate = Number(item.date);
    // Normalize milliseconds -> seconds if needed
    const sec = Number.isFinite(rawDate) && rawDate > 946_684_800
      ? (rawDate > 10_000_000_000 ? Math.floor(rawDate / 1000) : Math.floor(rawDate))
      : null;
    const indexed =
      typeof item.tsukihime_episode_no === "number" &&
      Number.isSafeInteger(item.tsukihime_episode_no) &&
      item.tsukihime_episode_no > 0 &&
      (item.provider === "tsukihime" || item.tsukihime_id)
        ? item.tsukihime_episode_no
        : undefined;
    observations.push({
      ep: parsed.singleEp,
      sec,
      normalizedTitle: normalizeReleaseText(item.title),
      indexed,
      schemeKey: ReleaseFilter.numberingSchemeKey(item.title, parsed),
    });
  }
  return observations;
}

function sanitizeCandidateOffsets(context: PrequelOffsetContext): number[] {
  return Array.from(
    new Set(
      (context.candidateOffsets || []).filter(
        off => typeof off === "number" && Number.isSafeInteger(off) && off > 0 && off <= 2000,
      ),
    ),
  ).sort((a, b) => a - b);
}

function usableLocalEpisodes(context: PrequelOffsetContext): LocalEpisodeScheduleInfo[] {
  return (context.localEpisodes || []).filter(
    ep => Number.isSafeInteger(ep.episodeNumber) && ep.episodeNumber > 0,
  );
}

/**
 * The torrent index's own numbering spans the merged prequels: the prequels share this entry's MAL ID,
 * and the index's episode total equals this entry's count plus their episodes (Steel Ball Run: 1 + 11 = 12).
 */
function mergedProviderOffset(
  context: PrequelOffsetContext,
  candidateOffsets: number[],
  providerTotalEpisodes?: number | null,
): number | null {
  const merged = Number(context.mergedPrequelOffset);
  const localCount = Number(context.localEpisodeCount);
  const providerTotal = Number(providerTotalEpisodes);
  if (!Number.isSafeInteger(merged) || merged <= 0 || !candidateOffsets.includes(merged)) return null;
  if (!Number.isSafeInteger(localCount) || localCount <= 0 || !Number.isSafeInteger(providerTotal)) return null;
  return providerTotal === localCount + merged ? merged : null;
}

export function detectVerifiedEpisodeOffset(params: {
  torrents: AnimeToshoItem[];
  knownTitles?: (string | null | undefined)[];
  targetEp: number;
  totalExpectedEps?: number | null;
  context: PrequelOffsetContext;
  /** Episode total of the torrent index's (Tsukihime) entry for this anime, when known. */
  providerTotalEpisodes?: number | null;
}): OffsetDetectionResult {
  const candidateOffsets = sanitizeCandidateOffsets(params.context);
  if (candidateOffsets.length === 0 || !params.torrents.length) {
    return { offset: 0, strict: false, reason: "no_prequel_candidates" };
  }
  const observations = collectEpisodeReleaseObservations(params.torrents, params.knownTitles);
  if (observations.length === 0) {
    return { offset: 0, strict: false, reason: "no_usable_torrents" };
  }

  const result = detectGlobalEpisodeOffset({ ...params, candidateOffsets, observations });
  const localEpisodes = usableLocalEpisodes(params.context);
  const schemes = resolveNumberingSchemes({
    observations,
    localEpisodes,
    candidateOffsets,
    globalOffset: result.offset,
    batchDrop: isBatchDropSchedule(localEpisodes),
  });
  return {
    ...result,
    ...(Object.keys(schemes.pinned).length ? { schemeOffsets: schemes.pinned } : {}),
    ...(schemes.excluded.length ? { excludedSchemes: schemes.excluded } : {}),
  };
}

/**
 * Checks each numbering scheme (one SxxEyy season label across groups, or one group's bare numbers)
 * against the air dates and episode titles, so a feed that mixes cumulative numbering (S06E12) with
 * per-entry numbering (S07E11) never reads one as the other.
 *
 * Timing alone cannot tell an on-time per-entry release from a cumulative one uploaded a week late
 * (both land on the next episode's air date), so a scheme is only pinned on firm evidence. Among the
 * offsets its uploads never contradict, the one most of its uploads line up with is:
 * - pinned when it is the global offset;
 * - pinned when it is another offset and either the global offset is impossible for the scheme (an episode
 *   uploaded days before it aired) or its episode titles match while nothing lines up with the global one;
 * - otherwise excluded, as is a scheme that rules the global offset out with no clear alternative.
 * A scheme with no aligned uploads and no contradiction is left alone, following the global offset.
 */
function resolveNumberingSchemes(params: {
  observations: EpisodeReleaseObservation[];
  localEpisodes: LocalEpisodeScheduleInfo[];
  candidateOffsets: number[];
  globalOffset: number;
  batchDrop: boolean;
}): { pinned: Record<string, number>; excluded: string[] } {
  const { observations, localEpisodes, candidateOffsets, globalOffset, batchDrop } = params;
  const pinned: Record<string, number> = {};
  const excluded: string[] = [];
  const schemes = new Map<string, { firstSec: Map<number, number>; titles: Map<number, string[]> }>();
  for (const obs of observations) {
    if (!obs.schemeKey) continue;
    let scheme = schemes.get(obs.schemeKey);
    if (!scheme) {
      scheme = { firstSec: new Map(), titles: new Map() };
      schemes.set(obs.schemeKey, scheme);
    }
    if (obs.sec !== null) {
      const prev = scheme.firstSec.get(obs.ep);
      if (prev === undefined || obs.sec < prev) scheme.firstSec.set(obs.ep, obs.sec);
    }
    const titles = scheme.titles.get(obs.ep) ?? [];
    titles.push(obs.normalizedTitle);
    scheme.titles.set(obs.ep, titles);
  }
  if (schemes.size === 0) return { pinned, excluded };

  const localByEp = new Map(localEpisodes.map(ep => [ep.episodeNumber, ep]));
  const offsets = Array.from(new Set([0, globalOffset, ...candidateOffsets]));

  for (const [key, scheme] of schemes) {
    const episodes = new Set([...scheme.firstSec.keys(), ...scheme.titles.keys()]);
    const scores = offsets.map(offset => {
      let hits = 0;
      let titleHits = 0;
      let violations = 0;
      for (const ep of episodes) {
        const local = localByEp.get(ep - offset);
        if (!local) continue;
        const normSub = normalizeEpisodeSubTitle(local.title);
        const titleHit = Boolean(normSub && scheme.titles.get(ep)?.some(title => title.includes(normSub)));
        let dateHit = false;
        const sec = scheme.firstSec.get(ep);
        if (!batchDrop && sec !== undefined && typeof local.airedAtSec === "number" && local.airedAtSec > 946_684_800) {
          const delta = sec - local.airedAtSec;
          if (delta >= -AIR_DATE_EARLY_TOLERANCE_SEC && delta <= AIR_DATE_LATE_EXACT_SEC) dateHit = true;
          else if (delta < -AIR_DATE_VIOLATION_EARLY_SEC) violations++;
        }
        if (titleHit) titleHits++;
        if (titleHit || dateHit) hits++;
      }
      return { offset, hits, titleHits, violations };
    });

    const global = scores.find(score => score.offset === globalOffset)!;
    const supported = scores
      .filter(score => score.violations === 0 && score.hits > 0)
      .sort((a, b) => b.hits - a.hits || b.titleHits - a.titleHits);
    const best = supported[0];
    // A lone coincidence (e.g. a double-episode premiere aligning under two offsets) must not outvote the rest.
    if (best && (supported.length === 1 || best.hits > supported[1].hits)) {
      if (best.offset === globalOffset || global.violations > 0 || (best.titleHits > 0 && global.hits === 0)) {
        pinned[key] = best.offset;
      } else {
        excluded.push(key);
      }
    } else if (supported.length > 0 || global.violations > 0) {
      excluded.push(key);
    }
  }
  return { pinned, excluded };
}

function detectGlobalEpisodeOffset(params: {
  targetEp: number;
  context: PrequelOffsetContext;
  providerTotalEpisodes?: number | null;
  candidateOffsets: number[];
  observations: EpisodeReleaseObservation[];
}): OffsetDetectionResult {
  const { targetEp, context, candidateOffsets, observations } = params;
  const firstReleaseSecByTorrentEp = new Map<number, number>();
  const normalizedTorrentTitlesByEp = new Map<number, string[]>();
  const tsukihimeDeltaEps = new Map<number, Set<number>>();

  for (const obs of observations) {
    const { ep, sec, indexed } = obs;
    if (sec !== null) {
      const prev = firstReleaseSecByTorrentEp.get(ep);
      if (prev === undefined || sec < prev) {
        firstReleaseSecByTorrentEp.set(ep, sec);
      }
    }

    const list = normalizedTorrentTitlesByEp.get(ep) ?? [];
    list.push(obs.normalizedTitle);
    normalizedTorrentTitlesByEp.set(ep, list);

    if (indexed !== undefined) {
      const delta = ep - indexed;
      if (delta >= 0) {
        const eps = tsukihimeDeltaEps.get(delta) ?? new Set<number>();
        eps.add(indexed);
        tsukihimeDeltaEps.set(delta, eps);
      }
    }
  }

  const localEpisodes = usableLocalEpisodes(context);
  const prequelStarts = (context.prequelStartDates || []).filter(
    sec => typeof sec === "number" && Number.isFinite(sec) && sec > 946_684_800,
  );
  const batchDrop = isBatchDropSchedule(localEpisodes);
  // When the torrent index numbers the merged prequels + this entry as one show, its episode_no agreeing
  // with a release title says the release is cumulative too, so it is no evidence for offset 0.
  const providerOffset = mergedProviderOffset(context, candidateOffsets, params.providerTotalEpisodes);

  interface CandidateScore {
    offset: number;
    exactAirDateMatches: number;
    delayedAirDateMatches: number;
    earlyViolations: number;
    titleMatches: number;
    prequelDateMatches: number;
  }

  const evaluate = (offset: number): CandidateScore => {
    let exactAirDateMatches = 0;
    let delayedAirDateMatches = 0;
    let earlyViolations = 0;
    let titleMatches = 0;
    let prequelDateMatches = 0;

    for (const local of localEpisodes) {
      const tEp = local.episodeNumber + offset;

      // 1. Episode title matching
      const normSub = normalizeEpisodeSubTitle(local.title);
      if (normSub) {
        const candidateTitles = normalizedTorrentTitlesByEp.get(tEp);
        if (candidateTitles?.some(t => t.includes(normSub))) {
          titleMatches++;
        }
      }

      // 2. Air-date alignment (skipped on same-day batch drops)
      if (!batchDrop && typeof local.airedAtSec === "number" && local.airedAtSec > 946_684_800) {
        const relSec = firstReleaseSecByTorrentEp.get(tEp);
        if (relSec !== undefined) {
          const delta = relSec - local.airedAtSec;
          if (delta >= -AIR_DATE_EARLY_TOLERANCE_SEC && delta <= AIR_DATE_LATE_EXACT_SEC) {
            exactAirDateMatches++;
          } else if (delta > AIR_DATE_LATE_EXACT_SEC && delta <= AIR_DATE_DELAY_MAX_SEC) {
            delayedAirDateMatches++;
          } else if (delta < -AIR_DATE_VIOLATION_EARLY_SEC) {
            earlyViolations++;
            if (
              offset === 0 &&
              delta < -14 * DAY_SEC &&
              prequelStarts.some(pSec => relSec >= pSec - 7 * DAY_SEC && relSec <= pSec + 14 * DAY_SEC)
            ) {
              prequelDateMatches++;
            }
          }
        }
      }
    }

    return {
      offset,
      exactAirDateMatches,
      delayedAirDateMatches,
      earlyViolations,
      titleMatches,
      prequelDateMatches,
    };
  };

  const zeroScore = evaluate(0);
  const candidateScores = candidateOffsets.map(evaluate);

  // Dual-numbering guard: if offset=0 has ZERO early violations AND has genuine positive proof
  // (e.g. Erai-raws releases "2nd Season Part 2 - 07" while DKB/VARYG release "S02E19" in the same feed),
  // we must NOT exclude offset=0 (strict: false), so BOTH relative and cumulative releases remain eligible!
  const hasValidZeroProof =
    zeroScore.earlyViolations === 0 &&
    zeroScore.prequelDateMatches === 0 &&
    (zeroScore.exactAirDateMatches > 0 ||
      zeroScore.titleMatches > 0 ||
      (providerOffset === null && (tsukihimeDeltaEps.get(0)?.size ?? 0) > 0));
  const evidenceFor = (winner: CandidateScore) => ({
    candidateOffset: winner.offset,
    exactAirDateMatches: winner.exactAirDateMatches,
    zeroExactAirDateMatches: zeroScore.exactAirDateMatches,
    earlyViolations: winner.earlyViolations,
    zeroEarlyViolations: zeroScore.earlyViolations,
    titleMatches: winner.titleMatches,
    zeroTitleMatches: zeroScore.titleMatches,
    prequelDateMatches: zeroScore.prequelDateMatches,
  });

  // Proof 1: Episode-title consensus (works even on same-day batch drops & heavy broadcast delays!)
  const titleWinners = candidateScores.filter(
    c => c.titleMatches >= 1 && c.titleMatches > zeroScore.titleMatches && c.earlyViolations === 0,
  );
  if (titleWinners.length > 0 && zeroScore.titleMatches === 0) {
    titleWinners.sort((a, b) => b.titleMatches - a.titleMatches);
    if (titleWinners.length === 1 || titleWinners[0].titleMatches > titleWinners[1].titleMatches) {
      const winner = titleWinners[0];
      return {
        offset: winner.offset,
        strict: !hasValidZeroProof,
        reason: hasValidZeroProof ? "episode_title_dual_verified" : "episode_title_verified",
        evidence: {
          candidateOffset: winner.offset,
          exactAirDateMatches: winner.exactAirDateMatches,
          zeroExactAirDateMatches: zeroScore.exactAirDateMatches,
          earlyViolations: winner.earlyViolations,
          zeroEarlyViolations: zeroScore.earlyViolations,
          titleMatches: winner.titleMatches,
          zeroTitleMatches: zeroScore.titleMatches,
          prequelDateMatches: zeroScore.prequelDateMatches,
        },
      };
    }
  }

  // Proof 2: Air-date alignment with asymmetric early-violation checking (delay-safe!)
  if (!batchDrop) {
    const datedLocalCount = localEpisodes.filter(
      ep => typeof ep.airedAtSec === "number" && ep.airedAtSec > 946_684_800,
    ).length;

    const airWinners = candidateScores.filter(c => {
      if (c.earlyViolations > 0) return false;
      if (c.exactAirDateMatches === 0) return false;
      // If multiple local episodes have dates and we only got 1 exact match, also require
      // an explicit early violation on offset=0 so a single coincidental match never shifts a show.
      if (c.exactAirDateMatches === 1 && datedLocalCount >= 2 && zeroScore.earlyViolations === 0) {
        return false;
      }
      // Must strictly outperform offset=0: either offset=0 has 0 exact matches, OR offset=0
      // has early-upload violations (e.g. a mid-season 1-week delay created spurious late matches for 0
      // while pre-delay episodes falsified 0).
      if (zeroScore.exactAirDateMatches === 0) return true;
      return c.exactAirDateMatches > zeroScore.exactAirDateMatches && zeroScore.earlyViolations > 0;
    });

    if (airWinners.length > 0) {
      airWinners.sort(
        (a, b) =>
          b.exactAirDateMatches - a.exactAirDateMatches ||
          b.delayedAirDateMatches - a.delayedAirDateMatches,
      );
      if (airWinners.length === 1 || airWinners[0].exactAirDateMatches > airWinners[1].exactAirDateMatches) {
        const winner = airWinners[0];
        return {
          offset: winner.offset,
          strict: !hasValidZeroProof,
          reason: hasValidZeroProof ? "air_date_dual_verified" : "air_date_verified",
          evidence: {
            candidateOffset: winner.offset,
            exactAirDateMatches: winner.exactAirDateMatches,
            zeroExactAirDateMatches: zeroScore.exactAirDateMatches,
            earlyViolations: winner.earlyViolations,
            zeroEarlyViolations: zeroScore.earlyViolations,
            titleMatches: winner.titleMatches,
            zeroTitleMatches: zeroScore.titleMatches,
            prequelDateMatches: zeroScore.prequelDateMatches,
          },
        };
      }
    }

    // Proof 2c: Dual-numbering split-cour air-date alignment (e.g. Erai-raws releases Part 2 Ep 7
    // on Ep 7's air date while DKB/VARYG/ToonsHub release S02E17/E18/E19 on Ep 5/6/7's air dates).
    // Both offset=0 and offset=+K have 0 early violations, and +K matches 2+ episodes on their exact air dates.
    if (zeroScore.earlyViolations === 0 && zeroScore.prequelDateMatches === 0) {
      const dualAirWinners = candidateScores.filter(
        c => c.earlyViolations === 0 && c.exactAirDateMatches >= 2,
      );
      if (dualAirWinners.length > 0) {
        dualAirWinners.sort(
          (a, b) =>
            b.exactAirDateMatches - a.exactAirDateMatches ||
            b.delayedAirDateMatches - a.delayedAirDateMatches,
        );
        if (dualAirWinners.length === 1 || dualAirWinners[0].exactAirDateMatches > dualAirWinners[1].exactAirDateMatches) {
          const winner = dualAirWinners[0];
          return {
            offset: winner.offset,
            strict: false,
            reason: "air_date_dual_verified",
            evidence: {
              candidateOffset: winner.offset,
              exactAirDateMatches: winner.exactAirDateMatches,
              zeroExactAirDateMatches: zeroScore.exactAirDateMatches,
              earlyViolations: winner.earlyViolations,
              zeroEarlyViolations: zeroScore.earlyViolations,
              titleMatches: winner.titleMatches,
              zeroTitleMatches: zeroScore.titleMatches,
              prequelDateMatches: zeroScore.prequelDateMatches,
            },
          };
        }
      }
    }

    // Proof 2b: Premiere-day falsification (e.g. Ep 1 of 2nd-3rd STAGE just aired before Torrent 02 drops,
    // while Torrent 01 was uploaded months earlier on 1st STAGE's start date). With a longer PREQUEL chain
    // (1st STAGE <- Stone Ocean <- ...), the prequel whose start date Torrent 01 landed on gives the offset.
    if (
      targetEp === 1 &&
      zeroScore.exactAirDateMatches === 0 &&
      zeroScore.prequelDateMatches >= 1 &&
      zeroScore.titleMatches === 0
    ) {
      let premiereOffset: number | undefined = candidateOffsets.length === 1 ? candidateOffsets[0] : undefined;
      const firstUpload = firstReleaseSecByTorrentEp.get(1);
      if (premiereOffset === undefined && firstUpload !== undefined) {
        const startedThen = (context.prequelChain ?? []).filter(entry =>
          candidateOffsets.includes(entry.offset) &&
          typeof entry.startSec === "number" && entry.startSec > 946_684_800 &&
          firstUpload >= entry.startSec - 7 * DAY_SEC && firstUpload <= entry.startSec + 14 * DAY_SEC);
        if (startedThen.length === 1) premiereOffset = startedThen[0].offset;
      }
      const premiere = candidateScores.find(c => c.offset === premiereOffset);
      if (premiere) {
        return {
          offset: premiere.offset,
          strict: true,
          reason: "prequel_premiere_falsified_zero",
          evidence: evidenceFor(premiere),
        };
      }
    }
  }

  // Proof 4: The torrent index lists the merged prequels + this entry as one show (shared MAL ID, and its
  // episode total covers both), and its episode_no agrees with the release titles, so releases count
  // cumulatively. Works without air dates or episode titles (e.g. same-day batch drops).
  if (
    providerOffset !== null &&
    (tsukihimeDeltaEps.get(0)?.size ?? 0) > 0 &&
    zeroScore.exactAirDateMatches === 0 &&
    zeroScore.titleMatches === 0
  ) {
    const merged = candidateScores.find(c => c.offset === providerOffset);
    if (merged && merged.earlyViolations === 0) {
      return {
        offset: merged.offset,
        strict: true,
        reason: "merged_provider_entry_verified",
        evidence: evidenceFor(merged),
      };
    }
  }

  // Proof 3: Prequel-verified Tsukihime episode_no mapping (unanimous, or split-cour dual-numbering with delta=0 + valid cour offset)
  if (tsukihimeDeltaEps.size === 1 && zeroScore.exactAirDateMatches === 0 && zeroScore.titleMatches === 0) {
    const [[delta, eps]] = [...tsukihimeDeltaEps.entries()];
    if (delta > 0 && candidateOffsets.includes(delta) && (eps.has(targetEp) || eps.size >= 2)) {
      const score = candidateScores.find(c => c.offset === delta)!;
      if (score.earlyViolations === 0) {
        return {
          offset: delta,
          strict: true,
          reason: "tsukihime_prequel_verified",
          evidence: {
            candidateOffset: delta,
            exactAirDateMatches: score.exactAirDateMatches,
            zeroExactAirDateMatches: zeroScore.exactAirDateMatches,
            earlyViolations: score.earlyViolations,
            zeroEarlyViolations: zeroScore.earlyViolations,
            titleMatches: score.titleMatches,
            zeroTitleMatches: zeroScore.titleMatches,
            prequelDateMatches: zeroScore.prequelDateMatches,
          },
        };
      }
    }
  } else if (tsukihimeDeltaEps.size === 2 && tsukihimeDeltaEps.has(0) && zeroScore.earlyViolations === 0) {
    const nonZeroEntry = [...tsukihimeDeltaEps.entries()].find(([delta]) => delta > 0);
    if (nonZeroEntry) {
      const [delta, eps] = nonZeroEntry;
      if (
        ReleaseFilter.VALID_COUR_OFFSETS.has(delta) &&
        candidateOffsets.includes(delta) &&
        (eps.has(targetEp) || eps.size >= 2)
      ) {
        const score = candidateScores.find(c => c.offset === delta)!;
        if (score.earlyViolations === 0) {
          return {
            offset: delta,
            strict: false,
            reason: "tsukihime_prequel_dual_verified",
            evidence: {
              candidateOffset: delta,
              exactAirDateMatches: score.exactAirDateMatches,
              zeroExactAirDateMatches: zeroScore.exactAirDateMatches,
              earlyViolations: score.earlyViolations,
              zeroEarlyViolations: zeroScore.earlyViolations,
              titleMatches: score.titleMatches,
              zeroTitleMatches: zeroScore.titleMatches,
              prequelDateMatches: zeroScore.prequelDateMatches,
            },
          };
        }
      }
    }
  }

  return { offset: 0, strict: false, reason: "default_zero" };
}
const emptyContext = (source?: PrequelOffsetContext["source"]): PrequelOffsetContext => ({
  candidateOffsets: [],
  prequelStartDates: [],
  localEpisodes: [],
  ...(source ? { source } : {}),
});

function positiveInt(value: unknown): number | null {
  const num = Number(value);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function errorSummary(error: unknown): string {
  const err = error as { cause?: { message?: unknown }; message?: unknown } | undefined;
  return String(err?.cause?.message ?? err?.message ?? error ?? "unknown error").slice(0, 200);
}

let databaseContextUnavailableLogged = false;

/**
 * Loads prequel chain offsets and original (`sub`) episode air dates/titles from the shared AniLight database.
 * Returns an empty context when DATABASE_URL lacks the AniLight anime tables (the standalone pipeline
 * database only holds pipeline_* tables), so callers fall back to AniList.
 */
export async function loadPrequelOffsetContextFromDatabase(params: {
  animeId?: number | null;
  anilistId?: number | null;
}): Promise<PrequelOffsetContext> {
  const empty = emptyContext();
  if (!params.animeId && !params.anilistId) return empty;

  try {
    let lookupError: unknown;
    const animeRows = await db.execute(
      params.animeId
        ? sql`SELECT id, anilist_id, mal_id, episode_count, start_date FROM anime WHERE id = ${params.animeId} LIMIT 1`
        : sql`SELECT id, anilist_id, mal_id, episode_count, start_date FROM anime WHERE anilist_id = ${params.anilistId} LIMIT 1`,
    ).catch((error: unknown) => {
      lookupError = error;
      return null;
    });
    if (!animeRows) {
      if (!databaseContextUnavailableLogged) {
        databaseContextUnavailableLogged = true;
        log.info(
          "EpisodeOffset",
          `AniLight anime tables are not readable from DATABASE_URL (${errorSummary(lookupError)}); prequel episode offsets will come from AniList.`,
        );
      }
      return empty;
    }
    const root = animeRows[0] as {
      id?: number;
      anilist_id?: number;
      mal_id?: number | null;
      episode_count?: number | null;
      start_date?: string | Date | null;
    } | undefined;
    if (!root?.id) return empty;

    const candidateOffsets: number[] = [];
    const prequelStartDates: number[] = [];
    const prequelChain: PrequelChainEntry[] = [];
    const visitedAnilistIds = new Set<number>();
    if (root.anilist_id) visitedAnilistIds.add(Number(root.anilist_id));
    const rootMal = positiveInt(root.mal_id);
    let mergedRun = rootMal !== null;
    let mergedPrequelOffset = 0;

    let currentAnimeId = Number(root.id);
    let cumulative = 0;

    // Walk up to 5 consecutive PREQUEL links (e.g. 1st STAGE -> 2nd-3rd STAGE, or Bleach Cour 1-3 -> Cour 4)
    for (let depth = 0; depth < MAX_PREQUEL_DEPTH; depth++) {
      const metaRows = await db.execute(sql`
        SELECT relations FROM anime_extra_meta WHERE anime_id = ${currentAnimeId} LIMIT 1
      `).catch(() => null);
      const relations = (metaRows?.[0] as { relations?: unknown } | undefined)?.relations;
      if (!Array.isArray(relations)) break;

      const prequelRel = relations.find(
        (r: any) => r && r.relationType === "PREQUEL" && Number.isSafeInteger(Number(r.animeId)) && Number(r.animeId) > 0,
      ) as { animeId: number } | undefined;
      if (!prequelRel) break;

      const prequelAnilistId = Number(prequelRel.animeId);
      if (visitedAnilistIds.has(prequelAnilistId)) break;
      visitedAnilistIds.add(prequelAnilistId);

      const prequelRows = await db.execute(sql`
        SELECT id, anilist_id, mal_id, episode_count, start_date
        FROM anime
        WHERE anilist_id = ${prequelAnilistId}
        LIMIT 1
      `).catch(() => null);
      const prequel = prequelRows?.[0] as {
        id?: number;
        mal_id?: number | null;
        episode_count?: number | null;
        start_date?: string | Date | null;
      } | undefined;
      if (!prequel?.id) break;

      let prequelEpCount = Number(prequel.episode_count || 0);
      if (!Number.isSafeInteger(prequelEpCount) || prequelEpCount <= 0) {
        const maxEpRows = await db.execute(sql`
          SELECT max(episode_number)::int AS max_ep FROM episode WHERE anime_id = ${prequel.id}
        `).catch(() => null);
        prequelEpCount = Number((maxEpRows?.[0] as { max_ep?: number } | undefined)?.max_ep || 0);
      }
      if (!Number.isSafeInteger(prequelEpCount) || prequelEpCount <= 0) break;

      cumulative += prequelEpCount;
      candidateOffsets.push(cumulative);

      let startSec: number | null = null;
      if (prequel.start_date) {
        const ms = new Date(prequel.start_date).getTime();
        if (Number.isFinite(ms) && ms > 946_684_800_000) {
          startSec = Math.floor(ms / 1000);
          prequelStartDates.push(startSec);
        }
      }
      prequelChain.push({ anilistId: prequelAnilistId, offset: cumulative, startSec });
      if (mergedRun && positiveInt(prequel.mal_id) === rootMal) mergedPrequelOffset = cumulative;
      else mergedRun = false;
      currentAnimeId = Number(prequel.id);
    }

    if (candidateOffsets.length === 0) return empty;

    // Load local episodes + original (`sub`) air dates from episode & anime_schedule
    const [epRows, schedRows] = await Promise.all([
      db.execute(sql`
        SELECT episode_number, title, aired_at
        FROM episode
        WHERE anime_id = ${root.id}
        ORDER BY episode_number ASC
      `).catch(() => null),
      db.execute(sql`
        SELECT episode_number, airing_at
        FROM anime_schedule
        WHERE anime_id = ${root.id} AND air_type = 'sub'
        ORDER BY episode_number ASC
      `).catch(() => null),
    ]);

    const byEp = new Map<number, LocalEpisodeScheduleInfo>();
    if (Array.isArray(epRows)) {
      for (const row of epRows as any[]) {
        const epNum = Number(row.episode_number);
        if (!Number.isSafeInteger(epNum) || epNum <= 0) continue;
        const ms = row.aired_at ? new Date(row.aired_at).getTime() : NaN;
        byEp.set(epNum, {
          episodeNumber: epNum,
          title: typeof row.title === "string" ? row.title : null,
          airedAtSec: Number.isFinite(ms) && ms > 946_684_800_000 ? Math.floor(ms / 1000) : null,
        });
      }
    }
    if (Array.isArray(schedRows)) {
      for (const row of schedRows as any[]) {
        const epNum = Number(row.episode_number);
        if (!Number.isSafeInteger(epNum) || epNum <= 0) continue;
        const ms = row.airing_at ? new Date(row.airing_at).getTime() : NaN;
        const sec = Number.isFinite(ms) && ms > 946_684_800_000 ? Math.floor(ms / 1000) : null;
        const existing = byEp.get(epNum);
        if (existing) {
          if (sec !== null) existing.airedAtSec = sec;
        } else {
          byEp.set(epNum, { episodeNumber: epNum, airedAtSec: sec });
        }
      }
    }

    return {
      candidateOffsets,
      prequelStartDates,
      localEpisodes: [...byEp.values()].sort((a, b) => a.episodeNumber - b.episodeNumber),
      prequelChain,
      localEpisodeCount: positiveInt(root.episode_count),
      mergedPrequelOffset: mergedPrequelOffset || null,
      source: "database",
    };
  } catch {
    return empty;
  }
}

const MAX_PREQUEL_DEPTH = 5;
const SERIES_FORMATS = new Set(["TV", "TV_SHORT", "ONA"]);
const NON_EPISODIC_FORMATS = new Set(["MOVIE", "SPECIAL", "MUSIC"]);

function fuzzyDateSec(date?: AniListFuzzyDate | null): number | null {
  const year = positiveInt(date?.year);
  if (year === null || year < 1960) return null;
  const month = positiveInt(date?.month) ?? 1;
  const day = positiveInt(date?.day) ?? 1;
  const ms = Date.UTC(year, month - 1, day);
  return Number.isFinite(ms) && ms > 946_684_800_000 ? Math.floor(ms / 1000) : null;
}

/** The closest preceding season: TV/ONA before OVA before anything else, then the latest start date. */
function pickAniListPrequel(media: AniListOffsetMedia, visited: Set<number>): AniListOffsetRelationNode | null {
  const rank = (format?: string | null) => (format && SERIES_FORMATS.has(format) ? 0 : format === "OVA" ? 1 : 2);
  const prequels = (media.relations?.edges ?? [])
    .map(edge => (edge?.relationType === "PREQUEL" ? edge.node : null))
    .filter((node): node is AniListOffsetRelationNode =>
      Boolean(node && positiveInt(node.id) && (!node.type || node.type === "ANIME") && !visited.has(node.id)));
  prequels.sort((a, b) =>
    rank(a.format) - rank(b.format) || (fuzzyDateSec(b.startDate) ?? 0) - (fuzzyDateSec(a.startDate) ?? 0));
  return prequels[0] ?? null;
}

function airedEpisodeCount(media: AniListOffsetMedia, nowSec: number): number {
  let aired = 0;
  for (const slot of media.airingSchedule ?? []) {
    const ep = positiveInt(slot?.episode);
    const at = positiveInt(slot?.airingAt);
    if (ep !== null && at !== null && at <= nowSec) aired = Math.max(aired, ep);
  }
  return aired;
}

function streamingEpisodeTitles(media: AniListOffsetMedia, maxEpisode: number): Map<number, string> {
  const titles = new Map<number, string>();
  for (const entry of media.streamingEpisodes ?? []) {
    const match = entry?.title?.match(/^\s*(?:episode|ep\.?)\s*(\d{1,4})\s*[-–—:]\s*(.+?)\s*$/i);
    if (!match) continue;
    const ep = Number(match[1]);
    if (!titles.has(ep)) titles.set(ep, match[2]);
  }
  // Streaming sites sometimes number a later season cumulatively; only trust titles numbered like this entry.
  if ([...titles.keys()].some(ep => ep < 1 || (maxEpisode > 0 && ep > maxEpisode))) return new Map();
  return titles;
}

/**
 * Builds the offset context from AniList: the PREQUEL chain (cumulative episode offsets, start dates,
 * shared MAL IDs), this entry's airing schedule, and streaming episode titles when AniList has them.
 * `fetchMedia` returns null for unknown anime and throws when AniList cannot be reached.
 */
export async function buildAniListPrequelOffsetContext(
  anilistId: number,
  fetchMedia: (anilistId: number) => Promise<AniListOffsetMedia | null>,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<PrequelOffsetContext> {
  const root = await fetchMedia(anilistId);
  if (!root) return emptyContext("none");

  const localEpisodeCount = positiveInt(root.episodes) ?? (root.format === "MOVIE" ? 1 : null);
  const byEp = new Map<number, LocalEpisodeScheduleInfo>();
  for (const slot of root.airingSchedule ?? []) {
    const ep = positiveInt(slot?.episode);
    const at = positiveInt(slot?.airingAt);
    if (ep === null || at === null || at <= 946_684_800) continue;
    byEp.set(ep, { episodeNumber: ep, airedAtSec: at, title: null });
  }
  const maxEpisode = localEpisodeCount ?? Math.max(0, ...byEp.keys());
  for (const [ep, title] of streamingEpisodeTitles(root, maxEpisode)) {
    const existing = byEp.get(ep);
    if (existing) existing.title = title;
    else byEp.set(ep, { episodeNumber: ep, airedAtSec: null, title });
  }
  const localEpisodes = [...byEp.values()].sort((a, b) => a.episodeNumber - b.episodeNumber);

  // Movies never inherit cumulative TV season episode offsets from their franchise prequels.
  if (root.format === "MOVIE") {
    return {
      candidateOffsets: [],
      prequelStartDates: [],
      localEpisodes,
      prequelChain: [],
      localEpisodeCount,
      mergedPrequelOffset: null,
      source: "anilist",
    };
  }

  const rootMal = positiveInt(root.idMal);
  let mergedRun = rootMal !== null;
  let mergedPrequelOffset = 0;
  const candidateOffsets: number[] = [];
  const prequelStartDates: number[] = [];
  const prequelChain: PrequelChainEntry[] = [];
  const visited = new Set<number>([root.id]);
  let current: AniListOffsetMedia | null = root;
  let cumulative = 0;

  for (let depth = 0; depth < MAX_PREQUEL_DEPTH && current; depth++) {
    const node = pickAniListPrequel(current, visited);
    if (!node) break;
    visited.add(node.id);
    // The relation node already carries the episode count; fetch the prequel itself to keep walking.
    const prequel = depth < MAX_PREQUEL_DEPTH - 1 ? await fetchMedia(node.id) : null;
    const details: AniListOffsetMedia = prequel ?? { ...node, airingSchedule: [] };

    if (details.format && NON_EPISODIC_FORMATS.has(details.format)) {
      // A movie between seasons does not shift episode numbers, but it does end a merged MAL entry.
      mergedRun = false;
    } else {
      const episodes = positiveInt(details.episodes) ?? airedEpisodeCount(details, nowSec);
      if (!episodes) break;
      cumulative += episodes;
      const firstAiring = positiveInt(details.airingSchedule.find(slot => slot?.episode === 1)?.airingAt);
      const startSec = firstAiring !== null && firstAiring > 946_684_800 ? firstAiring : fuzzyDateSec(details.startDate);
      candidateOffsets.push(cumulative);
      if (startSec !== null) prequelStartDates.push(startSec);
      prequelChain.push({ anilistId: node.id, offset: cumulative, startSec });
      if (mergedRun && positiveInt(details.idMal) === rootMal) mergedPrequelOffset = cumulative;
      else mergedRun = false;
    }
    current = prequel;
  }

  return {
    candidateOffsets,
    prequelStartDates,
    localEpisodes,
    prequelChain,
    localEpisodeCount,
    mergedPrequelOffset: mergedPrequelOffset || null,
    source: "anilist",
  };
}

const ANILIST_CONTEXT_TTL_MS = 60 * 60_000;
const ANILIST_CONTEXT_STALE_MAX_MS = 24 * 60 * 60_000;
const aniListContextCache = new Map<number, { context: PrequelOffsetContext; fetchedAt: number }>();
const aniListContextInflight = new Map<number, Promise<PrequelOffsetContext>>();

/** Clears cached AniList offset contexts (tests). */
export function resetPrequelOffsetContextCache(): void {
  aniListContextCache.clear();
  aniListContextInflight.clear();
}

export interface PrequelOffsetContextDeps {
  loadFromDatabase?: typeof loadPrequelOffsetContextFromDatabase;
  fetchAniListMedia?: (anilistId: number) => Promise<AniListOffsetMedia | null>;
  now?: () => number;
}

async function loadAniListContextCached(anilistId: number, deps: PrequelOffsetContextDeps): Promise<PrequelOffsetContext> {
  const now = deps.now?.() ?? Date.now();
  const cached = aniListContextCache.get(anilistId);
  if (cached && now - cached.fetchedAt < ANILIST_CONTEXT_TTL_MS) return cached.context;

  const inflight = aniListContextInflight.get(anilistId);
  if (inflight) return inflight;

  const fetchMedia = deps.fetchAniListMedia ?? ((id: number) => AnimeMetadataResolver.fetchAniListOffsetMedia(id));
  const work = buildAniListPrequelOffsetContext(anilistId, fetchMedia, Math.floor(now / 1000))
    .then(context => {
      aniListContextCache.set(anilistId, { context, fetchedAt: now });
      return context;
    })
    .catch((error: unknown) => {
      if (cached && now - cached.fetchedAt < ANILIST_CONTEXT_STALE_MAX_MS) {
        log.warn("EpisodeOffset", `AniList lookup for #${anilistId} failed (${errorSummary(error)}); reusing the prequel context from ${Math.round((now - cached.fetchedAt) / 60_000)} min ago.`);
        return { ...cached.context, source: "anilist_stale" as const };
      }
      log.warn("EpisodeOffset", `AniList lookup for #${anilistId} failed (${errorSummary(error)}); episode offsets cannot be verified for this run.`);
      return emptyContext("none");
    })
    .finally(() => aniListContextInflight.delete(anilistId));
  aniListContextInflight.set(anilistId, work);
  return work;
}

/**
 * Loads the prequel offset context: from the shared AniLight database when it has the anime tables,
 * otherwise from AniList (cached for an hour, reusing a context up to a day old if AniList is down).
 */
export async function loadPrequelOffsetContext(
  params: { animeId?: number | null; anilistId?: number | null },
  deps: PrequelOffsetContextDeps = {},
): Promise<PrequelOffsetContext> {
  const loadFromDatabase = deps.loadFromDatabase ?? loadPrequelOffsetContextFromDatabase;
  const fromDatabase = await loadFromDatabase(params).catch(() => emptyContext());
  if (fromDatabase.candidateOffsets.length > 0) return fromDatabase;

  const anilistId = positiveInt(params.anilistId);
  if (anilistId === null) return fromDatabase;
  return loadAniListContextCached(anilistId, deps);
}
