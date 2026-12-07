import test from "node:test";
import assert from "node:assert/strict";
import { VideoEncodingManager } from "./video.manager.js";
import { runUploadProcess } from "./hf-upload.js";
import { SubtitleManager } from "./subtitles.manager.js";
import { ReleaseFilter } from "./release-filter.js";
import { TsukihimeClient } from "./tsukihime.client.js";
import { torrentInfoHash } from "./torrent-identity.js";
import {
  KIRA_MAX_STAGING_BYTES,
  KIRA_VM_MAX_CONCURRENT_BATCHES,
  KIRA_VM_FFMPEG_THREADS,
  KIRA_DISCOVERY_CONCURRENCY,
  KIRA_DISCOVERY_PER_ANIME_CONCURRENCY,
} from "../config.js";
import type { MkvStreamProbe } from "./types.js";

test("torrent identity requires a consistent normalized info hash", () => {
  const zeros = "0".repeat(40);
  const other = "b".repeat(40);
  const title = "Example Anime - 02 (1080p)";
  assert.equal(torrentInfoHash({ title, info_hash: zeros, magnet_uri: "magnet:?xt=urn%3Abtih%3A" + "A".repeat(32) }), zeros);
  assert.equal(torrentInfoHash({ title, info_hash: zeros, magnet_uri: "magnet:?xt=urn:btih:" + other }), undefined);
  assert.equal(torrentInfoHash({ title, magnet_uri: "magnet:?xt=urn:btih:" + zeros + "&xt=urn:btih:" + other }), undefined);
});

test("Transmission hash mismatch is rejected before examining or starting the torrent", async () => {
  const { PipelineEngineService } = await import("./service.js");
  const engine = PipelineEngineService as unknown as { transferEpisodeFile(params: object): Promise<{ ok: boolean; reason: string }> };
  const hash = "a".repeat(40);
  let released = false;
  const transmission = {
    addTorrent: async (_url: string, _dir: string, paused: boolean) => {
      assert.equal(paused, true);
      return { id: 34, hashString: "b".repeat(40), isDuplicate: true };
    },
    waitForMetadata: async () => assert.fail("Mismatched torrent metadata must not be used"),
    startTorrentNow: async () => assert.fail("Mismatched torrent must not be started"),
    releaseTorrentClaim: async (id: number, index: unknown, deleteData: boolean, complete: boolean, remove: boolean) => {
      assert.deepEqual([id, index, deleteData, complete, remove], [34, undefined, false, false, false]);
      released = true;
    },
  };
  const result = await engine.transferEpisodeFile({
    jobId: 1, episodeNumber: 2, knownTitles: ["Example Anime"],
    candidate: { title: "[Group] Example Anime - 02 (1080p)", info_hash: hash },
    effectiveEp: 2, qualityTag: "1080p", transmission, stagingDir: "unused", enforceHardCapBeforeStart: true,
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /different or missing torrent info hash/);
  assert.equal(released, true);
});

test("VideoEncodingManager.generateBatchGpuKernelScript configures all three default qualities with AniLight watermark", () => {
  const vm = new VideoEncodingManager({
    kaggleAccounts: [{ username: "test_user", key: "KGAT_123456" }],
    hfAccounts: [{ owner: "anilight", bucket: "streams", token: "hf_123" }],
  });

  const script = vm.generateBatchGpuKernelScript([
    {
      jobId: 42,
      filename: "input_42.mkv",
      animeId: 101,
      anilistId: 16498,
      anidbId: 9541,
      episodeNumber: 5,
      tracks: [
        ["sub", 0],
        ["dub", 1],
      ],
      hf: { owner: "anilight", bucket: "streams", token: "hf_123" },
    },
  ]);

  // Verify old 1080p remux bypass code is completely removed
  assert.equal(script.includes("BURN_WATERMARK_ON_1080P"), false);
  assert.equal(script.includes("remux_1080p_direct"), false);
  assert.equal(script.includes("can_stream_copy_1080p_to_mp4"), false);

  // Verify all 3 watermark PNGs (1080p, 720p, 480p) with "AniLight" are generated and overlaid
  assert.equal(script.includes('generate_watermark_png(wm_1080_png, "AniLight"'), true);
  assert.equal(script.includes('generate_watermark_png(wm_720_png, "AniLight"'), true);
  assert.equal(script.includes('generate_watermark_png(wm_480_png, "AniLight"'), true);
  assert.equal(script.includes("[b1080][wm1080]overlay="), true);
  assert.equal(script.includes("[b720][wm720]overlay="), true);
  assert.equal(script.includes("[b480][wm480]overlay="), true);

  // Verify all 3 NVENC quality outputs are configured
  assert.equal(script.includes('primary_files["1080p"]'), true);
  assert.equal(script.includes('primary_files["720p"]'), true);
  assert.equal(script.includes('primary_files["480p"]'), true);
});

test("VideoEncodingManager.generateBatchCpuKernelScript uses anime-tuned libx264 without GPU assertions", () => {
  const vm = new VideoEncodingManager();
  const script = vm.generateBatchCpuKernelScript(
    [
      {
        jobId: 108,
        filename: "input_108.mkv",
        animeId: 500,
        episodeNumber: 3,
        tracks: [["sub", 0], ["dub", 1]],
        hf: { owner: "test-org", bucket: "test-bucket", token: "hf_test" },
      },
    ],
    "faster",
  );

  // Must verify libx264 & CPU cores and must NOT invoke NVIDIA GPU / h264_nvenc
  assert.equal(script.includes('"libx264"'), true);
  assert.equal(script.includes("nvidia-smi"), false);
  assert.equal(script.includes('"-c:v", "h264_nvenc"'), false);

  // Verify anime-tuned x264 parameters beating Turing NVENC p4
  assert.equal(script.includes("subme=6:aq-mode=3:aq-strength=0.85:deblock=1,1:psy-rd=0.6,0.0:"), true);
  assert.equal(script.includes("bframes=4:b-pyramid=normal:b-adapt=1:rc-lookahead=30:"), true);
  assert.equal(script.includes('scale_flags = "bicubic+accurate_rnd"'), true);
  assert.equal(script.includes("CPU_SOFT_BUDGET_SECONDS = 10 * 3600"), true);
  assert.equal(script.includes("Deferred to next CPU batch"), true);

  // Verify AniLight watermarks and 3-tier fallback
  assert.equal(script.includes('generate_watermark_png(wm_1080_png, "AniLight"'), true);
  assert.equal(script.includes('generate_watermark_png(wm_720_png, "AniLight"'), true);
  assert.equal(script.includes('generate_watermark_png(wm_480_png, "AniLight"'), true);
  assert.equal(script.includes('"-preset", "veryfast"'), true);
  assert.equal(script.includes('"encoder": "libx264_cpu"'), true);
});

test("CPU kernel encodes anime-tuned libx264 across multi-output, sequential, and safe fallback tiers", { skip: !process.env.KIRA_TEST_PYTHON }, async () => {
  const script = new VideoEncodingManager().generateBatchCpuKernelScript(
    [
      {
        jobId: 52,
        filename: "input_52.mkv",
        animeId: 202,
        episodeNumber: 7,
        tracks: [["sub", 0]],
        hf: { owner: "anilight", bucket: "streams", token: "hf_test" },
        outputQualities: ["480p"],
      },
    ],
    "faster",
  );
  const harness = String.raw`
import ast, base64, hashlib, json, os, shutil, sys, tempfile, time, uuid
from pathlib import Path
from types import SimpleNamespace

script = sys.stdin.buffer.read().decode("utf-8")
tree = ast.parse(script)
nodes = [node for node in tree.body if
    (isinstance(node, ast.FunctionDef) and node.name in ("resolve_input_file", "transcode_episode_on_cpu")) or
    (isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "manifest" for t in node.targets))]
exec(compile(ast.Module(body=nodes, type_ignores=[]), "cpu_kernel.py", "exec"))

uploaded = []
upload_queue = SimpleNamespace(put=uploaded.append)
probe_input_video = lambda _: (1920, 1080, "24000/1001", "hevc", "yuv420p10le")
wm_1080_png, wm_720_png, wm_480_png = "1080.png", "720.png", "480.png"
has_fdk_aac = has_libdav1d = has_fps_mode = True
selected_preset, cpu_count = "faster", 4

def run_case(base, item, expected, fail_tier=0):
    global BASE_WORK_DIR, subprocess, input_file_map, all_video_files
    BASE_WORK_DIR = base
    source = str(Path(base) / item["filename"])
    Path(source).touch()
    input_file_map, all_video_files = {item["filename"]: source}, [source]
    commands = []
    def fake_run(command, **_):
        outputs = [arg for i, arg in enumerate(command) if command[i-1] != "-i" and arg.startswith(base)]
        if "libx264" in command:
            assert source in command
            encoded = [Path(arg).stem.split("_")[-1] for arg in outputs]
            assert all(q in expected for q in encoded), encoded
            commands.append((encoded, "-x264-params" in command))
            if fail_tier >= 1 and len(encoded) > 1:
                return SimpleNamespace(returncode=1)
            if fail_tier >= 2 and "-x264-params" in command:
                return SimpleNamespace(returncode=1)
        for output in outputs:
            Path(output).write_bytes(b"x" * 10240)
        return SimpleNamespace(returncode=0)
    subprocess = SimpleNamespace(run=fake_run, DEVNULL=object())
    transcode_episode_on_cpu(item)
    result = uploaded.pop()
    assert result["job_id"] == item["jobId"]
    assert [(r["type"], r["quality"]) for r in result["records"]] == [(t, q) for t, _ in item["tracks"] for q in expected]
    assert all(r["metadata"]["encoder"] == "libx264_cpu" for r in result["records"])
    assert len(commands) > 0

with tempfile.TemporaryDirectory() as base:
    item = manifest[0]
    run_case(base, item, ["480p"])
    run_case(base, dict(item, jobId=53, outputQualities=["720p", "480p"]), ["720p", "480p"])
    run_case(base, dict(item, jobId=54, outputQualities=["720p", "480p"]), ["720p", "480p"], fail_tier=1)
    run_case(base, dict(item, jobId=55, outputQualities=None, tracks=[["sub", 0], ["dub", 1]]), ["1080p", "720p", "480p"], fail_tier=2)
`;
  await runUploadProcess(process.env.KIRA_TEST_PYTHON!, ["-c", harness], { input: script });
});

test("GPU kernel encodes and queues only requested lower qualities from the staged MP4", { skip: !process.env.KIRA_TEST_PYTHON }, async () => {
  const script = new VideoEncodingManager().generateBatchGpuKernelScript([
    { jobId: 42, filename: "input_42.mp4", animeId: 101, episodeNumber: 5,
      tracks: [["dub", 0]], hf: { owner: "anilight", bucket: "streams", token: "hf_test" },
      outputQualities: ["480p"] },
  ]);
  // Execute the generated transcode function with a stand-in for ffmpeg and the upload queue.
  const harness = String.raw`
import ast, base64, concurrent.futures, hashlib, json, os, shutil, sys, tempfile, time, uuid
from pathlib import Path
from types import SimpleNamespace

script = sys.stdin.buffer.read().decode("utf-8")
tree = ast.parse(script)
nodes = [node for node in tree.body if
    (isinstance(node, ast.FunctionDef) and node.name in ("resolve_input_file", "transcode_episode_on_gpu")) or
    (isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "manifest" for t in node.targets))]
exec(compile(ast.Module(body=nodes, type_ignores=[]), "kernel.py", "exec"))

uploaded = []
upload_queue = SimpleNamespace(put=uploaded.append)
probe_input_video = lambda _: (1920, 1080, 24, "h264", "yuv420p")
supports_t4_nvdec = lambda *_: True
wm_1080_png, wm_720_png, wm_480_png = "1080.png", "720.png", "480.png"
has_fdk_aac = has_libdav1d = has_tune_hq = has_b_ref = has_nonref_p = has_fps_mode = True
selected_preset, gpu_count = "p4", 2

def run_case(base, item, expected, fail_combined=False):
    global BASE_WORK_DIR, subprocess, input_file_map, all_video_files
    BASE_WORK_DIR = base
    source = str(Path(base) / item["filename"])
    Path(source).touch()
    input_file_map, all_video_files = {item["filename"]: source}, [source]
    commands = []
    def fake_run(command, **_):
        outputs = [arg for i, arg in enumerate(command) if command[i-1] != "-i" and arg.startswith(base)]
        if "h264_nvenc" in command:
            assert source in command
            encoded = [Path(arg).stem.split("_")[-1] for arg in outputs]
            assert all(q in expected for q in encoded), encoded
            commands.append(encoded)
            if fail_combined and (len(encoded) > 1 or "-hwaccel" in command):
                return SimpleNamespace(returncode=1)
        for output in outputs:
            Path(output).write_bytes(b"x" * 10240)
        return SimpleNamespace(returncode=0)
    subprocess = SimpleNamespace(run=fake_run)
    transcode_episode_on_gpu(item, 0, allow_intra_split=True)
    result = uploaded.pop()
    assert result["job_id"] == item["jobId"]
    assert [(r["type"], r["quality"]) for r in result["records"]] == [(t, q) for t, _ in item["tracks"] for q in expected]
    assert [Path(dst).stem for _, dst in result["add_items"]] == expected * len(item["tracks"])
    assert len(commands) > 0

with tempfile.TemporaryDirectory() as base:
    item = manifest[0]
    run_case(base, item, ["480p"])
    run_case(base, dict(item, jobId=43, outputQualities=["720p"]), ["720p"], fail_combined=True)
    run_case(base, dict(item, jobId=44, outputQualities=["720p", "480p"]), ["720p", "480p"])
    run_case(base, dict(item, jobId=44, outputQualities=["720p", "480p"]), ["720p", "480p"], fail_combined=True)
    run_case(base, dict(item, jobId=45, tracks=[["sub", 0], ["dub", 1]], outputQualities=None), ["1080p", "720p", "480p"])
    try:
        resolve_input_file(dict(item, filename="missing.mp4"))
    except RuntimeError:
        pass
    else:
        raise AssertionError("Selective transcoding accepted a different staged MP4")
`;
  await runUploadProcess(process.env.KIRA_TEST_PYTHON!, ["-c", harness], { input: script });
});

test("VideoEncodingManager.determineTracksToEncode maps sub, dub, and dual-audio tracks accurately", () => {
  const vm = new VideoEncodingManager();

  const dualProbe: MkvStreamProbe = {
    video: [{}],
    audio: [{}, {}],
    subtitles: [],
    isDualAudio: true,
    classifiedAudio: [],
    japaneseStreamIndex: 0,
    englishStreamIndex: 1,
  };

  assert.deepEqual(vm.determineTracksToEncode(dualProbe, "all"), [
    ["sub", 0],
    ["dub", 1],
  ]);
  assert.deepEqual(vm.determineTracksToEncode(dualProbe, "dub"), [["dub", 1]]);
  assert.deepEqual(vm.determineTracksToEncode(dualProbe, "sub"), [["sub", 0]]);
  assert.deepEqual(vm.determineTracksToEncode({ ...dualProbe, englishStreamIndex: null }, "dub"), []);
  assert.deepEqual(vm.determineTracksToEncode({ ...dualProbe, japaneseStreamIndex: null }, "sub"), []);
});

test("SubtitleManager.formatForCallback sets default flags for sub (dialogue) vs dub (signs)", () => {
  const r2Records = [
    {
      anime_id: 101,
      episode_number: 1,
      type: "sub" as const,
      language: "en",
      path: "captions/101/1/sub/en.vtt",
      role: "dialogue",
      label: "English (Full)",
      url: "https://cdn.anilight.live/captions/101/1/sub/en.vtt",
      default_sub: true,
      default_dub: false,
    },
    {
      anime_id: 101,
      episode_number: 1,
      type: "dub" as const,
      language: "en-signs",
      path: "captions/101/1/dub/en-signs.vtt",
      role: "signs",
      label: "English (Signs & Songs)",
      url: "https://cdn.anilight.live/captions/101/1/dub/en-signs.vtt",
      default_sub: false,
      default_dub: true,
    },
  ];

  const subFormatted = SubtitleManager.formatForCallback(r2Records, "sub");
  assert.deepEqual(subFormatted.map(track => [track.language, track.isDefault]), [["en", true]]);

  const dubFormatted = SubtitleManager.formatForCallback(r2Records, "dub");
  assert.deepEqual(dubFormatted.map(track => [track.language, track.isDefault]), [["en-signs", true]]);
});

test("ReleaseFilter rejects announced raw and explicitly unsubtitled releases for sub work", () => {
  const raw = { id: 1, title: "[Group] Example Anime - 02 (1080p) [RAW].mkv", seeders: 50 };
  const noSub = { id: 2, title: "[Group] Example Anime - 02 (1080p).mkv", seeders: 50, sublangs: [] };
  const candidate = { ...noSub, id: 3, sublangs: ["en"] };
  assert.deepEqual(
    ReleaseFilter.selectTopCandidates([raw, noSub, candidate], 2, "sub", { knownTitles: ["Example Anime"] })
      .map(([item]) => item.id),
    [3],
  );
});

test("Goblin episode 7 excludes Witch releases before choosing a quality bundle", () => {
  const knownTitles = [
    "Tensei Goblin Dakedo Shitsumon Aru?",
    "So What's Wrong with Getting Reborn as a Goblin?",
    "転生ゴブリンだけど質問ある？",
  ];
  const witch = "Doumo, Suki na Hito ni Horegusuri wo Irai sareta Majo desu";
  const witch1080 = { id: 1, title: `[Erai-raws] ${witch} - 07 [1080p CR WEB-DL AVC AAC][MultiSub][6136ACFF]`, seeders: 90 };
  const witch720 = { id: 2, title: `[Erai-raws] ${witch} - 07 [720p CR WEB-DL AVC AAC][MultiSub][7B824FBB]`, seeders: 70 };
  const goblin1080 = { id: 3, title: "[Erai-raws] Tensei Goblin da kedo Shitsumon Aru - 07 [1080p][MultiSub]", seeders: 8 };
  const goblin720 = { id: 4, title: "[Erai-raws] 転生ゴブリンだけど質問ある - 07 [720p][MultiSub]", seeders: 5 };

  assert.deepEqual(ReleaseFilter.selectTopCandidateBundles([witch1080, witch720], 7, "sub", { knownTitles }), []);
  const [bundle] = ReleaseFilter.selectTopCandidateBundles([witch1080, witch720, goblin1080, goblin720], 7, "sub", { knownTitles });
  assert.equal(bundle.primaryEntry.item.id, goblin1080.id);
  assert.equal(bundle.qualities["720p"]?.item.id, goblin720.id);
});

test("Series matching accepts an explicit season match and rejects sequel and spinoff titles", () => {
  assert.equal(ReleaseFilter.matchesSeriesTitle("Example.Anime.S02E07.1080p", ["Example Anime 2nd Season"]), true);
  assert.equal(ReleaseFilter.matchesSeriesTitle("[Example] Example Anime S03E07", ["Example Anime 2nd Season"]), false);
  assert.equal(ReleaseFilter.matchesSeriesTitle("[Example] Example Anime 2 - 07 [1080p]", ["Example Anime"]), false);
  assert.equal(ReleaseFilter.matchesSeriesTitle("[Example] Example Anime Heroes - 07 [1080p]", ["Example Anime"]), false);
});

test("ReleaseFilter parses dual-audio and single episode releases accurately", () => {
  const parsed = ReleaseFilter.parseTitle(
    "[SubsPlease] Solo Leveling - 08 (1080p) [ABCD1234].mkv",
    ["Solo Leveling"],
  );
  assert.equal(parsed.singleEp, 8);
  assert.equal(parsed.is1080p, true);
  assert.equal(parsed.isH264, true);
  assert.equal(parsed.resolution, "1080p");
});

test("ReleaseFilter applies an indexed cumulative cour offset alongside relative releases", () => {
  const mockFeed18220 = [
    {
      id: 1,
      title: "Bleach.Thousand-Year.Blood.War.S04E01.Dub.GOD.OF.THUNDER.1080p.DSNP.WEB-DL.AAC2.0.H.264-STRiKES [English Dub]",
      seeders: 74,
      num_files: 1,
    },
    {
      id: 2,
      title: "[NeoLX] Bleach - Sennen Kessen Hen - Soukoku Tan - 14 [END][1080p x264 10bits AAC][Multiple Subtitles].mkv",
      seeders: 12,
      num_files: 1,
    },
    {
      id: 3,
      title: "BLEACH.Thousand.Year.Blood.War.S01E27.A.1080p.DSNP.WEB-DL.AAC2.0.H.264.DUAL-VARYG.mkv",
      seeders: 67,
      num_files: 1,
      provider: "tsukihime",
      tsukihime_episode_no: 1,
    },
    {
      id: 4,
      title: "BLEACH.Thousand.Year.Blood.War.S01E40.MY.LAST.WORDS.1080p.DSNP.WEB-DL.AAC2.0.H.264.DUAL-VARYG.mkv",
      seeders: 32,
      num_files: 1,
      provider: "tsukihime",
      tsukihime_episode_no: 14,
    },
    {
      id: 5,
      title: "BLEACH.Thousand.Year.Blood.War.S01E27-E40.1080p.DSNP.WEB-DL.AAC2.0.H.264.DUAL-VARYG",
      seeders: 50,
      num_files: 14,
    },
  ];

  // Ep 1 with "all" (sub+dub) should select S01E27 DUAL-VARYG (effectiveEp = 27) over Dub-only S04E01
  const topEp1 = ReleaseFilter.selectTopCandidates(mockFeed18220 as any, 1, "all", {
    totalExpectedEps: 14,
    maxCandidates: 3,
  });
  assert.equal(topEp1.length > 0, true);
  assert.equal(topEp1[0][1], 27);
  assert.equal(topEp1[0][0].id, 3);

  // Ep 1 with "sub" should also match S01E27 DUAL-VARYG (and reject Dub-only S04E01)
  const topEp1Sub = ReleaseFilter.selectTopCandidates(mockFeed18220 as any, 1, "sub", {
    totalExpectedEps: 14,
    maxCandidates: 3,
  });
  assert.equal(topEp1Sub.length > 0, true);
  assert.equal(topEp1Sub[0][1], 27);
  assert.equal(topEp1Sub[0][0].id, 3);
});

test("TsukihimeClient & ReleaseFilter accurately match relative episode_no and audiolangs for BLEACH The Calamity (id 9403)", () => {
  const varygEp10 = TsukihimeClient.toAnimeToshoItem({
    id: 28448,
    btih: "a5a98b0993a835a3aa87d1a4c5617fb63a622e35",
    name: "[VARYG] BLEACH Thousand-Year Blood War S01E50 1080p DSNP WEB-DL AAC2.0 H.264 MULTi (Bleach: Sennen Kessen-hen - Kashin-tan S04E10)",
    totalsize: 1384776242,
    filecount: 1,
    audiolangs: ["ja", "en", "de", "es", "fr", "pt"],
    sublangs: ["en", "de", "es", "fr", "pt"],
    episode_no: 10,
    group: { id: 12, name: "VARYG" },
  });

  const omarArabicDual = TsukihimeClient.toAnimeToshoItem({
    id: 28449,
    btih: "b5a98b0993a835a3aa87d1a4c5617fb63a622e36",
    name: "[Omar] Bleach Sennen Kessen-hen S01E50 1080p Shahid WEB-DL AAC2.0 H.264 DUAL.mkv",
    totalsize: 950000000,
    filecount: 1,
    audiolangs: ["ar", "ja"],
    sublangs: ["ar"],
    episode_no: 10,
    group: { id: 99, name: "Omar" },
  });

  assert.ok(varygEp10);
  assert.ok(omarArabicDual);

  // VARYG has ["ja", "en", ...] audio and ["en", ...] subs -> true Dual-Audio
  const parsedVaryg = ReleaseFilter.parseTitle(varygEp10.title, [], varygEp10);
  assert.equal(parsedVaryg.isDualAudio, true);
  assert.equal(parsedVaryg.isEnglishDub, true);
  assert.equal(parsedVaryg.isForeign, false);

  // Omar has ["ar", "ja"] audio and ["ar"] subs -> NOT English dub/dual-audio, marked foreign
  const parsedOmar = ReleaseFilter.parseTitle(omarArabicDual.title, [], omarArabicDual);
  assert.equal(parsedOmar.isDualAudio, false);
  assert.equal(parsedOmar.isEnglishDub, false);
  assert.equal(parsedOmar.isForeign, true);

  // Querying Episode 10 should select VARYG and reject Omar Arabic-only subs
  const topEp10 = ReleaseFilter.selectTopCandidates([omarArabicDual, varygEp10], 10, "all", {
    totalExpectedEps: 10,
    maxCandidates: 3,
  });
  assert.equal(topEp10.length, 1);
  assert.equal(topEp10[0][0].tsukihime_id, 28448);
});

test("Waterfall Tier 1 (h264_multi): If first 1080p H.264 group lacks 720p/480p, goes back and picks another H.264 group that HAS 720p and 480p", () => {
  const torrents = [
    // Group A (VARYG): Has 1080p H.264 with high seeders (300), but NO 720p or 480p
    {
      id: 10,
      title: "[VARYG] Dandadan - 04 (1080p WEB-DL H.264 AAC).mkv",
      seeders: 300,
      num_files: 1,
    },
    // Group B (SubsPlease): Has 1080p H.264 (90 seeders) AND also has 720p + 480p
    {
      id: 20,
      title: "[SubsPlease] Dandadan - 04 (1080p) [1111AAAA].mkv",
      seeders: 90,
      num_files: 1,
    },
    {
      id: 21,
      title: "[SubsPlease] Dandadan - 04 (720p) [2222BBBB].mkv",
      seeders: 45,
      num_files: 1,
    },
    {
      id: 22,
      title: "[SubsPlease] Dandadan - 04 (480p) [3333CCCC].mkv",
      seeders: 25,
      num_files: 1,
    },
    // Group C (EMBER): HEVC 1080p
    {
      id: 30,
      title: "[EMBER] Dandadan - 04 [1080p] [HEVC WEBRip 10bits].mkv",
      seeders: 400,
      num_files: 1,
    },
  ];

  const bundles = ReleaseFilter.selectTopCandidateBundles(torrents as any, 4, "sub", {
    knownTitles: ["Dandadan"],
    maxBundles: 5,
  });

  // #1 bundle must be SubsPlease (Tier 1: h264_multi) because it has 720p & 480p
  assert.equal(bundles[0].groupLower, "subsplease");
  assert.equal(bundles[0].selectionTier, "h264_multi");
  assert.equal(bundles[0].pipelineType, "vm_remux");
  assert.equal(bundles[0].isSolo, true);
  assert.equal(bundles[0].qualities["1080p"]?.item.id, 20);
  assert.equal(bundles[0].qualities["720p"]?.item.id, 21);
  assert.equal(bundles[0].qualities["480p"]?.item.id, 22);

  // #2 bundle must be VARYG (Tier 2: h264_single_1080p) with strictly 1 quality (1080p)
  assert.equal(bundles[1].groupLower, "varyg");
  assert.equal(bundles[1].selectionTier, "h264_single_1080p");
  assert.equal(bundles[1].pipelineType, "vm_remux");
  assert.deepEqual(Object.keys(bundles[1].qualities), ["1080p"]);

  // #3 bundle must be EMBER (Tier 3: hevc_av1_gpu) routed to Pipeline 2 (kaggle_gpu)
  assert.equal(bundles[2].groupLower, "ember");
  assert.equal(bundles[2].selectionTier, "hevc_av1_gpu");
  assert.equal(bundles[2].pipelineType, "kaggle_gpu");
});

test("Waterfall Tier 2 (h264_single_1080p): When no H.264 group has lower qualities, picks best 1080p H.264 and processes strictly 1 quality on VM Remux", () => {
  const torrents = [
    {
      id: 401,
      title: "[ToonsHub] Dandadan - 04 (1080p AMZN WEB-DL H.264 AAC).mkv",
      seeders: 85,
      num_files: 1,
    },
    {
      id: 402,
      title: "[Judas] Dandadan - S01E04 [1080p][HEVC x265 10bit].mkv",
      seeders: 220,
      num_files: 1,
    },
  ];

  const bundles = ReleaseFilter.selectTopCandidateBundles(torrents as any, 4, "sub", {
    knownTitles: ["Dandadan"],
    maxBundles: 3,
  });

  assert.equal(bundles[0].primaryEntry.item.id, 401);
  assert.equal(bundles[0].selectionTier, "h264_single_1080p");
  assert.equal(bundles[0].pipelineType, "vm_remux");
  assert.deepEqual(Object.keys(bundles[0].qualities), ["1080p"]);
});

test("Waterfall Tier 3 (hevc_av1_gpu): Falls back to HEVC/AV1 and routes to Kaggle GPU only when no viable H.264 release exists", () => {
  const hevcOnlyTorrents = [
    {
      id: 501,
      title: "[Judas] Dandadan - S01E04 [1080p][HEVC x265 10bit][Multi-Subs].mkv",
      seeders: 90,
      num_files: 1,
    },
    {
      id: 502,
      title: "[ASW] Dandadan - 04 [1080p HEVC x265 10Bit][AAC].mkv",
      seeders: 75,
      num_files: 1,
    },
  ];

  const bundles = ReleaseFilter.selectTopCandidateBundles(hevcOnlyTorrents as any, 4, "sub", {
    knownTitles: ["Dandadan"],
    maxBundles: 3,
  });

  assert.equal(bundles.length, 2);
  assert.equal(bundles[0].isH264, false);
  assert.equal(bundles[0].selectionTier, "hevc_av1_gpu");
  assert.equal(bundles[0].pipelineType, "kaggle_gpu");
  assert.equal(bundles[0].primaryEntry.quality, "1080p");
});

test("Strict Solo-Over-Batch Preference & Single-Episode Batch File Isolation (never downloads whole batch)", () => {
  const soloVsBatchTorrents = [
    // Multi-file batch torrent with huge seeders
    {
      id: 601,
      title: "[SubsPlease] Dandadan (01-12) (1080p) [Batch]",
      seeders: 500,
      num_files: 12,
    },
    // Monolithic 1-file batch archive (must be completely rejected!)
    {
      id: 602,
      title: "[BadPack] Dandadan Season 1 Complete Batch (01-12) (1080p).mkv",
      seeders: 900,
      num_files: 1,
    },
    // Solo single-episode release with moderate seeders
    {
      id: 603,
      title: "[Erai-raws] Dandadan - 04 [1080p H.264][Multiple Subtitle].mkv",
      seeders: 35,
      num_files: 1,
    },
  ];

  const bundles = ReleaseFilter.selectTopCandidateBundles(soloVsBatchTorrents as any, 4, "sub", {
    knownTitles: ["Dandadan"],
    maxBundles: 5,
  });

  // Monolithic 1-file batch (602) must be rejected completely
  assert.equal(bundles.some((b) => b.primaryEntry.item.id === 602), false);

  // Solo release (603) MUST rank #1 ahead of multi-file batch (601) despite 35 vs 500 seeders
  assert.equal(bundles[0].primaryEntry.item.id, 603);
  assert.equal(bundles[0].isSolo, true);

  // Multi-file batch (601) is kept only as a lower-priority fallback with isSolo = false
  assert.equal(bundles[1].primaryEntry.item.id, 601);
  assert.equal(bundles[1].isSolo, false);

  // Verify matchFilesToEpisodes isolates ONLY Episode 4 from a multi-file batch torrent
  const batchFiles = [
    { name: "Dandadan/[SubsPlease] Dandadan - 01 (1080p).mkv", length: 1_200_000_000 },
    { name: "Dandadan/[SubsPlease] Dandadan - 02 (1080p).mkv", length: 1_200_000_000 },
    { name: "Dandadan/[SubsPlease] Dandadan - 03 (1080p).mkv", length: 1_200_000_000 },
    { name: "Dandadan/[SubsPlease] Dandadan - 04 (1080p).mkv", length: 1_250_000_000 },
    { name: "Dandadan/[SubsPlease] Dandadan - 05 (1080p).mkv", length: 1_200_000_000 },
  ];

  const matched = ReleaseFilter.matchFilesToEpisodes(batchFiles, {
    targetEp: 4,
    effectiveEp: 4,
    knownTitles: ["Dandadan"],
  });
  assert.equal(matched.has(4), true);
  assert.equal(matched.get(4)?.[0], 3); // File index 3 is Episode 04

  // Verify monolithic 1-file batch torrent is rejected by matchFilesToEpisodes when targeting a single episode
  const monolithicBatchFile = [
    { name: "Dandadan Complete Season 1 (01-12).mkv", length: 14_000_000_000 },
  ];
  const rejectedMonolithic = ReleaseFilter.matchFilesToEpisodes(monolithicBatchFile, {
    targetEp: 4,
    effectiveEp: 4,
    knownTitles: ["Dandadan"],
  });
  assert.equal(rejectedMonolithic.size, 0);
});

test("High-concurrency Stage 1 discovery and 56 GB staging guardrails are configured", () => {
  assert.equal(KIRA_MAX_STAGING_BYTES, 56 * 1024 * 1024 * 1024);
  assert.equal(KIRA_DISCOVERY_CONCURRENCY, 16);
  assert.equal(KIRA_DISCOVERY_PER_ANIME_CONCURRENCY, 8);
  assert.equal(KIRA_VM_MAX_CONCURRENT_BATCHES, 2);
  assert.equal(KIRA_VM_FFMPEG_THREADS, 2);
});

test("Dead 0-seeder solo releases do not receive the +10000 solo priority bonus over seeded batch releases", () => {
  const torrents = [
    {
      id: 701,
      title: "[DeadGroup] Orange - 08 [1080p H.264 Dual Audio].mkv",
      seeders: 0,
      num_files: 1,
    },
    {
      id: 702,
      title: "[CRUCiBLE] Orange Season 1 (01-13) (BD 1080p H.264 Dual Audio)",
      seeders: 18,
      num_files: 13,
    },
  ];

  const bundles = ReleaseFilter.selectTopCandidateBundles(torrents as any, 8, "all", {
    knownTitles: ["Orange"],
    minSeeders: 0,
    maxBundles: 4,
  });

  // Because 701 has 0 seeders, seeded batch 702 (18 seeders) ranks ahead of dead 701
  assert.equal(bundles[0].primaryEntry.item.id, 702);
});

test("Pipeline 1 (vm_remux) 2-slot unbatched worker and Kaggle status normalization", async () => {
  const { PipelineEngineService } = await import("./service.js");
  const vm = new VideoEncodingManager();

  // Verify Pipeline 1 (vm_remux) jobs are classified accurately vs Pipeline 2 (kaggle_gpu)
  assert.equal(
    PipelineEngineService.isJobVmRemux({
      pipelineType: "vm_remux",
      metadata: { processingMode: "vm_remux" },
    }),
    true,
  );
  assert.equal(
    PipelineEngineService.isJobVmRemux({
      pipelineType: "kaggle_gpu",
      metadata: { processingMode: "kaggle_gpu" },
    }),
    false,
  );

  // Verify manual Tsukihime torrent bundle construction (e.g. #41031 DKB HEVC Dual-Audio)
  const manualBundle = PipelineEngineService.buildManualTsukihimeBundle({
    id: 41031,
    name: "[DKB] Tokyo Revengers: Santen Sensou-hen - S04E08 [1080p][HEVC x265 10bit][Dual-Audio][Multi-Subs][weekly]",
    btih: "3cffee3862053a9ee95159131fd2396a912da2b8",
    totalsize: 496117380,
    filecount: 1,
    audiolangs: ["ja", "en"],
    sublangs: ["en", "ja"],
    episode_no: 8,
    group: { id: 5, name: "DKB", is_fansub: 0 },
    trackers: [{ tier: 0, seeders: 70, leechers: 29, error: 0, url: "http://nyaa.tracker.wf:7777/announce" }],
  }, 8, ["Tokyo Revengers: Santen Sensou-hen"]);
  assert.equal(manualBundle.group, "DKB");
  assert.equal(manualBundle.isH264, false);
  assert.equal(manualBundle.isDualAudio, true);
  assert.equal(manualBundle.isEnglishDub, true);
  assert.equal(manualBundle.isSolo, true);
  assert.equal(manualBundle.pipelineType, "kaggle_gpu");
  assert.equal(manualBundle.selectionTier, "hevc_av1_gpu");
  assert.equal(manualBundle.primaryEntry.effectiveEp, 8);
  assert.equal(manualBundle.primaryEntry.item.seeders, 70);
  assert.equal(manualBundle.primaryEntry.item.tsukihime_id, 41031);

  // Verify VM Remux 2-at-a-time concurrency limit is 2
  assert.equal(KIRA_VM_MAX_CONCURRENT_BATCHES, 2);
  assert.equal(PipelineEngineService.getActiveVmRemuxCount(), 0);

  // Verify Kaggle status extraction handles nested objects, dotted enum strings, and gRPC prefix strings
  assert.equal(vm.extractCleanStatus({ status: "KernelWorkerStatus.COMPLETE" }), "complete");
  assert.equal(vm.extractCleanStatus({ status: "KERNEL_WORKER_STATUS_ERROR" }), "error");
  assert.equal(vm.extractCleanStatus({ status: "KERNEL_WORKER_STATUS_RUNNING" }), "running");
  assert.equal(vm.extractCleanStatus({ state: "DATASET_STATUS_READY" }), "ready");
});

test("PipelineEngineService.filterCandidateBundlesByPolicy skips incompatible anime under Pipeline 1 Only or Pipeline 2 Only", async () => {
  const { PipelineEngineService } = await import("./service.js");

  const mixedFeed = [
    {
      id: 801,
      title: "[SubsPlease] Solo Leveling - 01 (1080p) [1111AAAA].mkv",
      seeders: 120,
      num_files: 1,
    },
    {
      id: 802,
      title: "[Judas] Solo Leveling - S01E01 [1080p][HEVC x265 10bit].mkv",
      seeders: 150,
      num_files: 1,
    },
  ];

  const hevcOnlyFeed = [
    {
      id: 901,
      title: "[Judas] Frieren - S01E01 [1080p][HEVC x265 10bit].mkv",
      seeders: 200,
      num_files: 1,
    },
  ];

  const h264OnlyFeed = [
    {
      id: 902,
      title: "[SubsPlease] Frieren - 01 (1080p) [2222BBBB].mkv",
      seeders: 180,
      num_files: 1,
    },
  ];

  const mixedBundles = ReleaseFilter.selectTopCandidateBundles(mixedFeed as any, 1, "sub", {
    knownTitles: ["Solo Leveling"],
  });
  const hevcBundles = ReleaseFilter.selectTopCandidateBundles(hevcOnlyFeed as any, 1, "sub", {
    knownTitles: ["Frieren"],
  });
  const h264Bundles = ReleaseFilter.selectTopCandidateBundles(h264OnlyFeed as any, 1, "sub", {
    knownTitles: ["Frieren"],
  });

  // 1. Under Pipeline 1 Only (vm_remux_only), HEVC-only anime has 0 compatible bundles -> marked skipped
  const p1OnHevc = PipelineEngineService.filterCandidateBundlesByPolicy(
    hevcBundles,
    "vm_remux_only",
  );
  assert.equal(p1OnHevc.allowedBundles.length, 0);
  assert.equal(p1OnHevc.skippedReason?.includes("Pipeline 1 Only"), true);

  // 2. Under Pipeline 1 Only (vm_remux_only), mixed feed keeps only H.264 (vm_remux) bundles
  const p1OnMixed = PipelineEngineService.filterCandidateBundlesByPolicy(
    mixedBundles,
    "vm_remux_only",
  );
  assert.equal(p1OnMixed.allowedBundles.length, 1);
  assert.equal(p1OnMixed.allowedBundles[0].pipelineType, "vm_remux");
  assert.equal(p1OnMixed.skippedReason, null);

  // 3. Under Pipeline 2 Only (kaggle_gpu_only), H.264-only anime has 0 compatible bundles -> marked skipped
  const p2OnH264 = PipelineEngineService.filterCandidateBundlesByPolicy(
    h264Bundles,
    "kaggle_gpu_only",
  );
  assert.equal(p2OnH264.allowedBundles.length, 0);
  assert.equal(p2OnH264.skippedReason?.includes("Pipeline 2 Only"), true);

  // 4. Under Pipeline 2 Only (kaggle_gpu_only), HEVC-only anime (Pipeline 2 compatible) is allowed
  const p2OnHevc = PipelineEngineService.filterCandidateBundlesByPolicy(
    hevcBundles,
    "kaggle_gpu_only",
  );
  assert.equal(p2OnHevc.allowedBundles.length, 1);
  assert.equal(p2OnHevc.allowedBundles[0].pipelineType, "kaggle_gpu");
  assert.equal(p2OnHevc.skippedReason, null);

  // 5. Under Pipeline 2 Only (kaggle_gpu_only), mixed feed (which has H.264 Pipeline 1) is skipped unless forced to kaggle_gpu
  const p2OnMixedDefault = PipelineEngineService.filterCandidateBundlesByPolicy(
    mixedBundles,
    "kaggle_gpu_only",
  );
  assert.equal(p2OnMixedDefault.allowedBundles.length, 0);
  assert.equal(p2OnMixedDefault.skippedReason?.includes("Pipeline 2 Only"), true);

  const p2OnMixedForced = PipelineEngineService.filterCandidateBundlesByPolicy(
    mixedBundles,
    "kaggle_gpu_only",
    "kaggle_gpu",
  );
  assert.equal(p2OnMixedForced.allowedBundles.length, 1);
  assert.equal(p2OnMixedForced.allowedBundles[0].pipelineType, "kaggle_gpu");
  assert.equal(p2OnMixedForced.skippedReason, null);
});

test("PipelineEngineService protects active vm_remux and recent subs temp dirs from orphan classification", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { getKiraStagingDir } = await import("../config.js");
  const { PipelineEngineService } = await import("./service.js");

  const stagingDir = getKiraStagingDir();
  fs.mkdirSync(stagingDir, { recursive: true });

  const activeRemuxId = 999991;
  const activeRemuxDir = path.join(stagingDir, `vm_remux_${activeRemuxId}_test123`);
  const recentSubsDir = path.join(stagingDir, "subs_abcdef123456");
  const staleSubsDir = path.join(stagingDir, "subs_001122334455");
  const orphanFile = path.join(stagingDir, "job_999992_ep1_1080p_deadbeef.mkv");

  const activeRemuxSet = (PipelineEngineService as any).activeVmRemuxJobIds as Set<number>;
  const activeDiscoverSet = (PipelineEngineService as any).activeDiscoveringJobIds as Set<number>;

  try {
    fs.mkdirSync(activeRemuxDir, { recursive: true });
    fs.mkdirSync(recentSubsDir, { recursive: true });
    fs.mkdirSync(staleSubsDir, { recursive: true });
    fs.writeFileSync(orphanFile, "test");

    // Make staleSubsDir older than 15 minutes
    const oldTime = new Date(Date.now() - 20 * 60 * 1000);
    fs.utimesSync(staleSubsDir, oldTime, oldTime);

    activeRemuxSet.add(activeRemuxId);
    activeDiscoverSet.add(activeRemuxId);
    assert.equal(PipelineEngineService.isJobDiscoveringInProcess(activeRemuxId), true);
    assert.equal(PipelineEngineService.isJobDiscoveringInProcess(999992), false);

    activeDiscoverSet.delete(activeRemuxId);

    const report = await PipelineEngineService.inspectStagedFilesOnDisk();
    const byName = new Map(report.files.map((f) => [f.filename, f]));

    assert.equal(byName.get(`vm_remux_${activeRemuxId}_test123`)?.isOrphan, false);
    assert.equal(byName.get("subs_abcdef123456")?.isOrphan, false);
    assert.equal(byName.get("subs_001122334455")?.isOrphan, true);
    assert.equal(byName.get("job_999992_ep1_1080p_deadbeef.mkv")?.isOrphan, true);
  } finally {
    activeRemuxSet.delete(activeRemuxId);
    activeDiscoverSet.delete(activeRemuxId);
    fs.rmSync(activeRemuxDir, { recursive: true, force: true });
    fs.rmSync(recentSubsDir, { recursive: true, force: true });
    fs.rmSync(staleSubsDir, { recursive: true, force: true });
    fs.rmSync(orphanFile, { force: true });
  }
});

test("ReleaseFilter parses titles containing 'Special' / Season formats and ranks Tsukihime #9827 Dub & Dual-Audio candidates accurately", () => {
  const knownTitles = [
    "Kikansha no Mahou wa Tokubetsu desu 2nd Season",
    "A Returner's Magic Should be Special Season 2",
  ];

  const entries = [
    {
      id: 39289,
      state: "completed",
      name: "[Judas] Kikansha no Mahou wa Tokubetsu desu (A Returner's Magic Should Be Special) - S02E06 [1080p][HEVC x265 10bit][Dual-Audio][Multi-Subs] (Weekly)",
      btih: "42c8cb015fc78b4179c95e03e80619b123fdc520",
      totalsize: 453746976,
      filecount: 1,
      audiolangs: ["ja", "en"],
      sublangs: ["en"],
      episode_no: null,
      group: { id: 8, name: "Judas", is_fansub: 0 },
    },
    {
      id: 36488,
      state: "completed",
      name: "[VARYG] A Returners Magic Should Be Special S02E16 1080p CR WEB-DL DUAL AAC2.0 H.264 (Kikansha no Mahou wa Tokubetsu desu 2nd Season, Multi-Subs)",
      btih: "fed66e3d60abf8fbe4c5a60d1824ec10bd92ea52",
      totalsize: 1510165811,
      filecount: 1,
      audiolangs: ["ja", "en"],
      sublangs: ["en"],
      episode_no: 16,
      group: { id: 7, name: "VARYG", is_fansub: 0 },
    },
    {
      id: 36487,
      state: "completed",
      name: "[Yameii] A Returner's Magic Should Be Special - S02E04 [English Dub] [CR WEB-DL 720p H264 AAC] [9A697681] (Kikansha no Mahou wa Tokubetsu Desu Season 2 | S2)",
      btih: "431f908fe3682714d40ab026e2d6483172fa3e19",
      totalsize: 740221065,
      filecount: 1,
      audiolangs: ["en-US"],
      sublangs: ["en-US"],
      episode_no: 4,
      group: { id: 12, name: "Yameii", is_fansub: 0 },
    },
    {
      id: 36485,
      state: "completed",
      name: "[AnoZu] A Returner's Magic Should Be Special S02E04 1080p CR WEB-DL Dual-Audio DDP 2.0 H.264 | Kikansha no Mahou wa Tokubetsu desu 2nd Season",
      btih: "bd68a811ea166b96d859652a38d3c98619197f9d",
      totalsize: 1516741132,
      filecount: 1,
      audiolangs: ["ja-JP", "en-US"],
      sublangs: ["en-US"],
      episode_no: 4,
      group: { id: 139, name: "AnoZu", is_fansub: 0 },
    },
    {
      id: 36484,
      state: "completed",
      name: "[Yameii] A Returner's Magic Should Be Special - S02E04 [English Dub] [CR WEB-DL 1080p H264 AAC] [3D5FF516] (Kikansha no Mahou wa Tokubetsu Desu Season 2 | S2)",
      btih: "f0a8fd0b66ed4a9def989d1461a2b2e4dee837fa",
      totalsize: 1448913961,
      filecount: 1,
      audiolangs: ["en-US"],
      sublangs: ["en-US"],
      episode_no: 4,
      group: { id: 12, name: "Yameii", is_fansub: 0 },
    },
    {
      id: 36479,
      state: "completed",
      name: "[ToonsHub] A Returners Magic Should Be Special S02E04 1080p CR WEB-DL DUAL AAC2.0 H.264 (Dual-Audio, Multi-Subs)",
      btih: "1df430df31bebf399af6a6d6da605aabdeb57d20",
      totalsize: 1505441656,
      filecount: 1,
      audiolangs: ["ja", "en"],
      sublangs: ["en"],
      episode_no: 4,
      group: { id: 1, name: "ToonsHub", is_fansub: 0 },
    },
    {
      id: 36482,
      state: "completed",
      name: "[SubsPlease] Kikansha no Mahou wa Tokubetsu desu - 16 (1080p) [7579A878].mkv",
      btih: "f8b0c15d494091c08a378034bcdcf81dd524846c",
      totalsize: 1443813912,
      filecount: 1,
      audiolangs: ["ja"],
      sublangs: ["en"],
      episode_no: 4,
      group: { id: 10, name: "SubsPlease", is_fansub: 0 },
    },
    {
      id: 36481,
      state: "completed",
      name: "[SubsPlease] Kikansha no Mahou wa Tokubetsu desu - 16 (720p) [76DADA99].mkv",
      btih: "34f25684c085a137799ace4b481e8ec24dd807e2",
      totalsize: 735165017,
      filecount: 1,
      audiolangs: ["ja"],
      sublangs: ["en"],
      episode_no: 4,
      group: { id: 10, name: "SubsPlease", is_fansub: 0 },
    },
    {
      id: 36480,
      state: "completed",
      name: "[SubsPlease] Kikansha no Mahou wa Tokubetsu desu - 16 (480p) [C655D733].mkv",
      btih: "91847b598f17f0d38427746a89388de635e845f3",
      totalsize: 382982256,
      filecount: 1,
      audiolangs: ["ja"],
      sublangs: ["en"],
      episode_no: 4,
      group: { id: 10, name: "SubsPlease", is_fansub: 0 },
    },
    {
      id: 36477,
      state: "completed",
      name: "[Erai-raws] Kikansha no Mahou wa Tokubetsu desu 2nd Season - 04 [720p CR WEB-DL AVC AAC][MultiSub][C291E5DB]",
      btih: "502ff9bbcbe5d8b133ac275aa8c3f5a9d51eeded",
      totalsize: 426597660,
      filecount: 1,
      audiolangs: ["ja"],
      sublangs: ["en"],
      episode_no: 4,
      group: { id: 3, name: "Erai-raws", is_fansub: 0 },
    },
  ];

  const items = entries.map((e) => TsukihimeClient.toAnimeToshoItem(e));
  for (const item of items) {
    const parsed = ReleaseFilter.parseTitle(item.title, knownTitles, item);
    assert.equal(parsed.isBonusOrExtra, false, `Unexpected isBonusOrExtra=true for ${item.title}`);
  }

  // Dub-only target for Ep 4 should select Yameii (h264_multi), ToonsHub, AnoZu, and VARYG (via +12 offset -> effectiveEp 16)
  const dubBundles = ReleaseFilter.selectTopCandidateBundles(items, 4, "dub", {
    knownTitles,
    totalExpectedEps: 12,
    maxBundles: 10,
  });
  assert.equal(dubBundles.length, 4);
  assert.equal(dubBundles[0].groupLower, "yameii");
  assert.equal(dubBundles[0].selectionTier, "h264_multi");
  assert.ok(dubBundles[0].qualities["1080p"]);
  assert.ok(dubBundles[0].qualities["720p"]);

  const dubGroups = new Map(dubBundles.map((b) => [b.groupLower, b]));
  assert.equal(dubGroups.get("toonshub")?.selectionTier, "h264_single_1080p");
  assert.equal(dubGroups.get("anozu")?.selectionTier, "h264_single_1080p");
  assert.equal(dubGroups.get("varyg")?.selectionTier, "h264_single_1080p");
  assert.equal(dubGroups.get("varyg")?.primaryEntry.effectiveEp, 16);

  // Sub+Dub ("all") target for Ep 4 should rank Dual-Audio H.264 ahead of Sub-only (SubsPlease) and Dub-only (Yameii)
  const allBundles = ReleaseFilter.selectTopCandidateBundles(items, 4, "all", {
    knownTitles,
    totalExpectedEps: 12,
    maxBundles: 10,
  });
  assert.equal(allBundles[0].isDualAudio, true);
  assert.equal(allBundles[0].isH264, true);
  const subsPleaseIdx = allBundles.findIndex((b) => b.groupLower === "subsplease");
  const yameiiIdx = allBundles.findIndex((b) => b.groupLower === "yameii");
  assert.equal(subsPleaseIdx > 0, true);
  assert.equal(yameiiIdx > subsPleaseIdx, true);

  // Season/S2 episode formats should not misparse as [2, 4] ranges or season batches
  const seasonDashParsed = ReleaseFilter.parseTitle(
    "[Group] Anime Title Season 2 - 04 [English Dub] [1080p]",
    ["Anime Title"],
  );
  assert.equal(seasonDashParsed.singleEp, 4);
  assert.equal(seasonDashParsed.epRange, null);
  assert.equal(seasonDashParsed.isBatch, false);
  assert.equal(seasonDashParsed.isSeasonBatch, false);

  const s2DashParsed = ReleaseFilter.parseTitle(
    "[Group] Anime Title S2 - 04 [English Dub] [1080p]",
    ["Anime Title"],
  );
  assert.equal(s2DashParsed.singleEp, 4);
  assert.equal(s2DashParsed.epRange, null);
  assert.equal(s2DashParsed.isBatch, false);
  assert.equal(s2DashParsed.isSeasonBatch, false);

  // Single-track English dub audio mapping
  const vm = new VideoEncodingManager();
  const dubOnlyProbe: MkvStreamProbe = {
    video: [{}],
    audio: [{}],
    subtitles: [],
    isDualAudio: false,
    classifiedAudio: [],
    japaneseStreamIndex: 0,
    englishStreamIndex: 0,
  };
  assert.deepEqual(vm.determineTracksToEncode(dubOnlyProbe, "all"), [["dub", 0]]);
  assert.deepEqual(vm.determineTracksToEncode(dubOnlyProbe, "dub"), [["dub", 0]]);
});



