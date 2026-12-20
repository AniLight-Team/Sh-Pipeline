import assert from "node:assert/strict";
import test from "node:test";
import { canonicalDiscoveryTitles } from "./discovery-titles.js";
import {
  buildAniListPrequelOffsetContext,
  detectVerifiedEpisodeOffset,
  loadPrequelOffsetContext,
  resetPrequelOffsetContextCache,
  type PrequelOffsetContext,
} from "./episode-offset.js";
import type { AniListOffsetMedia } from "./metadata-resolver.js";
import { ReleaseFilter } from "./release-filter.js";
import { TsukihimeClient } from "./tsukihime.client.js";
import type { AnimeToshoItem, ReleaseCandidateBundle } from "./types.js";

// Regression for AniList #210482 (STEEL BALL RUN 2nd - 3rd STAGE). AniList splits off the one-episode
// 1st STAGE (#190327), while MAL #61469, AniDB #19287 and Tsukihime #9388 list both as one 12-episode show,
// so every release group numbers 2nd-3rd STAGE Ep N as cumulative episode N + 1 (S06E12 / "- 12" for Ep 11).

const HOUR = 3600;
const DAY = 86_400;
const WEEK = 7 * DAY;
const sec = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const STAGE1_AIR = 1_773_903_600; // 2026-03-19T07:00Z
const EP1_AIR = sec("2026-09-25T08:00:00Z");
const airOf = (ep: number) => EP1_AIR + (ep - 1) * WEEK;

const ANILIST: Record<number, AniListOffsetMedia> = {
  210482: {
    id: 210482,
    idMal: 61469,
    type: "ANIME",
    format: "ONA",
    status: "FINISHED",
    episodes: 11,
    startDate: { year: 2026, month: 9, day: 25 },
    streamingEpisodes: [],
    relations: {
      edges: [
        {
          relationType: "PREQUEL",
          node: { id: 190327, idMal: 61469, type: "ANIME", format: "ONA", status: "FINISHED", episodes: 1, startDate: { year: 2026, month: 3, day: 19 } },
        },
        { relationType: "ADAPTATION", node: { id: 31706, idMal: 1706, type: "MANGA", format: "MANGA", episodes: null } },
        { relationType: "SEQUEL", node: { id: 220622, type: "ANIME", format: "ONA", status: "NOT_YET_RELEASED", episodes: 12 } },
      ],
    },
    airingSchedule: Array.from({ length: 11 }, (_, idx) => ({ episode: 11 - idx, airingAt: airOf(11 - idx) })),
  },
  190327: {
    id: 190327,
    idMal: 61469,
    type: "ANIME",
    format: "ONA",
    status: "FINISHED",
    episodes: 1,
    startDate: { year: 2026, month: 3, day: 19 },
    streamingEpisodes: [],
    relations: {
      edges: [
        {
          relationType: "PREQUEL",
          node: { id: 146722, idMal: 51367, type: "ANIME", format: "ONA", status: "FINISHED", episodes: 26, startDate: { year: 2022, month: 9, day: 1 } },
        },
        { relationType: "SEQUEL", node: { id: 210482, idMal: 61469, type: "ANIME", format: "ONA", episodes: 11 } },
      ],
    },
    airingSchedule: [{ episode: 1, airingAt: STAGE1_AIR }],
  },
  146722: {
    id: 146722,
    idMal: 51367,
    type: "ANIME",
    format: "ONA",
    status: "FINISHED",
    episodes: 26,
    startDate: { year: 2022, month: 9, day: 1 },
    streamingEpisodes: [],
    relations: { edges: [{ relationType: "SEQUEL", node: { id: 190327, type: "ANIME", format: "ONA", episodes: 1 } }] },
    airingSchedule: [],
  },
};
const fetchAniList = async (id: number) => ANILIST[id] ?? null;

// Real Tsukihime #9388 rows: [name, upload time, Tsukihime episode_no, audio languages].
const SBR_FEED: [string, string, number | null, string[]][] = [
  ["[ToonsHub] JoJos Bizarre Adventure S06E01 1080p NF WEB-DL DUAL AAC2.0 H.264 (Steel Ball Run: JoJo no Kimyou na Bouken, Dual-Audio, Multi-Subs)", "2026-03-19T07:05:13Z", 1, ["ja", "en"]],
  ["[Erai-raws] JoJo no Kimyou na Bouken: Steel Ball Run - 01 [1080p NF WEB-DL AVC AAC][MultiSub][182262FE]", "2026-03-20T09:54:34Z", 1, ["ja"]],
  ["[ToonsHub] JoJos Bizarre Adventure S06E02 1080p NF WEB-DL DUAL AAC2.0 H.264 (Dual-Audio, Multi-Subs)", "2026-09-25T08:03:09Z", 2, ["ja", "en"]],
  ["[Erai-raws] JoJo no Kimyou na Bouken: Steel Ball Run - 02 [1080p NF WEB-DL AVC AAC][MultiSub][78128421]", "2026-09-25T10:14:56Z", null, ["ja"]],
  ["[ToonsHub] JoJos Bizarre Adventure S06E03 1080p NF WEB-DL DUAL AAC2.0 H.264 (Dual-Audio, Multi-Subs)", "2026-10-02T08:01:24Z", 3, ["ja", "en"]],
  ["[Erai-raws] JoJo no Kimyou na Bouken: Steel Ball Run - 03 [1080p NF WEB-DL AVC AAC][MultiSub][A4673D2C]", "2026-10-02T15:37:05Z", 3, ["ja"]],
  ["[ToonsHub] JoJos Bizarre Adventure S06E04 1080p NF WEB-DL DUAL AAC2.0 H.264 (Dual-Audio, Multi-Subs)", "2026-10-09T08:01:16Z", 4, ["ja", "en"]],
  ["[Erai-raws] JoJo no Kimyou na Bouken: Steel Ball Run - 04 [1080p NF WEB-DL AVC AAC][MultiSub][CE60799F]", "2026-10-09T08:11:34Z", 4, ["ja"]],
  ["[ToonsHub] JoJos Bizarre Adventure S06E05 1080p NF WEB-DL DUAL AAC2.0 H.264 (Dual-Audio, Multi-Subs)", "2026-10-16T08:01:17Z", 5, ["ja", "en"]],
  ["[Erai-raws] JoJo no Kimyou na Bouken: Steel Ball Run - 05 [1080p NF WEB-DL AVC AAC][MultiSub][9867D87D]", "2026-10-16T08:14:05Z", 5, ["ja"]],
  ["[ToonsHub] JoJos Bizarre Adventure S06E06 1080p NF WEB-DL DUAL AAC2.0 H.264 (Dual-Audio, Multi-Subs)", "2026-10-23T08:01:10Z", 6, ["ja", "en"]],
  ["[Erai-raws] JoJo no Kimyou na Bouken: Steel Ball Run - 06 [1080p NF WEB-DL AVC AAC][MultiSub][95DE4991]", "2026-10-23T08:08:42Z", 6, ["ja"]],
  ["[ToonsHub] JoJos Bizarre Adventure S06E07 1080p NF WEB-DL DUAL AAC2.0 H.264 (Dual-Audio, Multi-Subs)", "2026-10-30T08:01:05Z", 7, ["ja", "en"]],
  ["[VARYG] JoJos Bizarre Adventure S06E07 Tusk Part 1 1080p NF WEB-DL DUAL AAC2.0 H.264 (JoJo no Kimyou na Bouken: Steel Ball Run - 2nd & 3rd STAGE, Multi-Subs)", "2026-10-30T08:01:33Z", 7, ["ja", "en"]],
  ["[Erai-raws] JoJo no Kimyou na Bouken: Steel Ball Run - 07 [1080p NF WEB-DL AVC AAC][MultiSub][172750D8]", "2026-10-30T10:45:15Z", 7, ["ja"]],
  ["[ToonsHub] JoJos Bizarre Adventure S06E08 1080p NF WEB-DL DUAL AAC2.0 H.264 (Dual-Audio, Multi-Subs)", "2026-11-06T08:01:07Z", 8, ["ja", "en"]],
  ["[VARYG] JoJos Bizarre Adventure S06E08 Tusk Part 2 1080p NF WEB-DL DUAL AAC2.0 H.264 (JoJo no Kimyou na Bouken: Steel Ball Run - 2nd & 3rd STAGE, Multi-Subs)", "2026-11-06T08:01:41Z", 8, ["ja", "en"]],
  ["[Erai-raws] JoJo no Kimyou na Bouken: Steel Ball Run - 08 [1080p NF WEB-DL AVC AAC][MultiSub][30B34E79]", "2026-11-06T10:09:08Z", 8, ["ja"]],
  ["[ToonsHub] JoJos Bizarre Adventure S06E09 1080p NF WEB-DL DUAL AAC2.0 H.264 (Dual-Audio, Multi-Subs)", "2026-11-13T08:01:17Z", 9, ["ja", "en"]],
  ["[VARYG] JoJos Bizarre Adventure S06E09 Frightening Monsters Part 1 1080p NF WEB-DL DUAL AAC2.0 H.264 (JoJo no Kimyou na Bouken: Steel Ball Run - 2nd & 3rd STAGE, Multi-Subs)", "2026-11-13T08:01:37Z", 9, ["ja", "en"]],
  ["[Erai-raws] JoJo no Kimyou na Bouken: Steel Ball Run - 09 [1080p NF WEB-DL AVC AAC][MultiSub][6803E7AC]", "2026-11-13T16:30:38Z", 9, ["ja"]],
  ["[ToonsHub] JoJos Bizarre Adventure S06E10 1080p NF WEB-DL DUAL AAC2.0 H.264 (Dual-Audio, Multi-Subs)", "2026-11-20T08:01:11Z", 10, ["ja", "en"]],
  ["[VARYG] JoJos Bizarre Adventure S06E10 Frightening Monsters Part 2 1080p NF WEB-DL DUAL AAC2.0 H.264 (JoJo no Kimyou na Bouken: Steel Ball Run - 2nd & 3rd STAGE, Multi-Subs)", "2026-11-20T08:01:36Z", 10, ["ja", "en"]],
  ["[Erai-raws] JoJo no Kimyou na Bouken: Steel Ball Run - 10 [1080p NF WEB-DL AVC AAC][MultiSub][C269BEB0]", "2026-11-20T12:01:57Z", 10, ["ja"]],
  ["[ToonsHub] JoJos Bizarre Adventure S06E11 1080p NF WEB-DL DUAL AAC2.0 H.264 (Dual-Audio, Multi-Subs)", "2026-11-27T08:01:16Z", 11, ["ja", "en"]],
  ["[VARYG] JoJos Bizarre Adventure S06E11 Frightening Monsters Part 3 1080p NF WEB-DL DUAL AAC2.0 H.264 (JoJo no Kimyou na Bouken: Steel Ball Run - 2nd & 3rd STAGE, Multi-Subs)", "2026-11-27T08:03:37Z", 11, ["ja", "en"]],
  ["[Erai-raws] JoJo no Kimyou na Bouken: Steel Ball Run - 11 [1080p NF WEB-DL AVC AAC][MultiSub][5852AF15]", "2026-11-27T11:01:36Z", 11, ["ja"]],
  ["[ToonsHub] JoJos Bizarre Adventure S06E12 1080p NF WEB-DL DUAL AAC2.0 H.264 (Dual-Audio, Multi-Subs)", "2026-12-04T08:01:17Z", 12, ["ja", "en"]],
  ["[VARYG] JoJos Bizarre Adventure S06E12 Third Stage Finish Line Canon City 1080p NF WEB-DL DUAL AAC2.0 H.264 (JoJo no Kimyou na Bouken: Steel Ball Run - 2nd & 3rd STAGE, Multi-Subs)", "2026-12-04T08:01:36Z", 12, ["ja", "en"]],
  ["[Erai-raws] JoJo no Kimyou na Bouken: Steel Ball Run - 12 [1080p NF WEB-DL AVC AAC][MultiSub][26992A95]", "2026-12-04T12:58:21Z", 12, ["ja"]],
];

function feedItem(id: number, name: string, uploadedSec: number, episodeNo: number | null, audiolangs: string[]): AnimeToshoItem {
  return TsukihimeClient.toAnimeToshoItem({
    id,
    name,
    btih: (0x5b000000 + id).toString(16).padStart(40, "0"),
    source_date: uploadedSec,
    episode_no: episodeNo,
    audiolangs,
    sublangs: ["en"],
    totalsize: 900_000_000,
    filecount: 1,
  });
}

const REAL_FEED: AnimeToshoItem[] = SBR_FEED.map(([name, iso, episodeNo, audio], idx) => feedItem(idx + 1, name, sec(iso), episodeNo, audio));

// AniList entry titles plus the Tsukihime #9388 titles discovery merges in.
const KNOWN_TITLES = [
  ...canonicalDiscoveryTitles({
    titleRomaji: "JoJo no Kimyou na Bouken: Steel Ball Run - 2nd & 3rd STAGE",
    titleEnglish: "STEEL BALL RUN JoJo's Bizarre Adventure 2nd - 3rd STAGE",
    synonyms: ["JoJo's Bizarre Adventure: Part 7–Steel Ball Run", "SBR"],
  }),
  ...canonicalDiscoveryTitles({
    titleRomaji: "JoJo no Kimyou na Bouken: Steel Ball Run",
    titleEnglish: "Steel Ball Run: JoJo's Bizarre Adventure",
  }),
];

async function discover(episode: number, atIso: string, extra: AnimeToshoItem[] = [], contextPatch: Partial<PrequelOffsetContext> = {}) {
  const at = sec(atIso);
  const context = { ...(await buildAniListPrequelOffsetContext(210482, fetchAniList, at)), ...contextPatch };
  const torrents = [...REAL_FEED, ...extra].filter(item => Number(item.date) <= at);
  const detected = detectVerifiedEpisodeOffset({
    torrents,
    knownTitles: KNOWN_TITLES,
    targetEp: episode,
    totalExpectedEps: 11,
    context,
    providerTotalEpisodes: 12,
  });
  const bundles = ReleaseFilter.selectTopCandidateBundles(torrents, episode, "all", {
    knownTitles: KNOWN_TITLES,
    totalExpectedEps: 11,
    episodeOffset: detected.offset,
    strictEpisodeOffset: detected.strict,
    schemeOffsets: detected.schemeOffsets,
    excludedSchemes: detected.excludedSchemes,
    maxBundles: 10,
  });
  return { detected, bundles };
}

const selectedEntries = (bundles: ReleaseCandidateBundle[]) =>
  bundles.flatMap(bundle => Object.values(bundle.qualities)).filter(entry => entry !== undefined);

test("AniList offset context for Steel Ball Run 2nd-3rd STAGE walks the PREQUEL chain and spots the merged MAL entry", async () => {
  const context = await buildAniListPrequelOffsetContext(210482, fetchAniList, sec("2026-12-05T00:00:00Z"));
  assert.deepEqual(context.candidateOffsets, [1, 27]);
  assert.equal(context.mergedPrequelOffset, 1, "1st STAGE shares MAL #61469, so its 1 episode is merged into the numbering");
  assert.equal(context.localEpisodeCount, 11);
  assert.equal(context.source, "anilist");
  assert.deepEqual(context.prequelChain?.[0], { anilistId: 190327, offset: 1, startSec: STAGE1_AIR });
  assert.equal(context.localEpisodes.length, 11);
  assert.equal(context.localEpisodes[10].episodeNumber, 11);
  assert.equal(context.localEpisodes[10].airedAtSec, sec("2026-12-04T08:00:00Z"));
});

test("AniList offset context skips TV prequel walking for MOVIE entries and defaults episode count to 1", async () => {
  let fetchCalls = 0;
  const movieMedia: AniListOffsetMedia = {
    id: 182206,
    idMal: 59971,
    type: "ANIME",
    format: "MOVIE",
    status: "FINISHED",
    episodes: null,
    startDate: { year: 2026, month: 2, day: 27 },
    streamingEpisodes: [],
    relations: {
      edges: [
        {
          relationType: "PREQUEL",
          node: { id: 156822, idMal: 53580, type: "ANIME", format: "TV", status: "FINISHED", episodes: 24, startDate: { year: 2024, month: 4, day: 5 } },
        },
      ],
    },
    airingSchedule: [],
  };
  const context = await buildAniListPrequelOffsetContext(182206, async (id) => {
    fetchCalls++;
    return id === 182206 ? movieMedia : null;
  });
  assert.equal(fetchCalls, 1, "should not query TV prequel entries for a MOVIE");
  assert.deepEqual(context.candidateOffsets, []);
  assert.deepEqual(context.prequelChain, []);
  assert.equal(context.localEpisodeCount, 1);
  assert.equal(context.source, "anilist");
});

test("loadPrequelOffsetContext uses AniList when the pipeline DB has no AniLight tables, caches it, and survives AniList outages", async () => {
  resetPrequelOffsetContextCache();
  const emptyDb = async () => ({ candidateOffsets: [], prequelStartDates: [], localEpisodes: [] });
  let calls = 0;
  const countingFetch = async (id: number) => {
    calls++;
    return fetchAniList(id);
  };
  const failingFetch = async (): Promise<AniListOffsetMedia | null> => {
    throw new Error("AniList returned HTTP 429");
  };
  let now = Date.parse("2026-12-04T08:00:00Z");

  const first = await loadPrequelOffsetContext({ anilistId: 210482 }, { loadFromDatabase: emptyDb, fetchAniListMedia: countingFetch, now: () => now });
  assert.deepEqual(first.candidateOffsets, [1, 27]);
  assert.equal(first.source, "anilist");
  const callsAfterFirst = calls;

  const cached = await loadPrequelOffsetContext({ anilistId: 210482 }, { loadFromDatabase: emptyDb, fetchAniListMedia: countingFetch, now: () => now });
  assert.equal(cached, first);
  assert.equal(calls, callsAfterFirst, "a fresh context is served from cache");

  now += 2 * 60 * 60_000;
  const stale = await loadPrequelOffsetContext({ anilistId: 210482 }, { loadFromDatabase: emptyDb, fetchAniListMedia: failingFetch, now: () => now });
  assert.equal(stale.source, "anilist_stale");
  assert.deepEqual(stale.candidateOffsets, [1, 27]);

  now += 30 * 60 * 60_000;
  const expired = await loadPrequelOffsetContext({ anilistId: 210482 }, { loadFromDatabase: emptyDb, fetchAniListMedia: failingFetch, now: () => now });
  assert.equal(expired.source, "none");
  assert.deepEqual(expired.candidateOffsets, []);

  const fromDb: PrequelOffsetContext = { candidateOffsets: [3], prequelStartDates: [], localEpisodes: [], source: "database" };
  const dbFirst = await loadPrequelOffsetContext({ anilistId: 210482 }, { loadFromDatabase: async () => fromDb, fetchAniListMedia: failingFetch, now: () => now });
  assert.equal(dbFirst, fromDb, "a usable shared-database context still wins");
  resetPrequelOffsetContextCache();
});

test("real Steel Ball Run feed: Ep 11 waits for S06E12 and never takes S06E11", async () => {
  const atAiring = await discover(11, "2026-12-04T08:00:30Z");
  assert.equal(atAiring.detected.offset, 1);
  assert.equal(atAiring.detected.strict, true);
  assert.equal(atAiring.detected.schemeOffsets?.["sxe:6"], 1);
  assert.deepEqual(atAiring.bundles, [], "S06E11 is Ep 10; the job must wait for S06E12");

  const nextDay = await discover(11, "2026-12-05T10:12:00Z");
  const entries = selectedEntries(nextDay.bundles);
  assert.ok(entries.length > 0);
  for (const entry of entries) {
    assert.equal(entry.effectiveEp, 12, entry.item.title);
    assert.match(entry.item.title, /S06E12|Steel Ball Run - 12 /);
  }
});

test("real Steel Ball Run feed: Ep 10 and Ep 1 resolve to cumulative S06E11 and S06E02", async () => {
  assert.deepEqual((await discover(10, "2026-11-27T08:00:30Z")).bundles, [], "Ep 10 waits instead of grabbing S06E10");
  for (const entry of selectedEntries((await discover(10, "2026-12-05T10:12:00Z")).bundles)) {
    assert.equal(entry.effectiveEp, 11, entry.item.title);
  }

  // Premiere: only the 1st STAGE "01" releases exist. The longer PREQUEL chain ([1, 27]) used to disable this proof.
  const premiere = await discover(1, "2026-09-25T08:00:30Z");
  assert.equal(premiere.detected.offset, 1);
  assert.equal(premiere.detected.strict, true);
  assert.equal(premiere.detected.reason, "prequel_premiere_falsified_zero");
  assert.deepEqual(premiere.bundles, [], "Ep 1 must not take the 1st STAGE episode");

  const afterUpload = selectedEntries((await discover(1, "2026-09-25T09:00:00Z")).bundles);
  assert.ok(afterUpload.length > 0);
  for (const entry of afterUpload) assert.equal(entry.effectiveEp, 2, entry.item.title);
});

test("same-day batch drop: merged MAL entry + Tsukihime episode total prove +1 without air dates or titles", () => {
  const batch: PrequelOffsetContext = {
    candidateOffsets: [1, 27],
    prequelStartDates: [STAGE1_AIR],
    localEpisodes: Array.from({ length: 11 }, (_, idx) => ({ episodeNumber: idx + 1, airedAtSec: EP1_AIR, title: null })),
    localEpisodeCount: 11,
    mergedPrequelOffset: 1,
  };
  const torrents = REAL_FEED.filter(item => /^\[ToonsHub\]/.test(item.title) && item.tsukihime_episode_no! >= 2)
    .map(item => ({ ...item, date: EP1_AIR + HOUR }));

  const merged = detectVerifiedEpisodeOffset({ torrents, knownTitles: KNOWN_TITLES, targetEp: 5, context: batch, providerTotalEpisodes: 12 });
  assert.equal(merged.offset, 1);
  assert.equal(merged.strict, true);
  assert.equal(merged.reason, "merged_provider_entry_verified");

  // Without both structural facts nothing is assumed.
  assert.equal(detectVerifiedEpisodeOffset({ torrents, knownTitles: KNOWN_TITLES, targetEp: 5, context: batch, providerTotalEpisodes: 11 }).offset, 0);
  assert.equal(
    detectVerifiedEpisodeOffset({ torrents, knownTitles: KNOWN_TITLES, targetEp: 5, context: { ...batch, mergedPrequelOffset: null }, providerTotalEpisodes: 12 }).offset,
    0,
  );
});

const perEntryRelease = (id: number, ep: number, uploadedSec: number, episodeTitle = "") =>
  feedItem(9000 + id, `[NewGroup] JoJos Bizarre Adventure S07E${String(ep).padStart(2, "0")} ${episodeTitle}1080p NF WEB-DL DUAL AAC2.0 H.264 (Dual-Audio, Multi-Subs)`, uploadedSec, null, ["ja", "en"]);

test("mixed numbering: S07 per-entry releases proven by episode titles are used at their own number", async () => {
  const titles: Partial<PrequelOffsetContext> = {};
  const base = await buildAniListPrequelOffsetContext(210482, fetchAniList, sec("2026-12-05T10:00:00Z"));
  const localTitles: Record<number, string> = { 9: "Frightening Monsters, Part 2", 10: "Frightening Monsters, Part 3", 11: "Third Stage: Finish Line, Canon City" };
  titles.localEpisodes = base.localEpisodes.map(ep => ({ ...ep, title: localTitles[ep.episodeNumber] ?? null }));
  const s07 = [
    perEntryRelease(9, 9, airOf(9) + HOUR, "Frightening Monsters Part 2 "),
    perEntryRelease(10, 10, airOf(10) + HOUR, "Frightening Monsters Part 3 "),
    perEntryRelease(11, 11, airOf(11) + HOUR, "Third Stage Finish Line Canon City "),
  ];

  const ep10 = await discover(10, "2026-12-05T10:12:00Z", s07, titles);
  assert.equal(ep10.detected.offset, 1);
  assert.equal(ep10.detected.schemeOffsets?.["sxe:6"], 1);
  assert.equal(ep10.detected.schemeOffsets?.["sxe:7"], 0);
  const entries = selectedEntries(ep10.bundles);
  assert.ok(entries.some(entry => /S07E10/.test(entry.item.title)), "S07E10 is Ep 10 and should be eligible");
  for (const entry of entries) {
    if (/S07E/.test(entry.item.title)) {
      assert.match(entry.item.title, /S07E10/);
      assert.equal(entry.effectiveEp, 10);
    } else {
      assert.match(entry.item.title, /S06E11|Steel Ball Run - 11 /);
      assert.equal(entry.effectiveEp, 11);
    }
  }
});

test("mixed numbering: S07 releases backed only by timing are skipped, never read as cumulative", async () => {
  const lone = [perEntryRelease(11, 11, airOf(11) + HOUR)];
  const ep10 = await discover(10, "2026-12-05T10:12:00Z", lone);
  assert.ok(ep10.detected.excludedSchemes?.includes("sxe:7"));
  assert.ok(selectedEntries(ep10.bundles).length > 0);
  assert.ok(selectedEntries(ep10.bundles).every(entry => !/S07E/.test(entry.item.title)), "S07E11 must not be taken as cumulative Ep 11 (= Ep 10)");

  const timed = [9, 10, 11].map(ep => perEntryRelease(ep, ep, airOf(ep) + HOUR));
  const ep11 = await discover(11, "2026-12-05T10:12:00Z", timed);
  assert.ok(ep11.detected.excludedSchemes?.includes("sxe:7"));
  for (const entry of selectedEntries(ep11.bundles)) assert.equal(entry.effectiveEp, 12, entry.item.title);
});

test("a cumulative group uploading a week late is skipped rather than mistaken for per-entry numbering", async () => {
  // "- 09".."- 11" are Ep 8..10, uploaded ~6.5 days late: each lands just before the next episode airs.
  const slow = [9, 10, 11].map(ep =>
    feedItem(8000 + ep, `[SlowSubs] JoJo no Kimyou na Bouken: Steel Ball Run - ${String(ep).padStart(2, "0")} [1080p][ABCDEF${ep}]`, airOf(ep - 1) + 6 * DAY + 12 * HOUR, null, ["ja"]));
  const ep10 = await discover(10, "2026-12-05T10:12:00Z", slow);
  assert.ok(ep10.detected.excludedSchemes?.includes("grp:slowsubs:s-"));
  const entries = selectedEntries(ep10.bundles);
  assert.ok(entries.length > 0);
  assert.ok(entries.every(entry => !/SlowSubs/.test(entry.item.title)));
  for (const entry of entries) assert.equal(entry.effectiveEp, 11, entry.item.title);
});

test("a double-episode premiere does not get a per-entry group skipped next to a 1-episode prequel", () => {
  // Ordinary sequel numbered 1..N, Ep 1+2 premiering together: "02" lines up under +0 and +1 alike.
  const premiere = sec("2027-01-08T15:00:00Z");
  const airedAt = (ep: number) => (ep <= 2 ? premiere : premiere + (ep - 2) * WEEK);
  const context: PrequelOffsetContext = {
    candidateOffsets: [1],
    prequelStartDates: [premiere - 26 * WEEK],
    localEpisodes: Array.from({ length: 6 }, (_, idx) => ({ episodeNumber: idx + 1, airedAtSec: airedAt(idx + 1), title: null })),
  };
  const torrents = Array.from({ length: 6 }, (_, idx) =>
    feedItem(7000 + idx, `[Erai-raws] JoJo no Kimyou na Bouken: Steel Ball Run - ${String(idx + 1).padStart(2, "0")} [1080p][0000000${idx}]`, airedAt(idx + 1) + 2 * HOUR, idx + 1, ["ja"]));
  const detected = detectVerifiedEpisodeOffset({ torrents, knownTitles: KNOWN_TITLES, targetEp: 6, context });
  assert.equal(detected.offset, 0);
  assert.equal(detected.schemeOffsets?.["grp:erai-raws:s-"], 0);
  assert.equal(detected.excludedSchemes, undefined);
});

test("numberingSchemeKey shares SxxEyy labels across groups and keeps bare numbers per group", () => {
  const key = (title: string) => ReleaseFilter.numberingSchemeKey(title, ReleaseFilter.parseTitle(title, KNOWN_TITLES));
  assert.equal(key("[ToonsHub] JoJos Bizarre Adventure S06E12 1080p NF WEB-DL DUAL AAC2.0 H.264"), "sxe:6");
  assert.equal(key("[DKB] Steel Ball Run: JoJo no Kimyou na Bouken - S06E12 [1080p][HEVC x265 10bit]"), "sxe:6");
  assert.equal(key("[Erai-raws] JoJo no Kimyou na Bouken: Steel Ball Run - 12 [1080p NF WEB-DL AVC AAC]"), "grp:erai-raws:s-");
  assert.equal(key("[Erai-raws] JoJo no Kimyou na Bouken: Steel Ball Run - 01 ~ 12 [1080p]"), null);
});
