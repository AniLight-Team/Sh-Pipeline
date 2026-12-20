import { gotScraping } from "got-scraping";
import PQueue from "p-queue";
import { db } from "../db/index.js";
import { sql } from "drizzle-orm";
import { log } from "../utils/logger.js";
import { TsukihimeClient } from "./tsukihime.client.js";
import { canonicalDiscoveryTitles } from "./discovery-titles.js";
import type { AnimeResolvedMetadata } from "./types.js";

// Cache resolved anime in memory (1 hour TTL)
const metadataCache = new Map<number, { data: AnimeResolvedMetadata; expiresAt: number }>();
const discoveryTitleCache = new Map<number, { titles: Promise<string[]>; expiresAt: number }>();

const requestQueue = new PQueue({
  concurrency: 4,
  interval: 100,
  intervalCap: 4,
});

interface AniListMedia {
  id: number;
  idMal?: number;
  format?: string;
  title?: { romaji?: string; english?: string; native?: string };
  synonyms?: string[];
  countryOfOrigin?: string;
  episodes?: number;
  coverImage?: { large?: string; medium?: string };
  status?: string;
}

export interface AniListFuzzyDate {
  year?: number | null;
  month?: number | null;
  day?: number | null;
}

export interface AniListOffsetRelationNode {
  id: number;
  idMal?: number | null;
  type?: string | null;
  format?: string | null;
  status?: string | null;
  episodes?: number | null;
  startDate?: AniListFuzzyDate | null;
}

export interface AniListOffsetMedia extends AniListOffsetRelationNode {
  streamingEpisodes?: { title?: string | null }[] | null;
  relations?: { edges?: { relationType?: string | null; node?: AniListOffsetRelationNode | null }[] | null } | null;
  airingSchedule: { episode?: number | null; airingAt?: number | null }[];
}

function animapIds(sources: unknown, host: string): Set<number> {
  const ids = new Set<number>();
  if (!Array.isArray(sources)) return ids;
  for (const source of sources) {
    if (typeof source !== "string") continue;
    const url = URL.canParse(source) ? new URL(source) : null;
    const id = Number(url?.pathname.match(/^\/anime\/([1-9]\d*)(?:\/|$)/)?.[1]);
    if (url?.hostname === host && Number.isSafeInteger(id) && id > 0) ids.add(id);
  }
  return ids;
}

function uniqueId(ids: Set<number>): number | undefined {
  return ids.size === 1 ? ids.values().next().value : undefined;
}

export class AnimeMetadataResolver {
  public static resolveDiscoveryTitles(anilistId: number): Promise<string[]> {
    const cached = discoveryTitleCache.get(anilistId);
    if (cached && cached.expiresAt > Date.now()) return cached.titles;

    const entry = {
      titles: this.loadDiscoveryTitles(anilistId).catch(() => []),
      expiresAt: Date.now() + 3600_000,
    };
    discoveryTitleCache.set(anilistId, entry);
    void entry.titles.then(titles => {
      if (titles.length === 0 && discoveryTitleCache.get(anilistId) === entry) {
        discoveryTitleCache.delete(anilistId);
      }
    });
    return entry.titles;
  }

  private static async loadDiscoveryTitles(anilistId: number): Promise<string[]> {
    const local = await this.readLocalDiscoveryTitles(sql`anilist_id = ${anilistId}`);
    const localTitles = canonicalDiscoveryTitles(local);
    if (localTitles.length > 0) return localTitles;

    const media = await this.fetchAniListMedia(anilistId).catch(() => null);
    if (!media) return localTitles;
    return canonicalDiscoveryTitles({
      titleRomaji: local.titleRomaji || media.title?.romaji,
      titleEnglish: local.titleEnglish || media.title?.english,
      titleNative: media.title?.native || local.titleNative,
      synonyms: [...(local.synonyms ?? []), ...(media.synonyms ?? [])],
      countryOfOrigin: media.countryOfOrigin,
    });
  }

  public static async resolveLocalDiscoveryTitles(animeId: number): Promise<string[]> {
    return canonicalDiscoveryTitles(await this.readLocalDiscoveryTitles(sql`id = ${animeId}`));
  }

  public static async hasConflictingLocalIdentity(animeId: number, anilistId: number): Promise<boolean> {
    const rows = await db.execute(sql`SELECT anilist_id FROM anime WHERE id = ${animeId} LIMIT 1`).catch(() => null);
    const localAniListId = Number(rows?.[0]?.anilist_id);
    return Number.isSafeInteger(localAniListId) && localAniListId > 0 && localAniListId !== anilistId;
  }

  private static async readLocalDiscoveryTitles(where: ReturnType<typeof sql>) {
    const rows = await db.execute(sql`
      SELECT title_romaji, title_english, title_native, synonyms
      FROM anime
      WHERE ${where}
      LIMIT 1
    `).catch(async () =>
      db.execute(sql`
        SELECT title_romaji, title_english, title_native
        FROM anime
        WHERE ${where}
        LIMIT 1
      `).catch(() => null),
    );
    const row = rows?.[0] as {
      title_romaji?: string | null;
      title_english?: string | null;
      title_native?: string | null;
      synonyms?: string[] | null;
    } | undefined;
    return {
      titleRomaji: row?.title_romaji,
      titleEnglish: row?.title_english,
      titleNative: row?.title_native,
      synonyms: Array.isArray(row?.synonyms) ? row.synonyms : undefined,
    };
  }

  /**
   * Resolves AniList ID to AniDB ID, MAL ID, Tsukihime internal ID, internal anime ID, title variations, and cover art.
   */
  public static async resolve(anilistId: number): Promise<AnimeResolvedMetadata> {
    if (!anilistId || isNaN(anilistId) || anilistId <= 0) {
      throw new Error(`Invalid AniList ID: ${anilistId}`);
    }

    const cached = metadataCache.get(anilistId);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }

    let resolved: AnimeResolvedMetadata = {
      anilistId,
      primaryTitle: `AniList #${anilistId}`,
      synonyms: [],
      source: "unresolved",
    };

    // 1. Try resolving from local/connected AniLight DB
    try {
      const dbResult = await this.resolveFromDatabase(anilistId);
      if (dbResult) {
        resolved = { ...resolved, ...dbResult, source: "database" };
      }
    } catch {
      // Database might be unreachable or tables differ, continue to APIs
    }

    // 2. Enrich / resolve from Tsukihime API (/animes/anilist/{id} -> /animes/mal/{id} -> /animes/anidb/{id})
    try {
      const tsukihimeAnime = await TsukihimeClient.resolveAnime({
        anilistId,
        malId: resolved.malId,
        anidbId: resolved.anidbId,
      }, false, undefined, canonicalDiscoveryTitles(resolved));
      if (tsukihimeAnime && tsukihimeAnime.id) {
        const tsukiSynonyms = canonicalDiscoveryTitles({
          titleRomaji: tsukihimeAnime.title,
          titleEnglish: tsukihimeAnime.english_title,
        });
        resolved = {
          ...resolved,
          tsukihimeId: tsukihimeAnime.id,
          anidbId: resolved.anidbId || tsukihimeAnime.anidb || undefined,
          malId: resolved.malId || tsukihimeAnime.mal || undefined,
          titleRomaji: resolved.titleRomaji || tsukihimeAnime.title || undefined,
          titleEnglish: resolved.titleEnglish || tsukihimeAnime.english_title || undefined,
          primaryTitle:
            resolved.primaryTitle !== `AniList #${anilistId}`
              ? resolved.primaryTitle
              : tsukihimeAnime.english_title || tsukihimeAnime.title || resolved.primaryTitle,
          synonyms: Array.from(new Set([...(resolved.synonyms || []), ...tsukiSynonyms])),
          totalEpisodes: resolved.totalEpisodes || tsukihimeAnime.total_episodes || (tsukihimeAnime.is_movie === 1 ? 1 : undefined),
          coverImage: resolved.coverImage || tsukihimeAnime.thumbnail || undefined,
          source: resolved.source === "unresolved" ? "tsukihime" : `${resolved.source}+tsukihime`,
        };
        if (resolved.anidbId && resolved.tsukihimeId) {
          metadataCache.set(anilistId, { data: resolved, expiresAt: Date.now() + 3600_000 });
          return resolved;
        }
      }
    } catch (e: any) {
      log.warn("MetadataResolver", `Tsukihime resolution failed for AniList ${anilistId}: ${e?.message || e}`);
    }

    // 3. Try resolving from Animap API
    try {
      const animapResult = await this.resolveFromAnimap(anilistId);
      if (animapResult) {
        resolved = {
          ...resolved,
          ...animapResult,
          animeId: resolved.animeId || animapResult.animeId,
          tsukihimeId: resolved.tsukihimeId,
          malId: resolved.malId || animapResult.malId,
          synonyms: Array.from(new Set([...(resolved.synonyms || []), ...(animapResult.synonyms || [])])),
          source: resolved.animeId ? "database+animap" : "animap",
        };
      }
    } catch (e: any) {
      log.warn("MetadataResolver", `Animap resolution failed for AniList ${anilistId}: ${e?.message || e}`);
    }

    // 4. Fallback to AniList GraphQL + MAL Animap lookup if still missing anidbId or primaryTitle
    if (!resolved.anidbId || resolved.primaryTitle === `AniList #${anilistId}`) {
      try {
        const anilistData = await this.resolveFromAnilistGraphql(anilistId);
        if (anilistData) {
          resolved = {
            ...resolved,
            ...anilistData,
            animeId: resolved.animeId || anilistData.animeId,
            anidbId: resolved.anidbId || anilistData.anidbId,
            malId: resolved.malId || anilistData.malId,
            tsukihimeId: resolved.tsukihimeId,
            synonyms: Array.from(new Set([...(resolved.synonyms || []), ...(anilistData.synonyms || [])])),
            source: resolved.source === "unresolved" ? "anilist_api" : `${resolved.source}+anilist_api`,
          };
        }
      } catch (e: any) {
        log.warn("MetadataResolver", `AniList GraphQL failed for AniList ${anilistId}: ${e?.message || e}`);
      }
    }

    // 5. If Tsukihime wasn't resolved via AniList ID earlier, try resolving via newly discovered MAL or AniDB ID
    if (!resolved.tsukihimeId && (resolved.malId || resolved.anidbId)) {
      try {
        const tsukiFallback = await TsukihimeClient.resolveAnime({
          anilistId,
          malId: resolved.malId,
          anidbId: resolved.anidbId,
        }, false, undefined, canonicalDiscoveryTitles(resolved));
        if (tsukiFallback?.id) {
          resolved.tsukihimeId = tsukiFallback.id;
          if (!resolved.anidbId && tsukiFallback.anidb) resolved.anidbId = tsukiFallback.anidb;
          if (!resolved.malId && tsukiFallback.mal) resolved.malId = tsukiFallback.mal;
        }
      } catch {}
    }

    metadataCache.set(anilistId, { data: resolved, expiresAt: Date.now() + 3600_000 });
    return resolved;
  }

  /**
   * Resolves the canonical AniDB ID directly from Tsukihime/Animap/AniList for a given AniList ID,
   * useful when a local DB external_id mapping points to a parent/adjacent season.
   */
  public static async resolveAnimapAnidbId(anilistId: number): Promise<number | null> {
    if (!anilistId || isNaN(anilistId) || anilistId <= 0) return null;
    try {
      const tsuki = await TsukihimeClient.resolveAnime({ anilistId });
      if (tsuki?.anidb && tsuki.anidb > 0) return tsuki.anidb;
    } catch {}
    try {
      const animap = await this.resolveFromAnimap(anilistId);
      if (animap?.anidbId) return animap.anidbId;
    } catch {}
    try {
      const gql = await this.resolveFromAnilistGraphql(anilistId);
      if (gql?.anidbId) return gql.anidbId;
    } catch {}
    return null;
  }

  private static async resolveFromDatabase(anilistId: number): Promise<Partial<AnimeResolvedMetadata> | null> {
    const animeRows = await db.execute(sql`
      SELECT id, mal_id, title_romaji, title_english, title_native, synonyms, poster_url, episode_count
      FROM anime
      WHERE anilist_id = ${anilistId}
      LIMIT 1
    `).catch(async () =>
      db.execute(sql`
        SELECT id, mal_id, title_romaji, title_english, title_native, poster_url, episode_count
        FROM anime
        WHERE anilist_id = ${anilistId}
        LIMIT 1
      `).catch(() => null),
    );

    if (!animeRows || animeRows.length === 0) return null;
    const anime = animeRows[0] as any;

    let anidbId: number | undefined;
    let malId: number | undefined = anime.mal_id ? Number(anime.mal_id) : undefined;
    const extRows = await db.execute(sql`
      SELECT source, external_id
      FROM anime_external_id
      WHERE anime_id = ${anime.id} AND source IN ('anidb', 'mal', 'myanimelist')
    `).catch(() => null);

    if (extRows && extRows.length > 0) {
      for (const row of extRows as any[]) {
        const parsed = parseInt(row.external_id, 10);
        if (isNaN(parsed) || parsed <= 0) continue;
        if (row.source === "anidb" && !anidbId) anidbId = parsed;
        if ((row.source === "mal" || row.source === "myanimelist") && !malId) malId = parsed;
      }
    }

    const titleEnglish = anime.title_english || undefined;
    const titleRomaji = anime.title_romaji || undefined;
    const titleNative = anime.title_native || undefined;
    const primaryTitle = titleRomaji || titleEnglish || `AniList #${anilistId}`;

    const synonyms = canonicalDiscoveryTitles({
      titleRomaji,
      titleEnglish,
      titleNative,
      synonyms: Array.isArray(anime.synonyms) ? anime.synonyms : undefined,
    });

    return {
      animeId: Number(anime.id),
      anidbId,
      malId,
      titleRomaji,
      titleEnglish,
      titleNative,
      primaryTitle,
      synonyms,
      coverImage: anime.poster_url || undefined,
      totalEpisodes: anime.episode_count ? Number(anime.episode_count) : undefined,
    };
  }

  private static async resolveFromAnimap(anilistId: number): Promise<Partial<AnimeResolvedMetadata> | null> {
    return requestQueue.add(async () => {
      const url = `https://animap.id/api/v1/map/anilist/${anilistId}`;
      const res = await gotScraping({
        url,
        method: "GET",
        responseType: "json",
        timeout: { request: 8000 },
        headers: {
          "Accept": "application/json",
          "User-Agent": "AniLight/2.0",
        },
        throwHttpErrors: false,
      });

      if (res.statusCode !== 200 || !res.body) return null;
      const data = res.body as any;

      if (uniqueId(animapIds(data.sources, "anilist.co")) !== anilistId) return null;
      const anidbId = uniqueId(animapIds(data.sources, "anidb.net"));
      const malId = uniqueId(animapIds(data.sources, "myanimelist.net"));

      const primaryTitle = data.title || `AniList #${anilistId}`;
      return {
        anidbId,
        malId,
        primaryTitle,
        totalEpisodes: typeof data.episodes === "number" ? data.episodes : undefined,
        coverImage: data.picture || data.thumbnail || undefined,
        status: data.status || undefined,
      };
    });
  }

  /**
   * Fetches what episode-offset detection needs for one AniList entry: its MAL ID, episode count,
   * PREQUEL/SEQUEL relations, recent airing schedule, and streaming episode titles.
   * Returns null when AniList has no such anime; throws when AniList cannot be reached.
   */
  public static async fetchAniListOffsetMedia(anilistId: number): Promise<AniListOffsetMedia | null> {
    return requestQueue.add(async () => {
      const query = `
        query ($id: Int) {
          Media(id: $id, type: ANIME) {
            id
            idMal
            format
            status
            episodes
            startDate { year month day }
            streamingEpisodes { title }
            relations {
              edges {
                relationType
                node { id idMal type format status episodes startDate { year month day } }
              }
            }
          }
          Page(perPage: 50) {
            airingSchedules(mediaId: $id, sort: EPISODE_DESC) { episode airingAt }
          }
        }
      `;
      const res = await gotScraping({
        url: "https://graphql.anilist.co",
        method: "POST",
        json: { query, variables: { id: anilistId } },
        responseType: "json",
        timeout: { request: 10_000 },
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "User-Agent": "AniLight/2.0",
        },
        throwHttpErrors: false,
      });
      const body = res.body as {
        data?: { Media?: Omit<AniListOffsetMedia, "airingSchedule"> | null; Page?: { airingSchedules?: AniListOffsetMedia["airingSchedule"] } };
        errors?: { status?: number; message?: string }[];
      } | undefined;
      if (res.statusCode === 404 || body?.errors?.some(error => error?.status === 404)) return null;
      if (res.statusCode !== 200 || !body?.data) {
        throw new Error(`AniList returned HTTP ${res.statusCode} for anime #${anilistId}`);
      }
      const media = body.data.Media;
      if (!media || media.id !== anilistId) return null;
      return { ...media, airingSchedule: Array.isArray(body.data.Page?.airingSchedules) ? body.data.Page.airingSchedules : [] };
    }) as Promise<AniListOffsetMedia | null>;
  }

  private static async fetchAniListMedia(anilistId: number): Promise<AniListMedia | null> {
    return requestQueue.add(async () => {
      const query = `
        query ($id: Int) {
          Media(id: $id, type: ANIME) {
            id
            idMal
            format
            title {
              romaji
              english
              native
            }
            synonyms
            countryOfOrigin
            episodes
            coverImage {
              large
              medium
            }
            status
          }
        }
      `;

      const res = await gotScraping({
        url: "https://graphql.anilist.co",
        method: "POST",
        json: { query, variables: { id: anilistId } },
        responseType: "json",
        timeout: { request: 8000 },
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "User-Agent": "AniLight/2.0",
        },
        throwHttpErrors: false,
      });

      if (res.statusCode !== 200 || !res.body) return null;
      const media = (res.body as { data?: { Media?: AniListMedia } })?.data?.Media;
      return media?.id === anilistId ? media : null;
    });
  }

  private static async resolveFromAnilistGraphql(anilistId: number): Promise<Partial<AnimeResolvedMetadata> | null> {
    const media = await this.fetchAniListMedia(anilistId);
    if (!media) return null;

    const titleRomaji = media.title?.romaji || undefined;
    const titleEnglish = media.title?.english || undefined;
    const titleNative = media.title?.native || undefined;
    const primaryTitle = titleEnglish || titleRomaji || `AniList #${anilistId}`;
    const synonyms = canonicalDiscoveryTitles({
      titleRomaji,
      titleEnglish,
      titleNative,
      synonyms: media.synonyms,
      countryOfOrigin: media.countryOfOrigin,
    });

    return requestQueue.add(async () => {
      let anidbId: number | undefined;

      // If AniList gave us an idMal, check Animap MAL mapping to get AniDB ID
      if (media.idMal) {
        try {
          const malRes = await gotScraping({
            url: `https://animap.id/api/v1/map/mal/${media.idMal}`,
            method: "GET",
            responseType: "json",
            timeout: { request: 6000 },
            throwHttpErrors: false,
          });
          if (malRes.statusCode === 200 && malRes.body) {
            const malData = malRes.body as any;
            const aniListIds = animapIds(malData.sources, "anilist.co");
            if (uniqueId(animapIds(malData.sources, "myanimelist.net")) === media.idMal &&
                (!aniListIds.size || uniqueId(aniListIds) === anilistId)) {
              anidbId = uniqueId(animapIds(malData.sources, "anidb.net"));
            }
          }
        } catch {}
      }

      return {
        anidbId,
        malId: media.idMal ? Number(media.idMal) : undefined,
        titleRomaji,
        titleEnglish,
        titleNative,
        primaryTitle,
        synonyms,
        totalEpisodes: media.episodes || (media.format === "MOVIE" ? 1 : undefined),
        coverImage: media.coverImage?.large || media.coverImage?.medium || undefined,
        status: media.status || undefined,
      };
    });
  }
}

