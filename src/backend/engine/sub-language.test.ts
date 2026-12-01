import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ReleaseFilter } from "./release-filter.js";
import { SubtitleManager, inspectMkvStreamsSync } from "./subtitles.manager.js";
import { TsukihimeClient, type TsukihimeTorrentEntry } from "./tsukihime.client.js";
import { classifyPastWeekSubEpisodes, type SubAuditJobRow } from "./sub-audit.js";
import type { AnimeToshoItem, R2SubtitleRecord } from "./types.js";

function hasFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const ENGLISH_VTT = `WEBVTT

00:00:01.000 --> 00:00:03.500
What are you doing here? I thought you were going back to the academy!

00:00:04.000 --> 00:00:07.000
Wait, don't tell me you really forgot about what happened yesterday.

00:00:07.500 --> 00:00:10.500
That's impossible. We have to stop them before they reach the castle!

00:00:11.000 --> 00:00:14.000
I know it's dangerous, but if we don't fight right now, nothing will change.
`;

const FRENCH_VTT = `WEBVTT

00:00:01.000 --> 00:00:03.500
Qu'est-ce que vous faites ici ? Je pensais que vous étiez rentrés à l'académie !

00:00:04.000 --> 00:00:07.000
Attendez, ne me dites pas que vous avez vraiment oublié ce qui s'est passé hier.

00:00:07.500 --> 00:00:10.500
C'est impossible. Nous devons les arrêter avant qu'ils n'atteignent le château !

00:00:11.000 --> 00:00:14.000
Je sais que c'est très dangereux, mais si nous ne faisons rien maintenant, tout est perdu.
`;

const SPANISH_VTT = `WEBVTT

00:00:01.000 --> 00:00:03.500
¿Qué estás haciendo aquí? Pensé que estabas regresando a la academia ahora mismo.

00:00:04.000 --> 00:00:07.000
Espera, no me digas que realmente olvidaste todo lo que pasó ayer por la noche.

00:00:07.500 --> 00:00:10.500
Eso es imposible. Tenemos que detenerlos antes de que lleguen al castillo porque es peligroso.
`;

const GERMAN_VTT = `WEBVTT

00:00:01.000 --> 00:00:03.500
Was machst du denn hier? Ich dachte, wir würden heute nicht mehr zurückgehen!

00:00:04.000 --> 00:00:07.000
Warte, ich kann nicht glauben, dass du alles vergessen hast, was gestern passiert ist.

00:00:07.500 --> 00:00:10.500
Das ist unmöglich. Wir müssen sie jetzt aufhalten, aber es ist sehr gefährlich für uns.
`;

const POLISH_VTT = `WEBVTT

00:00:01.000 --> 00:00:03.500
Co ty tutaj robisz? Myślałem, że już nie wrócisz, ale wszystko jest teraz dobrze.

00:00:04.000 --> 00:00:07.000
Poczekaj, nie mów mi, że naprawdę nic nie pamiętasz z tego, co się stało wczoraj!

00:00:07.500 --> 00:00:10.500
Dlaczego zawsze musisz tak robić? Nie możemy tutaj dłużej zostać, bo będzie bardzo źle.
`;

const RUSSIAN_VTT = `WEBVTT

00:00:01.000 --> 00:00:03.500
Что ты здесь делаешь? Я думал, что ты уже вернулся в академию!

00:00:04.000 --> 00:00:07.000
Подожди, не говори мне, что ты действительно забыл всё, что произошло вчера.
`;

const ARABIC_VTT = `WEBVTT

00:00:01.000 --> 00:00:03.500
ماذا تفعل هنا؟ اعتقدت أنك عدت إلى الأكاديمية بالفعل!

00:00:04.000 --> 00:00:07.000
انتظر، لا تخبرني أنك نسيت حقاً كل ما حدث بالأمس في القلعة.
`;

const JAPANESE_VTT = `WEBVTT

00:00:01.000 --> 00:00:03.500
ここで何をしているんだ？学園に戻ったと思っていたのに！

00:00:04.000 --> 00:00:07.000
待ってくれ、昨日起きたことを本当に忘れたわけじゃないだろう。
`;

test("ReleaseFilter strictly rejects SUBFRENCH, VOSTFR, MULTi-VF, and Napisy PL releases on AnimeTosho", () => {
  const suikodenTitles = ["Suikoden: The Anime", "Gensou Suikoden"];
  const suikodenSubfrench1080: AnimeToshoItem = {
    id: 708921,
    title: "Suikoden: The Anime S01E09 SUBFRENCH 1080p ADN WEB-DL AAC2.0 x264-Tsundere-Raws (VOSTFR, Multi Subs, Gensou Suikoden)",
    seeders: 179,
    num_files: 1,
  };
  const suikodenSubfrench720: AnimeToshoItem = {
    id: 708917,
    title: "Suikoden: The Anime S01E09 SUBFRENCH 720p ADN WEB-DL AAC2.0 x264-Tsundere-Raws (VOSTFR, Multi Subs, Gensou Suikoden)",
    seeders: 29,
    num_files: 1,
  };
  const suikodenEnglish: AnimeToshoItem = {
    id: 708919,
    title: "[ToonsHub] Suikoden: The Anime S01E09 1080p CR WEB-DL AAC2.0 H.264 (Multi-Subs)",
    seeders: 45,
    num_files: 1,
  };

  // Even when SUBFRENCH has both 1080p + 720p and higher seeders, it must be completely rejected.
  for (const lang of ["sub", "dub", "all"]) {
    assert.deepEqual(
      ReleaseFilter.selectTopCandidateBundles([suikodenSubfrench1080, suikodenSubfrench720], 9, lang, {
        knownTitles: suikodenTitles,
      }),
      [],
      `Expected SUBFRENCH to be rejected for ${lang}`,
    );
  }
  assert.equal(
    ReleaseFilter.isHighQualityCandidate(suikodenSubfrench1080, 9, "sub", suikodenTitles),
    false,
  );
  const suikodenPicked = ReleaseFilter.selectTopCandidateBundles(
    [suikodenSubfrench1080, suikodenSubfrench720, suikodenEnglish],
    9,
    "sub",
    { knownTitles: suikodenTitles },
  );
  assert.deepEqual(suikodenPicked.map((b) => b.primaryEntry.item.id), [708919]);

  // PSYREN MULTi AD (VF, FRENCH, SUBFRENCH, VOSTFR) and Polish [Napisy PL] must both be rejected.
  const psyrenTitles = ["PSYREN", "Psyren"];
  const psyrenFrenchMulti: AnimeToshoItem = {
    id: 708817,
    title: "PSYREN S01E05 MULTi AD 1080p CR WEB-DL AAC2.0 x264-Tsundere-Raws (VF, FRENCH, SUBFRENCH, VOSTFR, Siren)",
    seeders: 134,
    num_files: 1,
  };
  const psyrenPolish: AnimeToshoItem = {
    id: 707279,
    title: "[FrixySubs] Psyren - S01E06 [1080p CR WEB-DL H.264 AAC] [Napisy PL].mkv",
    seeders: 12,
    num_files: 1,
  };
  for (const lang of ["sub", "dub", "all"]) {
    assert.deepEqual(
      ReleaseFilter.selectTopCandidateBundles([psyrenFrenchMulti], 5, lang, { knownTitles: psyrenTitles }),
      [],
      `Expected MULTi VF/SUBFRENCH to be rejected for ${lang}`,
    );
  }
  assert.deepEqual(
    ReleaseFilter.selectTopCandidateBundles([psyrenPolish], 6, "sub", { knownTitles: psyrenTitles }),
    [],
  );

  // Other foreign compound tags (TRUEFRENCH, VFF, VFQ, SUBESP, SUBITA, SUBGER, [FR], [DE])
  for (const title of [
    "Example Anime S01E03 TRUEFRENCH 1080p WEB-DL x264-TEAM",
    "Example Anime S01E03 MULTi VFF 1080p WEB-DL x264-TEAM",
    "Example Anime S01E03 VFQ 1080p WEB-DL x264-TEAM",
    "Example Anime S01E03 SUBESP 1080p WEB-DL x264-TEAM",
    "Example Anime S01E03 SUBITA 1080p WEB-DL x264-TEAM",
    "Example Anime S01E03 SUBGER 1080p WEB-DL x264-TEAM",
    "[Group] Example Anime - 03 [1080p] [FR].mkv",
    "[Group] Example Anime - 03 [1080p] [VF].mkv",
    "[Group] Example Anime - 03 [1080p] [Sub Esp].mkv",
    "[Group] Example Anime - 03 [1080p] {Tags: S=fr,de}.mkv",
  ]) {
    const parsed = ReleaseFilter.parseTitle(title, ["Example Anime"]);
    assert.equal(parsed.lacksSubtitles, true, `Expected lacksSubtitles=true for: ${title}`);
    assert.deepEqual(
      ReleaseFilter.selectTopCandidateBundles([{ id: 1, title, seeders: 50, num_files: 1 }], 3, "sub", {
        knownTitles: ["Example Anime"],
      }),
      [],
      `Expected rejected for sub: ${title}`,
    );
  }
});

test("ReleaseFilter does not let 'eng' inside show titles bypass foreign checks, and does not penalize language words in show titles", () => {
  // "Revengers" and "Sengoku" contain the substring "eng" — VOSTFR / SUBFRENCH must STILL be rejected!
  const revengersTitles = ["Tokyo Revengers"];
  const revengersVostfr: AnimeToshoItem = {
    id: 101,
    title: "[TeamFR] Tokyo Revengers - 08 [1080p] [VOSTFR].mkv",
    seeders: 90,
    num_files: 1,
  };
  const revengersSubfr: AnimeToshoItem = {
    id: 102,
    title: "Tokyo Revengers S01E08 SUBFRENCH 1080p WEB-DL x264-Tsundere-Raws (VOSTFR)",
    seeders: 120,
    num_files: 1,
  };
  assert.deepEqual(
    ReleaseFilter.selectTopCandidateBundles([revengersVostfr, revengersSubfr], 8, "sub", {
      knownTitles: revengersTitles,
    }),
    [],
  );

  // "Alya Sometimes Hides Her Feelings in Russian" contains the word "Russian" in the anime's own title!
  const alyaTitles = [
    "Alya Sometimes Hides Her Feelings in Russian",
    "Tokidoki Bosotto Russia-go de Dereru Tonari no Alya-san",
  ];
  const alyaSubsPlease: AnimeToshoItem = {
    id: 201,
    title: "[SubsPlease] Alya Sometimes Hides Her Feelings in Russian - 04 (1080p) [1234ABCD].mkv",
    seeders: 80,
    num_files: 1,
  };
  const alyaRusSub: AnimeToshoItem = {
    id: 202,
    title: "[RusTeam] Alya Sometimes Hides Her Feelings in Russian - 04 [1080p] [RUS].mkv",
    seeders: 100,
    num_files: 1,
  };
  const alyaVostfr: AnimeToshoItem = {
    id: 203,
    title: "Alya Sometimes Hides Her Feelings in Russian S01E04 SUBFRENCH 1080p WEB-DL x264-Tsundere-Raws (VOSTFR)",
    seeders: 150,
    num_files: 1,
  };

  const alyaPicked = ReleaseFilter.selectTopCandidateBundles(
    [alyaSubsPlease, alyaRusSub, alyaVostfr],
    4,
    "sub",
    { knownTitles: alyaTitles },
  );
  assert.deepEqual(alyaPicked.map((b) => b.primaryEntry.item.id), [201]);
});

test("ReleaseFilter demotes foreign-branded multi-sub rips below clean English releases and enforces cross-provider sublangs", () => {
  const titles = ["One Piece Heroines", "One Piece Novel Heroines"];
  const tsundere1080: AnimeToshoItem = {
    id: 12591,
    title: "ONE PIECE HEROINES S01E01 SUBFRENCH 1080p NF WEB-DL AAC2.0 x264-Tsundere-Raws (VOSTFR, Multi Subs)",
    seeders: 250,
    num_files: 1,
    provider: "tsukihime",
    group_name: "Tsundere-Raws",
    audiolangs: ["ja"],
    sublangs: ["fr", "en"],
  };
  const tsundere720: AnimeToshoItem = {
    ...tsundere1080,
    id: 12592,
    title: "ONE PIECE HEROINES S01E01 SUBFRENCH 720p NF WEB-DL AAC2.0 x264-Tsundere-Raws (VOSTFR, Multi Subs)",
    seeders: 90,
  };
  const judasCleanHevc: AnimeToshoItem = {
    id: 12600,
    title: "[Judas] One Piece Heroines - S01E01 [1080p][HEVC x265 10bit][Eng-Subs]",
    seeders: 25,
    num_files: 1,
    provider: "tsukihime",
    group_name: "Judas",
    audiolangs: ["ja"],
    sublangs: ["en"],
  };

  // Even though Tsundere-Raws has 1080p+720p H.264 and sublangs includes "en", clean English Judas must rank ahead of it.
  const ranked = ReleaseFilter.selectTopCandidateBundles(
    [tsundere1080, tsundere720, judasCleanHevc],
    1,
    "sub",
    { knownTitles: titles },
  );
  assert.equal(ranked[0]?.primaryEntry.item.id, 12600);
  assert.equal(ranked[1]?.primaryEntry.item.id, 12591);

  // Cross-provider consistency: if Tsukihime reports sublangs: ["fr"] for a hash, an unlabelled AnimeTosho duplicate is blocked.
  const hash = "deadbeef".repeat(5);
  const tsukiFrOnly: AnimeToshoItem = {
    id: 500,
    info_hash: hash,
    provider: "tsukihime",
    title: "[RandomTeam] Example Anime - 05 [1080p].mkv",
    seeders: 40,
    num_files: 1,
    audiolangs: ["ja"],
    sublangs: ["fr"],
  };
  const atDuplicate: AnimeToshoItem = {
    id: 501,
    info_hash: hash.toUpperCase(),
    provider: "animetosho",
    title: "[RandomTeam] Example Anime - 05 [1080p].mkv",
    seeders: 80,
    num_files: 1,
  };
  assert.deepEqual(
    ReleaseFilter.selectTopCandidateBundles([tsukiFrOnly, atDuplicate], 5, "sub", {
      knownTitles: ["Example Anime"],
    }),
    [],
  );

  // For langType "all" (sub+dub), dual-audio lacking English subs (e.g. sublangs: ["fr"] or []) must be rejected.
  const dualNoEnSubs: AnimeToshoItem = {
    id: 600,
    title: "[Team] Example Anime - 05 [1080p Dual Audio].mkv",
    seeders: 60,
    num_files: 1,
    audiolangs: ["ja", "en"],
    sublangs: ["fr"],
  };
  assert.deepEqual(
    ReleaseFilter.selectTopCandidateBundles([dualNoEnSubs], 5, "all", { knownTitles: ["Example Anime"] }),
    [],
  );
});

test("Tsukihime hydration preserves explicit empty sublangs: [] so unsubtitled releases are dropped before download", async (t) => {
  const client = TsukihimeClient as unknown as { requestJson(path: string): Promise<unknown> };
  const btih = "1234567890abcdef".repeat(2) + "12345678";
  const listEntry: TsukihimeTorrentEntry = {
    id: 42950,
    name: "[ToonsHub] Example Show S01E09 1080p OV WEB-DL AAC2.0 H.264",
    btih,
    episode_no: 9,
  };
  const item = TsukihimeClient.toAnimeToshoItem(listEntry);
  assert.equal(item.sublangs, undefined);

  t.mock.method(client, "requestJson", async () => ({
    ...listEntry,
    audiolangs: ["ja"],
    sublangs: [],
    trackers: [{ seeders: 20, leechers: 2, error: 0, url: "http://nyaa.tracker.wf:7777/announce" }],
  }));

  const [[hydrated]] = await TsukihimeClient.hydrateCandidates([[item, 9]]);
  assert.deepEqual(hydrated.sublangs, []);
  assert.deepEqual(
    ReleaseFilter.selectTopCandidateBundles([hydrated], 9, "sub", { knownTitles: ["Example Show"] }),
    [],
  );
});

test("SubtitleManager normalizes regional English tags, infers language from titles, and verifies WebVTT language accurately", () => {
  assert.equal(SubtitleManager.normalizeLangCode("en-US", 0), "en");
  assert.equal(SubtitleManager.normalizeLangCode("en_GB", 0), "en");
  assert.equal(SubtitleManager.normalizeLangCode("eng", 0), "en");
  assert.equal(SubtitleManager.normalizeLangCode("fr-FR", 0), "fr");
  assert.equal(SubtitleManager.normalizeLangCode("ar-SA", 0), "ar");
  assert.equal(SubtitleManager.normalizeLangCode("und", 0, "English [Full]"), "en");
  assert.equal(SubtitleManager.normalizeLangCode("und", 0, "Français (VOSTFR)"), "fr");
  assert.equal(SubtitleManager.normalizeLangCode("", 0, "Napisy PL"), "pl");

  const enAnalysis = SubtitleManager.analyzeVttLanguage(ENGLISH_VTT);
  assert.equal(enAnalysis.looksEnglish, true);
  assert.equal(enAnalysis.clearlyNonEnglish, false);
  assert.equal(enAnalysis.detectedLanguage, "en");

  for (const [label, vtt, expectedLang] of [
    ["French", FRENCH_VTT, "fr"],
    ["Spanish", SPANISH_VTT, "es"],
    ["German", GERMAN_VTT, "de"],
    ["Polish", POLISH_VTT, "pl"],
    ["Russian", RUSSIAN_VTT, "ru"],
    ["Arabic", ARABIC_VTT, "ar"],
    ["Japanese", JAPANESE_VTT, "ja"],
  ] as const) {
    const analysis = SubtitleManager.analyzeVttLanguage(vtt);
    assert.equal(analysis.looksEnglish, false, `${label} must not look English`);
    assert.equal(analysis.clearlyNonEnglish, true, `${label} must be detected as clearly non-English`);
    assert.equal(analysis.detectedLanguage, expectedLang, `${label} detected language`);
  }

  // Short synthetic test VTT should not falsely trigger clearlyNonEnglish on an explicitly tagged English track
  const tinyEnglish = SubtitleManager.analyzeVttLanguage("WEBVTT\n\n00:00:00.100 --> 00:00:01.900\nExample full English caption\n");
  assert.equal(tinyEnglish.clearlyNonEnglish, false);
  assert.equal(tinyEnglish.cueCount, 1);

  // formatForCallback prefers English SDH over alphabetical foreign dialogue tracks (e.g. ar/de/fr)
  const r2Tracks: R2SubtitleRecord[] = [
    {
      anime_id: 1, episode_number: 1, type: "sub", language: "ar",
      path: "captions/1/1/sub/ar.vtt", role: "dialogue", label: "Arabic", default_sub: false,
    },
    {
      anime_id: 1, episode_number: 1, type: "sub", language: "fr",
      path: "captions/1/1/sub/fr.vtt", role: "dialogue", label: "French", default_sub: false,
    },
    {
      anime_id: 1, episode_number: 1, type: "sub", language: "en-sdh",
      path: "captions/1/1/sub/en-sdh.vtt", role: "sdh", label: "English (SDH)", default_sub: false,
    },
  ];
  const formatted = SubtitleManager.formatForCallback(r2Tracks, "sub");
  assert.equal(formatted.find((t) => t.isDefault)?.language, "en-sdh");
});

test("SubtitleManager.extractSubtitlesFromMkv rejects French-only, signs-only, and mislabeled-eng French MKVs while accepting English and regional en-US", { skip: !hasFfmpeg() }, async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "kira-sub-verify-"));
  try {
    const enSrt = path.join(tempDir, "en.srt");
    const frSrt = path.join(tempDir, "fr.srt");
    const signsSrt = path.join(tempDir, "signs.srt");
    await fs.writeFile(
      enSrt,
      "1\n00:00:00,100 --> 00:00:01,000\nWhat are you doing here? I thought you were going back to the academy!\n\n" +
      "2\n00:00:01,100 --> 00:00:01,900\nWait, don't tell me you really forgot about what happened yesterday. We have to stop them before they reach the castle!\n",
    );
    await fs.writeFile(
      frSrt,
      "1\n00:00:00,100 --> 00:00:01,000\nQu'est-ce que vous faites ici ? Je pensais que vous étiez rentrés à l'académie !\n\n" +
      "2\n00:00:01,100 --> 00:00:01,900\nAttendez, ne me dites pas que vous avez vraiment oublié ce qui s'est passé hier. C'est impossible, nous devons les arrêter !\n",
    );
    await fs.writeFile(signsSrt, "1\n00:00:00,100 --> 00:00:01,500\nEpisode 9: The Beginning\n");

    const buildMkv = (name: string, extraArgs: string[]) => {
      const out = path.join(tempDir, name);
      execFileSync("ffmpeg", [
        "-nostdin", "-y", "-v", "error",
        "-f", "lavfi", "-i", "color=s=128x72:d=2",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
        ...extraArgs,
        "-c:v", "libx264", "-c:a", "aac", "-c:s", "srt",
        out,
      ]);
      return out;
    };

    const manager = new SubtitleManager();

    // 1. French-only MKV -> hasUsableEnglishSubtitles MUST be false
    const frOnlyMkv = buildMkv("fr-only.mkv", [
      "-i", frSrt, "-map", "0:v", "-map", "1:a", "-map", "2:s",
      "-metadata:s:a:0", "language=jpn",
      "-metadata:s:s:0", "language=fre", "-metadata:s:s:0", "title=Français",
    ]);
    const frOnlyTracks = await manager.extractSubtitlesFromMkv(frOnlyMkv, path.join(tempDir, "out-fr"));
    assert.equal(frOnlyTracks.length, 1);
    assert.equal(frOnlyTracks[0].baseLanguage, "fr");
    assert.equal(SubtitleManager.hasUsableEnglishSubtitles(frOnlyTracks), false);

    // 2. French full + English Signs & Songs -> hasUsableEnglishSubtitles MUST be false
    const frPlusEnSignsMkv = buildMkv("fr-plus-en-signs.mkv", [
      "-i", frSrt, "-i", signsSrt, "-map", "0:v", "-map", "1:a", "-map", "2:s", "-map", "3:s",
      "-metadata:s:a:0", "language=jpn",
      "-metadata:s:s:0", "language=fre", "-metadata:s:s:0", "title=French (Full)",
      "-metadata:s:s:1", "language=eng", "-metadata:s:s:1", "title=English (Signs & Songs)",
    ]);
    const frPlusSignsTracks = await manager.extractSubtitlesFromMkv(frPlusEnSignsMkv, path.join(tempDir, "out-fr-signs"));
    assert.equal(SubtitleManager.hasUsableEnglishSubtitles(frPlusSignsTracks), false);

    // 3. Mislabeled MKV: French dialogue tagged language=eng -> reclassified to fr, rejected!
    const mislabeledMkv = buildMkv("mislabeled-eng-fr.mkv", [
      "-i", frSrt, "-map", "0:v", "-map", "1:a", "-map", "2:s",
      "-metadata:s:a:0", "language=jpn",
      "-metadata:s:s:0", "language=eng", "-metadata:s:s:0", "title=Full",
    ]);
    const mislabeledTracks = await manager.extractSubtitlesFromMkv(mislabeledMkv, path.join(tempDir, "out-mislabeled"));
    assert.equal(mislabeledTracks[0]?.baseLanguage, "fr");
    assert.equal(SubtitleManager.hasUsableEnglishSubtitles(mislabeledTracks), false);

    // 4. Untagged French (und) -> detected as fr, rejected!
    const undFrenchMkv = buildMkv("und-fr.mkv", [
      "-i", frSrt, "-map", "0:v", "-map", "1:a", "-map", "2:s",
      "-metadata:s:a:0", "language=jpn",
      "-metadata:s:s:0", "language=und",
    ]);
    const undFrenchTracks = await manager.extractSubtitlesFromMkv(undFrenchMkv, path.join(tempDir, "out-und-fr"));
    assert.equal(undFrenchTracks[0]?.baseLanguage, "fr");
    assert.equal(SubtitleManager.hasUsableEnglishSubtitles(undFrenchTracks), false);

    // 5. Untagged English (und) -> detected as en, accepted!
    const undEnglishMkv = buildMkv("und-en.mkv", [
      "-i", enSrt, "-map", "0:v", "-map", "1:a", "-map", "2:s",
      "-metadata:s:a:0", "language=jpn",
      "-metadata:s:s:0", "language=und",
    ]);
    const undEnglishTracks = await manager.extractSubtitlesFromMkv(undEnglishMkv, path.join(tempDir, "out-und-en"));
    assert.equal(undEnglishTracks[0]?.baseLanguage, "en");
    assert.equal(undEnglishTracks[0]?.isDefaultSub, true);
    assert.equal(SubtitleManager.hasUsableEnglishSubtitles(undEnglishTracks), true);

    // 6. Regional en-US + fr-FR -> normalized to en with isDefaultSub=true
    const regionalMkv = buildMkv("regional-en-us.mkv", [
      "-i", frSrt, "-i", enSrt, "-map", "0:v", "-map", "1:a", "-map", "2:s", "-map", "3:s",
      "-metadata:s:a:0", "language=ja-JP",
      "-metadata:s:s:0", "language=fr-FR", "-metadata:s:s:0", "title=French",
      "-metadata:s:s:1", "language=en-US", "-metadata:s:s:1", "title=English (US)",
    ]);
    const regionalProbe = await inspectMkvStreamsSync(regionalMkv);
    assert.equal(regionalProbe.japaneseStreamIndex, 0);
    const regionalTracks = await manager.extractSubtitlesFromMkv(regionalMkv, path.join(tempDir, "out-regional"), regionalProbe);
    assert.equal(SubtitleManager.hasUsableEnglishSubtitles(regionalTracks), true);
    assert.equal(regionalTracks.find((t) => t.isDefaultSub)?.baseLanguage, "en");

    // 7. Unmarked English Signs-Only guard on a full-length (24 min) episode:
    //    English track labeled simply "English" has only 2 cues while French has 70 cues -> downgraded to signs, rejected!
    const longFrSrt = path.join(tempDir, "long-fr.srt");
    const longFrLines: string[] = [];
    for (let i = 1; i <= 70; i++) {
      const ms = String(i * 10).padStart(3, "0");
      longFrLines.push(`${i}\n00:00:00,${ms} --> 00:00:01,${ms}\nC'est une phrase française numéro ${i} pour l'épisode complet.\n`);
    }
    await fs.writeFile(longFrSrt, longFrLines.join("\n"));
    const sparseEnMkv = buildMkv("sparse-en-signs.mkv", [
      "-i", longFrSrt, "-i", signsSrt, "-map", "0:v", "-map", "1:a", "-map", "2:s", "-map", "3:s",
      "-metadata:s:a:0", "language=jpn",
      "-metadata:s:s:0", "language=fre", "-metadata:s:s:0", "title=French",
      "-metadata:s:s:1", "language=eng", "-metadata:s:s:1", "title=English",
    ]);
    const sparseProbe = { ...(await inspectMkvStreamsSync(sparseEnMkv)), durationSeconds: 1440 };
    const sparseTracks = await manager.extractSubtitlesFromMkv(sparseEnMkv, path.join(tempDir, "out-sparse"), sparseProbe);
    assert.equal(SubtitleManager.hasUsableEnglishSubtitles(sparseTracks), false);
    assert.equal(sparseTracks.find((t) => t.baseLanguage === "en")?.role, "signs");
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test("sub-audit classifies SUBFRENCH, missing-English, failed, and already-manually-corrected past-week jobs accurately", () => {
  const baseDate = new Date("2026-11-28T12:00:00Z");
  const laterDate = new Date("2026-11-29T12:00:00Z");

  const makeJob = (overrides: Partial<SubAuditJobRow>): SubAuditJobRow => ({
    id: 1,
    anilistId: 100,
    animeId: 10,
    anidbId: 1000,
    episodeNumber: 1,
    status: "completed",
    types: ["sub"],
    torrentTitle: "[SubsPlease] Example Show - 01 (1080p).mkv",
    releaseGroup: "SubsPlease",
    knownTitles: ["Example Show"],
    lastError: null,
    metadata: { primaryTitle: "Example Show" },
    subtitlesPayload: [{ type: "sub", language: "en", role: "dialogue", label: "English", default_sub: true }],
    resultPayload: null,
    createdAt: baseDate,
    updatedAt: baseDate,
    completedAt: baseDate,
    ...overrides,
  });

  const jobs: SubAuditJobRow[] = [
    // Ep 1: Completed SUBFRENCH release with only French subtitles -> NEEDS_BACKRUN_BAD_COMPLETED
    makeJob({
      id: 101,
      anilistId: 100,
      episodeNumber: 1,
      torrentTitle: "Example Show S01E01 SUBFRENCH 1080p ADN WEB-DL AAC2.0 x264-Tsundere-Raws (VOSTFR, Multi Subs)",
      releaseGroup: "Tsundere-Raws",
      subtitlesPayload: [
        { type: "sub", language: "fr", role: "dialogue", label: "Français", default_sub: true },
        { type: "sub", language: "de", role: "dialogue", label: "Deutsch", default_sub: false },
      ],
    }),
    // Ep 2: Completed release with ONLY English signs + French dialogue -> NEEDS_BACKRUN_BAD_COMPLETED
    makeJob({
      id: 102,
      anilistId: 100,
      episodeNumber: 2,
      torrentTitle: "[Random] Example Show - 02 [1080p].mkv",
      subtitlesPayload: [
        { type: "sub", language: "en-signs", role: "signs", label: "English (Signs)", default_sub: false },
        { type: "sub", language: "fr", role: "dialogue", label: "French", default_sub: true },
      ],
    }),
    // Ep 3: Earlier bad SUBFRENCH job (#103) ALREADY manually corrected by user (#104) -> ALREADY_CORRECTED (protected!)
    makeJob({
      id: 103,
      anilistId: 100,
      episodeNumber: 3,
      torrentTitle: "Example Show S01E03 SUBFRENCH 1080p WEB-DL x264-Tsundere-Raws (VOSTFR)",
      subtitlesPayload: [{ type: "sub", language: "fr", role: "dialogue", label: "French", default_sub: true }],
      createdAt: baseDate,
      completedAt: baseDate,
    }),
    makeJob({
      id: 104,
      anilistId: 100,
      episodeNumber: 3,
      torrentTitle: "[SubsPlease] Example Show - 03 (1080p).mkv",
      metadata: { primaryTitle: "Example Show", manualTsukihimeTorrentId: 42000 },
      subtitlesPayload: [{ type: "sub", language: "en", role: "dialogue", label: "English", default_sub: true }],
      createdAt: laterDate,
      updatedAt: laterDate,
      completedAt: laterDate,
    }),
    // Ep 4: Failed sub job with no newer healthy completion -> NEEDS_BACKRUN_FAILED
    makeJob({
      id: 105,
      anilistId: 100,
      episodeNumber: 4,
      status: "failed",
      torrentTitle: null,
      subtitlesPayload: null,
      lastError: "Candidate has no usable captions for the requested language",
      completedAt: null,
    }),
    // Ep 5: Healthy completed sub job -> HEALTHY
    makeJob({
      id: 106,
      anilistId: 100,
      episodeNumber: 5,
    }),
    // Ep 6: Quality backfill job (ignored by sub audit)
    makeJob({
      id: 107,
      anilistId: 100,
      episodeNumber: 6,
      status: "failed",
      metadata: { primaryTitle: "Example Show", kind: "quality_backfill" },
    }),
  ];

  const decisions = classifyPastWeekSubEpisodes(jobs);
  const byEp = new Map(decisions.map((d) => [d.episodeNumber, d]));

  assert.equal(byEp.get(1)?.category, "NEEDS_BACKRUN_BAD_COMPLETED");
  assert.equal(byEp.get(2)?.category, "NEEDS_BACKRUN_BAD_COMPLETED");
  assert.equal(byEp.get(3)?.category, "ALREADY_CORRECTED");
  assert.equal(byEp.get(3)?.primaryJob.job.id, 104);
  assert.equal(byEp.get(4)?.category, "NEEDS_BACKRUN_FAILED");
  assert.equal(byEp.get(5)?.category, "HEALTHY");
  assert.equal(byEp.has(6), false);
});
