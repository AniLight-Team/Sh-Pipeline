import fs from "fs";
import path from "path";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "child_process";
import { promisify } from "util";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import type {
  R2SubtitleRecord,
  PipelineSubtitleTrack,
} from "./types.js";
import {
  CAPTIONS_STORAGE_DRIVER,
  CAPTIONS_STORAGE_DIR,
  CAPTIONS_R2_ACCOUNT_ID,
  CAPTIONS_R2_ACCESS_KEY_ID,
  CAPTIONS_R2_SECRET_ACCESS_KEY,
  CAPTIONS_R2_BUCKET_NAME,
  DEFAULT_SUBTITLE_PUBLIC_BASE,
  BITMAP_SUBTITLE_CODECS,
} from "../config.js";
import { log } from "../utils/logger.js";

const execFileAsync = promisify(execFile);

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

export interface ExtractedSubtitleTrack {
  language: string;
  baseLanguage: string;
  role: "dialogue" | "signs" | "sdh";
  label: string;
  filePath: string;
  isDefaultSub: boolean;
  isDefaultDub: boolean;
  cueCount?: number;
}

export interface VttLanguageAnalysis {
  cueCount: number;
  wordCount: number;
  detectedLanguage: string | null;
  looksEnglish: boolean;
  clearlyNonEnglish: boolean;
}

export interface MkvStreamProbe {
  video: any[];
  audio: any[];
  subtitles: any[];
  isDualAudio: boolean;
  classifiedAudio: ClassifiedAudioTrack[];
  japaneseStreamIndex: number | null;
  englishStreamIndex: number | null;
  videoCodec: string;
  pixelFormat: string;
  width: number;
  height: number;
  durationSeconds?: number;
  isBrowserCompatibleH264: boolean;
}

export function inspectMkvStreamsSync(filepath: string): Promise<MkvStreamProbe> {
  return new Promise((resolve, reject) => {
    execFile(
      "ffprobe",
      ["-v", "quiet", "-print_format", "json", "-show_streams", "-show_format", filepath],
      { timeout: 30_000 },
      (err, stdout, stderr) => {
        if (err) {
          return reject(new Error(`Failed to probe media streams for ${filepath}: ${stderr || err.message}`));
        }
        try {
          const data = JSON.parse(stdout);
          const streams = data.streams || [];

          const videoStreams = streams.filter(
            (s: any) =>
              s.codec_type === "video" &&
              !s.disposition?.attached_pic,
          );
          const audioStreams = streams.filter((s: any) => s.codec_type === "audio");
          const subtitleStreams = streams.filter((s: any) => s.codec_type === "subtitle");

          const primaryVideo = (videoStreams.length > 0
            ? videoStreams
            : streams.filter((s: any) => s.codec_type === "video"))[0] || {};
          const videoCodec = String(primaryVideo.codec_name || "h264").trim().toLowerCase();
          const pixelFormat = String(primaryVideo.pix_fmt || "yuv420p").trim().toLowerCase();
          const width = parseInt(String(primaryVideo.width || "1920"), 10) || 1920;
          const height = parseInt(String(primaryVideo.height || "1080"), 10) || 1080;
          const isHighBit = pixelFormat.includes("10") || pixelFormat.includes("12");
          const isBrowserCompatibleH264 =
            (videoCodec === "h264" || videoCodec === "avc" || videoCodec === "avc1") && !isHighBit;

          const classifiedAudio: ClassifiedAudioTrack[] = [];
          const originalCandidates: number[] = [];
          const englishCandidates: number[] = [];

          const ORIGINAL_LANGS = new Set([
            "jpn", "ja", "japanese", "zho", "chi", "cmn", "zh", "chinese", "kor", "ko", "korean",
          ]);
          const ENGLISH_LANGS = new Set(["eng", "en", "english"]);
          const COMMENTARY_KEYWORDS = ["commentary", "cast", "staff", "director", "audio description"];

          for (let idx = 0; idx < audioStreams.length; idx++) {
            const a = audioStreams[idx];
            const tags = a.tags || {};
            const lang = (tags.language || "und").trim().toLowerCase().replaceAll("_", "-");
            const title = (tags.title || "").trim().toLowerCase();
            const disposition = a.disposition || {};

            const isCommentary =
              Boolean(disposition.comment) ||
              Boolean(disposition.visual_impaired) ||
              COMMENTARY_KEYWORDS.some((kw) => title.includes(kw));

            const info: ClassifiedAudioTrack = {
              streamIndex: a.index ?? idx,
              audioIndex: idx,
              language: lang,
              title,
              channels: parseInt(a.channels || "2", 10),
              codec: (a.codec_name || "").toLowerCase(),
              isCommentary,
              isDefault: Boolean(disposition.default),
            };
            classifiedAudio.push(info);

            if (isCommentary) continue;

            if (
              ORIGINAL_LANGS.has(lang) ||
              lang.startsWith("ja-") ||
              lang.startsWith("zh-") ||
              lang.startsWith("ko-") ||
              (lang === "und" && /\b(?:japanese|jpn|original|mandarin|korean)\b/.test(title))
            ) {
              originalCandidates.push(idx);
            } else if (
              ENGLISH_LANGS.has(lang) ||
              lang.startsWith("en-") ||
              (lang === "und" && /\b(?:english|eng)\b/.test(title))
            ) {
              englishCandidates.push(idx);
            }
          }

          const englishStreamIdx = englishCandidates[0] ?? null;
          const mainAudio = classifiedAudio.filter(track => !track.isCommentary);
          const FOREIGN_AUDIO_TITLE_RE =
            /\b(?:french|fran[cç]ais|vf|vff|vfq|spanish|espa[nñ]ol|castellano|latino|german|deutsch|italian|italiano|russian|arabic|portuguese|polish|turkish|hindi|indonesian|thai|vietnamese)\b/i;
          const untaggedOriginal =
            englishStreamIdx === null &&
            mainAudio.length === 1 &&
            ["und", ""].includes(mainAudio[0].language) &&
            !FOREIGN_AUDIO_TITLE_RE.test(mainAudio[0].title)
              ? mainAudio[0].audioIndex
              : null;
          const japaneseStreamIdx = originalCandidates[0] ?? untaggedOriginal;
          const isDual = japaneseStreamIdx !== null && englishStreamIdx !== null;

          resolve({
            video: videoStreams.length > 0 ? videoStreams : streams.filter((s: any) => s.codec_type === "video"),
            audio: audioStreams,
            subtitles: subtitleStreams,
            isDualAudio: isDual,
            classifiedAudio,
            japaneseStreamIndex: japaneseStreamIdx,
            englishStreamIndex: englishStreamIdx,
            videoCodec,
            pixelFormat,
            width,
            height,
            durationSeconds: Number(data.format?.duration) || undefined,
            isBrowserCompatibleH264,
          });
        } catch (parseErr) {
          reject(parseErr);
        }
      },
    );
  });
}

export function resolveSafeLocalCaptionPath(rootDir: string, relKey: string): string {
  const baseDir = path.resolve(rootDir);
  const normalized = relKey.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.endsWith("/") || normalized.includes("\0")) {
    throw new Error(`Invalid caption key: ${relKey}`);
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === ".." || seg.includes(":"))) {
    throw new Error(`Unsafe caption key segment in: ${relKey}`);
  }
  const targetPath = path.resolve(baseDir, ...segments);
  if (!targetPath.startsWith(baseDir + path.sep)) {
    throw new Error(`Path traversal rejected for caption key: ${relKey}`);
  }
  return targetPath;
}

export class SubtitleManager {
  private s3Client: S3Client | null = null;
  private bucket: string;
  private driver: "local" | "r2";
  private localDir: string;

  constructor(options?: { driver?: "local" | "r2"; localDir?: string }) {
    this.driver = options?.driver ?? CAPTIONS_STORAGE_DRIVER;
    this.localDir = options?.localDir ?? CAPTIONS_STORAGE_DIR;
    this.bucket = CAPTIONS_R2_BUCKET_NAME;
    if (
      this.driver === "r2" &&
      CAPTIONS_R2_ACCOUNT_ID &&
      CAPTIONS_R2_ACCESS_KEY_ID &&
      CAPTIONS_R2_SECRET_ACCESS_KEY
    ) {
      this.s3Client = new S3Client({
        region: "auto",
        endpoint: `https://${CAPTIONS_R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
        credentials: {
          accessKeyId: CAPTIONS_R2_ACCESS_KEY_ID,
          secretAccessKey: CAPTIONS_R2_SECRET_ACCESS_KEY,
        },
      });
    }
  }

  private static readonly STOPWORDS_BY_LANG: Record<string, Set<string>> = {
    en: new Set([
      "the", "you", "that", "this", "what", "have", "with", "are", "not", "was",
      "but", "they", "from", "your", "just", "don't", "it's", "i'm", "we're", "you're",
      "they're", "didn't", "won't", "can't", "isn't", "wasn't", "there", "here", "will",
      "would", "could", "should", "about", "know", "right", "going", "think", "really",
      "why", "who", "how", "when", "where", "because", "something", "nothing", "everything",
      "yeah", "okay", "wait", "let's", "we", "our", "his", "her", "she", "him", "them",
      "their", "been", "were", "does", "did", "out", "into", "over", "after", "before",
    ]),
    fr: new Set([
      "les", "des", "une", "est", "que", "qui", "pas", "vous", "nous", "dans",
      "pour", "mais", "avec", "tout", "plus", "suis", "sont", "fait", "comme", "cette",
      "être", "avoir", "faire", "bien", "très", "c'est", "qu'il", "n'est", "j'ai", "d'un",
      "l'ai", "qu'on", "ça", "où", "même", "aussi", "peux", "veux", "vais", "alors",
      "encore", "rien", "toujours", "jamais", "pourquoi", "quoi", "merci", "oui", "mon",
      "ton", "son", "mes", "tes", "ses", "aux", "elle", "ils", "elles", "moi", "toi", "lui",
    ]),
    es: new Set([
      "los", "las", "una", "por", "con", "para", "pero", "como", "más", "está",
      "estoy", "esto", "esta", "eso", "muy", "bien", "aquí", "todo", "nada", "algo",
      "ahora", "porque", "qué", "cómo", "quién", "dónde", "cuándo", "soy", "eres", "son",
      "tengo", "quiero", "puedo", "hacer", "también", "siempre", "nunca", "entonces",
      "bueno", "hola", "gracias", "nos", "sus", "mis", "tus", "ella", "ellos", "estás",
    ]),
    de: new Set([
      "ich", "nicht", "das", "und", "ist", "sie", "wir", "ein", "eine", "der",
      "die", "den", "dem", "des", "auf", "mit", "für", "aber", "was", "wie",
      "noch", "auch", "nur", "hier", "dann", "wenn", "schon", "kann", "muss", "bin",
      "bist", "sind", "habe", "hast", "haben", "wird", "mich", "dich", "sich", "uns",
      "euch", "mir", "dir", "ihm", "ihr", "mein", "dein", "sein", "doch", "nein",
      "gut", "sehr", "immer", "nichts", "etwas", "warum", "dieser", "diese",
    ]),
    it: new Set([
      "che", "non", "per", "una", "con", "sono", "come", "della", "delle", "degli",
      "questo", "questa", "quello", "quella", "tutto", "tutti", "anche", "molto", "bene",
      "qui", "ora", "perché", "cosa", "chi", "dove", "quando", "posso", "voglio", "fare",
      "stato", "sei", "siamo", "hanno", "abbiamo", "mio", "tuo", "suo", "nostro", "vostro",
      "loro", "sempre", "mai", "niente", "qualcosa", "allora", "grazie", "ciao", "sì",
    ]),
    pt: new Set([
      "não", "uma", "para", "com", "por", "mais", "como", "mas", "isso", "isto",
      "está", "estou", "você", "vocês", "nós", "eles", "elas", "meu", "minha", "seu",
      "sua", "muito", "bem", "aqui", "agora", "tudo", "nada", "algo", "porque", "quem",
      "onde", "quando", "sou", "são", "tenho", "quero", "posso", "fazer", "também",
      "sempre", "nunca", "então", "obrigado", "sim", "ele", "ela", "dos", "das",
    ]),
    pl: new Set([
      "nie", "się", "jest", "tak", "jak", "ale", "czy", "coś", "nic", "już",
      "tylko", "tutaj", "teraz", "będzie", "może", "wszystko", "bardzo", "dobrze",
      "dlaczego", "gdzie", "kiedy", "kto", "jestem", "jesteś", "mnie", "ciebie",
      "niego", "jego", "tego", "żeby", "przez", "przed", "nawet", "jeszcze", "zawsze",
      "nigdy", "dziękuję", "przepraszam", "możesz", "chcę",
    ]),
    id: new Set([
      "yang", "tidak", "aku", "kamu", "kau", "ini", "itu", "dan", "dengan", "untuk",
      "dari", "akan", "bisa", "sudah", "belum", "saja", "kalau", "karena", "tapi",
      "juga", "mereka", "kami", "kita", "dia", "saya", "anda", "apa", "siapa",
      "dimana", "kapan", "kenapa", "bagaimana", "semua", "hanya", "harus", "mau",
      "ingin", "tahu", "terima", "kasih", "baik", "jangan", "bukan", "masih", "lagi",
    ]),
    tr: new Set([
      "bir", "ben", "sen", "ama", "için", "ile", "çok", "daha", "var", "yok",
      "değil", "gibi", "kadar", "sonra", "önce", "şimdi", "burada", "neden", "nasıl",
      "kim", "nerede", "zaman", "evet", "hayır", "tamam", "teşekkür", "lütfen",
      "benim", "senin", "onun", "bizim", "sizin", "onların", "şey", "hiç", "bunu",
    ]),
    vi: new Set([
      "không", "của", "này", "được", "một", "những", "người", "trong", "với", "cho",
      "cũng", "nhưng", "rất", "đang", "đã", "sẽ", "tôi", "bạn", "anh", "chị",
      "cậu", "tớ", "họ", "chúng", "gì", "sao", "nào", "đâu", "khi", "tại",
      "vì", "nếu", "thì", "phải", "muốn", "biết", "làm", "nói", "cảm", "ơn",
    ]),
    nl: new Set([
      "niet", "het", "een", "dat", "van", "voor", "met", "zijn", "maar", "ook",
      "nog", "wel", "naar", "bij", "aan", "uit", "wat", "wie", "waar", "wanneer",
      "waarom", "hoe", "ik", "jij", "hij", "zij", "wij", "jullie", "mijn", "jouw",
      "onze", "deze", "die", "dit", "alles", "niets", "iets", "altijd", "nooit",
      "hier", "daar", "omdat", "goed", "heel",
    ]),
  };

  public static isEnglishLanguageCode(lang: string | null | undefined): boolean {
    const normalized = String(lang || "").trim().toLowerCase().replaceAll("_", "-");
    if (!normalized) return false;
    return (
      normalized === "en" ||
      normalized === "eng" ||
      normalized === "english" ||
      normalized.startsWith("en-") ||
      normalized.startsWith("eng-")
    );
  }

  public static inferLanguageFromTitle(rawTitle: string | null | undefined): string | null {
    const title = String(rawTitle || "").trim();
    if (!title) return null;

    const matchers: [string, RegExp][] = [
      ["en", /\b(?:english|eng|en-us|en-gb|american|british)\b/i],
      ["fr", /\b(?:french|fran[cç]ais|vostfr|vostf|subfrench|truefrench|vf|vff|vfq)\b/i],
      ["es", /\b(?:spanish|espa[nñ]ol|castellano|latino|es-419|es-es|sub\s*esp)\b/i],
      ["de", /\b(?:german|deutsch|ger|deu)\b/i],
      ["it", /\b(?:italian|italiano|ita)\b/i],
      ["pt", /\b(?:portuguese|portugu[eê]s|pt-br|brazilian|brasileiro)\b/i],
      ["ru", /\b(?:russian|русский|rus)\b/i],
      ["pl", /\b(?:polish|polski|napisy)\b/i],
      ["ar", /\b(?:arabic|ara)\b|العربية/i],
      ["tr", /\b(?:turkish|t[üu]rk[çc]e)\b/i],
      ["id", /\b(?:indonesian|bahasa\s+indonesia)\b/i],
      ["vi", /\b(?:vietnamese|ti[ếe]ng\s+vi[ệe]t)\b/i],
      ["th", /\bthai\b|ไทย/i],
      ["ja", /\b(?:japanese|jpn)\b|日本語/i],
      ["zh", /\b(?:chinese|mandarin|cantonese|chs|cht)\b|中文|简体|繁体/i],
      ["ko", /\b(?:korean|hangul)\b|한국어/i],
      ["nl", /\b(?:dutch|nederlands)\b/i],
      ["hi", /\bhindi\b|हिन्दी/i],
    ];

    const matched: string[] = [];
    for (const [code, rx] of matchers) {
      if (rx.test(title)) matched.push(code);
    }
    if (matched.length === 1) return matched[0];
    return null;
  }

  public static normalizeLangCode(rawLang: string, idx: number, rawTitle?: string): string {
    const raw = (rawLang || "").trim().toLowerCase().replaceAll("_", "-");
    const isUnknownTag = !raw || raw === "und" || raw === "unk" || raw === "mis" || raw === "zxx" || /^sub\d+$/.test(raw);
    if (isUnknownTag) {
      const fromTitle = this.inferLanguageFromTitle(rawTitle);
      if (fromTitle) return fromTitle;
      return raw || `sub${idx}`;
    }

    const mapping: Record<string, string> = {
      eng: "en", en: "en", english: "en",
      jpn: "ja", ja: "ja", japanese: "ja",
      spa: "es", es: "es", spanish: "es",
      fre: "fr", fra: "fr", fr: "fr", french: "fr",
      ger: "de", deu: "de", de: "de", german: "de",
      ita: "it", it: "it", italian: "it",
      por: "pt", pt: "pt", portuguese: "pt", "pt-br": "pt-br", "pt-pt": "pt-pt",
      rus: "ru", ru: "ru", russian: "ru",
      ara: "ar", ar: "ar", arabic: "ar",
      chi: "zh", zho: "zh", zh: "zh", chinese: "zh",
      kor: "ko", ko: "ko", korean: "ko",
      ind: "id", id: "id", indonesian: "id",
      tha: "th", th: "th", thai: "th",
      vie: "vi", vi: "vi", vietnamese: "vi",
      pol: "pl", pl: "pl", polish: "pl",
      tur: "tr", tr: "tr", turkish: "tr",
      dut: "nl", nld: "nl", nl: "nl", dutch: "nl",
      msa: "ms", may: "ms", ms: "ms",
      fil: "tl", tgl: "tl", tl: "tl",
      hin: "hi", hi: "hi", hindi: "hi",
      ukr: "uk", uk: "uk",
      heb: "he", he: "he",
      gre: "el", ell: "el", el: "el",
      cze: "cs", ces: "cs", cs: "cs",
      hun: "hu", hu: "hu",
      rum: "ro", ron: "ro", ro: "ro",
      swe: "sv", sv: "sv",
      fin: "fi", fi: "fi",
      nor: "no", nob: "no", nb: "no", no: "no",
      dan: "da", da: "da",
    };

    if (mapping[raw]) return mapping[raw];
    // Collapse regional English (en-us, en-gb, eng-us, etc.) to canonical "en"
    if (/^eng?(?:-[a-z]{2,3})?$/.test(raw)) return "en";
    // Collapse regional single-variant codes (fr-fr -> fr, de-de -> de, ar-sa -> ar, ru-ru -> ru, etc.)
    const regionalMatch = raw.match(/^(fr|de|it|ru|ar|pl|ja|ko|tr|nl|id|th|vi|hi)-[a-z0-9]{2,4}$/);
    if (regionalMatch) return regionalMatch[1];

    return raw;
  }

  public static analyzeVttLanguage(vttContent: string): VttLanguageAnalysis {
    const lines = vttContent.split(/\r?\n/);
    let cueCount = 0;
    const textLines: string[] = [];
    let inIgnoredBlock = false;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        inIgnoredBlock = false;
        continue;
      }
      if (/^(?:WEBVTT|NOTE|STYLE|REGION)\b/i.test(line)) {
        inIgnoredBlock = !/^WEBVTT\b/i.test(line);
        continue;
      }
      if (inIgnoredBlock) continue;
      if (line.includes(" --> ")) {
        cueCount++;
        continue;
      }
      if (/^\d+$/.test(line)) continue;

      const cleaned = line
        .replace(/\{[^}]*\}/g, " ")
        .replace(/<[^>]*>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .trim();
      if (cleaned) textLines.push(cleaned);
    }

    const joined = textLines.join(" ");
    const latinLetters = (joined.match(/\p{Script=Latin}/gu) || []).length;
    const scriptCounts: Record<string, number> = {
      ru: (joined.match(/\p{Script=Cyrillic}/gu) || []).length,
      ar: (joined.match(/\p{Script=Arabic}/gu) || []).length,
      ja: (joined.match(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu) || []).length,
      zh: (joined.match(/\p{Script=Han}/gu) || []).length,
      ko: (joined.match(/\p{Script=Hangul}/gu) || []).length,
      th: (joined.match(/\p{Script=Thai}/gu) || []).length,
      hi: (joined.match(/\p{Script=Devanagari}/gu) || []).length,
      he: (joined.match(/\p{Script=Hebrew}/gu) || []).length,
      el: (joined.match(/\p{Script=Greek}/gu) || []).length,
    };
    const nonLatinLetters = Object.values(scriptCounts).reduce((a, b) => a + b, 0);
    const totalLetters = latinLetters + nonLatinLetters;
    const nonLatinRatio = totalLetters > 0 ? nonLatinLetters / totalLetters : 0;

    let dominantNonLatinLang: string | null = null;
    if (nonLatinLetters >= 20 && nonLatinRatio >= 0.35) {
      if (scriptCounts.ja >= 10) {
        dominantNonLatinLang = "ja";
      } else {
        const sortedScripts = Object.entries(scriptCounts).sort((a, b) => b[1] - a[1]);
        if (sortedScripts[0][1] >= 15) dominantNonLatinLang = sortedScripts[0][0];
      }
    }

    const words = (joined.toLowerCase().match(/[\p{Script=Latin}]+(?:['’][\p{Script=Latin}]+)*/gu) || [])
      .map((w) => w.replace(/’/g, "'"));
    const wordCount = words.length;

    const hits: Record<string, number> = {};
    for (const lang of Object.keys(this.STOPWORDS_BY_LANG)) hits[lang] = 0;
    for (const word of words) {
      for (const [lang, set] of Object.entries(this.STOPWORDS_BY_LANG)) {
        if (set.has(word)) hits[lang]++;
      }
    }

    const englishHits = hits.en || 0;
    let bestForeignLang: string | null = null;
    let bestForeignHits = 0;
    for (const [lang, count] of Object.entries(hits)) {
      if (lang === "en") continue;
      if (count > bestForeignHits) {
        bestForeignHits = count;
        bestForeignLang = lang;
      }
    }

    const clearlyNonEnglish =
      (totalLetters >= 30 && nonLatinRatio >= 0.35) ||
      (wordCount >= 25 &&
        bestForeignHits >= 8 &&
        bestForeignHits >= Math.max(englishHits * 2.5, 8) &&
        bestForeignHits / wordCount >= 0.08);

    const looksEnglish =
      !clearlyNonEnglish &&
      nonLatinRatio < 0.25 &&
      wordCount >= 10 &&
      englishHits >= 4 &&
      englishHits >= bestForeignHits * 2 &&
      englishHits / wordCount >= 0.08;

    let detectedLanguage: string | null = null;
    if (dominantNonLatinLang) {
      detectedLanguage = dominantNonLatinLang;
    } else if (clearlyNonEnglish && bestForeignLang) {
      detectedLanguage = bestForeignLang;
    } else if (looksEnglish) {
      detectedLanguage = "en";
    }

    return {
      cueCount,
      wordCount,
      detectedLanguage,
      looksEnglish,
      clearlyNonEnglish,
    };
  }

  public static hasUsableEnglishSubtitles(tracks: ExtractedSubtitleTrack[]): boolean {
    return tracks.some(
      (track) => this.isEnglishLanguageCode(track.baseLanguage) && track.role !== "signs",
    );
  }

  public async extractSubtitlesFromMkv(
    mkvPath: string,
    outputDir: string,
    probe?: MkvStreamProbe,
  ): Promise<ExtractedSubtitleTrack[]> {
    await fs.promises.mkdir(outputDir, { recursive: true });
    const resolvedProbe = probe ?? await inspectMkvStreamsSync(mkvPath);
    const subStreams = resolvedProbe.subtitles;

    const extracted: ExtractedSubtitleTrack[] = [];
    const usedLangKeys = new Set<string>();

    for (let idx = 0; idx < subStreams.length; idx++) {
      const sub = subStreams[idx];
      const streamIdx = sub.index;
      const codecName = (sub.codec_name || "").toLowerCase();
      const tags = sub.tags || {};
      const disposition = sub.disposition || {};

      if (BITMAP_SUBTITLE_CODECS.has(codecName)) {
        log.info(
          "Subtitles",
          `Skipping bitmap subtitle stream #${streamIdx} (${codecName}) - not WebVTT compatible.`,
        );
        continue;
      }

      const rawLang = tags.language || "";
      const rawTitle = (tags.title || "").trim();
      const titleLower = rawTitle.toLowerCase();

      const isSigns =
        (Boolean(disposition.forced) ||
          ["sign", "song", "forced", "typeset"].some((k) => titleLower.includes(k))) &&
        !titleLower.includes("full");
      const isSdh =
        Boolean(disposition.hearing_impaired) ||
        /\b(?:sdh|cc|hearing)\b/.test(titleLower);

      const trackRole: "dialogue" | "signs" | "sdh" = isSigns
        ? "signs"
        : isSdh
          ? "sdh"
          : "dialogue";

      const rawVttPath = path.join(outputDir, `__raw_stream_${idx}.vtt`);
      const cmdArgs = [
        "-y", "-v", "quiet",
        "-i", mkvPath,
        "-map", `0:${streamIdx}`,
        "-c:s", "webvtt",
        rawVttPath,
      ];

      try {
        await execFileAsync("ffmpeg", cmdArgs, { timeout: 60_000 });
        const vttContent = await fs.promises.readFile(rawVttPath, "utf8");
        const analysis = SubtitleManager.analyzeVttLanguage(vttContent);
        if (analysis.cueCount === 0) {
          await fs.promises.unlink(rawVttPath).catch(() => {});
          continue;
        }

        let baseLang = SubtitleManager.normalizeLangCode(rawLang, idx, rawTitle)
          .replace(/[^a-z0-9-]/g, "-")
          .slice(0, 48);
        const isUntagged = !baseLang || baseLang === "und" || /^sub\d+$/.test(baseLang);

        if (isUntagged) {
          if (analysis.looksEnglish) {
            baseLang = "en";
          } else if (analysis.detectedLanguage) {
            baseLang = analysis.detectedLanguage;
          }
        } else if (
          SubtitleManager.isEnglishLanguageCode(baseLang) &&
          trackRole !== "signs" &&
          analysis.clearlyNonEnglish
        ) {
          const detected = analysis.detectedLanguage || "und";
          log.warn(
            "Subtitles",
            `Subtitle stream #${streamIdx} was tagged '${rawLang || baseLang}' (${rawTitle || "untitled"}) but WebVTT text detected as non-English (${detected}); reclassifying.`,
          );
          baseLang = detected;
        }

        let langKey: string;
        let label: string;
        if (trackRole === "signs") {
          langKey = `${baseLang}-signs`;
          label = rawTitle || `${baseLang.toUpperCase()} (Signs & Songs)`;
        } else if (trackRole === "sdh") {
          langKey = `${baseLang}-sdh`;
          label = rawTitle || `${baseLang.toUpperCase()} (SDH)`;
        } else {
          langKey = baseLang;
          label = rawTitle || `${baseLang.toUpperCase()} (Full)`;
        }

        let uniqueLangKey = langKey;
        let suffixCounter = 2;
        while (usedLangKeys.has(uniqueLangKey)) {
          uniqueLangKey = `${langKey}-${suffixCounter}`;
          suffixCounter++;
        }
        usedLangKeys.add(uniqueLangKey);

        const vttPath = path.join(outputDir, `${uniqueLangKey}.vtt`);
        await fs.promises.rename(rawVttPath, vttPath);

        extracted.push({
          language: uniqueLangKey,
          baseLanguage: baseLang,
          role: trackRole,
          label,
          filePath: vttPath,
          isDefaultSub: false,
          isDefaultDub: false,
          cueCount: analysis.cueCount,
        });
      } catch (e: any) {
        await fs.promises.unlink(rawVttPath).catch(() => {});
        log.warn("Subtitles", `Failed to extract stream ${streamIdx} (${rawLang || `sub${idx}`}): ${e?.message || e}`);
      }
    }

    // Guard against unmarked English Signs/Forced tracks paired with a full foreign dialogue track
    if ((resolvedProbe.durationSeconds ?? 0) >= 600 && extracted.length >= 2) {
      const maxNonEnglishCues = extracted
        .filter((t) => !SubtitleManager.isEnglishLanguageCode(t.baseLanguage) && t.role !== "signs")
        .reduce((max, t) => Math.max(max, t.cueCount ?? 0), 0);
      if (maxNonEnglishCues >= 60) {
        for (const track of extracted) {
          const cues = track.cueCount ?? 0;
          if (
            SubtitleManager.isEnglishLanguageCode(track.baseLanguage) &&
            track.role !== "signs" &&
            cues < 15 &&
            maxNonEnglishCues >= cues * 5
          ) {
            log.warn(
              "Subtitles",
              `Reclassifying sparse English track '${track.language}' (${cues} cues vs ${maxNonEnglishCues} cues in non-English track) as signs-only.`,
            );
            track.role = "signs";
          }
        }
      }
    }

    const defaultSubTrack =
      extracted.find((t) => SubtitleManager.isEnglishLanguageCode(t.baseLanguage) && t.role === "dialogue") ??
      extracted.find((t) => SubtitleManager.isEnglishLanguageCode(t.baseLanguage) && t.role === "sdh");
    const defaultDubTrack = extracted.find(
      (t) => SubtitleManager.isEnglishLanguageCode(t.baseLanguage) && t.role === "signs",
    );
    for (const track of extracted) {
      track.isDefaultSub = track === defaultSubTrack;
      track.isDefaultDub = track === defaultDubTrack;
    }

    return extracted;
  }

  private async writeLocalCaption(key: string, body: Buffer): Promise<void> {
    const targetPath = resolveSafeLocalCaptionPath(this.localDir, key);
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true, mode: 0o755 });
    const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await fs.promises.writeFile(tmpPath, body, { mode: 0o644 });
      await fs.promises.chmod(tmpPath, 0o644);
      await fs.promises.rename(tmpPath, targetPath);
    } catch (err) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  public async uploadSubtitles(
    subtitles: ExtractedSubtitleTrack[],
    animeId: number,
    epNum: number,
    langType: string,
  ): Promise<R2SubtitleRecord[]> {
    if (subtitles.length === 0) return [];
    if (this.driver === "r2" && !this.s3Client) {
      throw new Error("Captions R2 client is not configured");
    }

    const effectiveBucketType = langType === "dub" ? "dub" : "sub";
    const uploadedRecords: R2SubtitleRecord[] = [];

    for (const sub of subtitles) {
      const fileBuffer = await fs.promises.readFile(sub.filePath);
      const hash = createHash("sha256").update(fileBuffer).digest("hex");
      const key = `captions/${animeId}/${epNum}/${effectiveBucketType}/${hash}/${sub.language}.vtt`;
      const publicUrl = DEFAULT_SUBTITLE_PUBLIC_BASE ? `${DEFAULT_SUBTITLE_PUBLIC_BASE}/${key}` : key;
      if (this.driver === "local") {
        await this.writeLocalCaption(key, fileBuffer);
      } else {
        await this.s3Client!.send(new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: fileBuffer,
          ContentType: "text/vtt; charset=utf-8",
          CacheControl: "public, max-age=31536000, immutable",
        }), { abortSignal: AbortSignal.timeout(30_000) });
      }

      uploadedRecords.push({
        anime_id: animeId,
        episode_number: epNum,
        type: effectiveBucketType,
        language: sub.language,
        path: key,
        role: sub.role,
        label: sub.label,
        url: publicUrl,
        default_sub: sub.isDefaultSub,
        default_dub: sub.isDefaultDub,
      });
      log.success(
        "Subtitles",
        `Subtitle stored (${this.driver}): ${key} (${sub.label})`,
      );
    }

    return uploadedRecords;
  }

  public static formatForCallback(
    r2SubRecords: R2SubtitleRecord[],
    streamType: "sub" | "dub",
  ): PipelineSubtitleTrack[] {
    const tracks = r2SubRecords.filter(record => record.type === streamType)
      .sort((a, b) => a.language.localeCompare(b.language));
    const preferred = streamType === "dub"
      ? tracks.find(track => track.default_dub) ??
        tracks.find(track => SubtitleManager.isEnglishLanguageCode(track.language) && track.role === "signs")
      : tracks.find(track => track.default_sub) ??
        tracks.find(track => SubtitleManager.isEnglishLanguageCode(track.language) && track.role === "dialogue") ??
        tracks.find(track => SubtitleManager.isEnglishLanguageCode(track.language) && track.role === "sdh") ??
        tracks.find(track => track.role !== "signs");
    return tracks.map(record => ({
      language: record.language,
      label: record.label || record.language.toUpperCase(),
      role: (record.role as PipelineSubtitleTrack["role"]) || "dialogue",
      path: record.path,
      url: record.url || (DEFAULT_SUBTITLE_PUBLIC_BASE ? `${DEFAULT_SUBTITLE_PUBLIC_BASE}/${record.path}` : record.path),
      isDefault: record === preferred,
    }));
  }
}
