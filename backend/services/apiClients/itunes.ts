import * as v from "valibot";
import { http } from "../../../lib/http.ts";
import { readMany, type LooseIntegrationSchema } from "../integrationData.ts";
import {
  ITUNES_SEARCH_URL,
  itunesSongSchema,
  type ItunesSong,
  selectItunesTrackPreview,
  artistMatches,
  normalizeAlbumName,
  splitPrimaryArtist,
} from "../../../lib/itunesPreview.ts";
import { normalizeTitle } from "../../../lib/trackMatching.ts";
import { createOutagePause } from "./outagePause.ts";
import createRateLimiter from "./rateLimiter.ts";
import createCache from "./simpleCache.ts";

export { selectItunesTrackPreview };

const ITUNES_ARTWORK_SIZE = /\/\d+x\d+(bb\.[a-z]+)$/i;
const itunesPageSchema = v.looseObject({
  results: v.optional(v.array(v.unknown())),
});

const itunesAlbumSchema = v.looseObject({
  collectionId: v.optional(v.number()),
  collectionName: v.optional(v.string()),
  artistName: v.optional(v.string()),
  artworkUrl100: v.nullish(v.string()),
});

type ItunesAlbum = v.InferOutput<typeof itunesAlbumSchema>;

const outage = createOutagePause("iTunes");
const previewPause = createOutagePause("iTunes previews", { pauseOnRateLimit: true });
const limiter = createRateLimiter(150, { check: outage.check });

function createItunesCache<Value>(ttlSeconds: number, maxEntries = 1000) {
  const cache = createCache<Value>(ttlSeconds, maxEntries);
  const inflight = new Map<string, Promise<Value>>();
  const load = async (key: string, loader: () => Promise<Value>) => {
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const existing = inflight.get(key);
    if (existing) return existing;
    const promise = loader().then((value) => {
      cache.set(key, value);
      return value;
    });
    inflight.set(key, promise);
    try {
      return await promise;
    } finally {
      inflight.delete(key);
    }
  };
  const flush = () => {
    cache.flushAll();
    inflight.clear();
  };
  return { load, flush };
}

const songSearchCache = createItunesCache<ItunesSong[]>(12 * 60 * 60, 1000);
const albumSearchCache = createItunesCache<ItunesAlbum[]>(24 * 60 * 60, 1000);

export function clearItunesCaches() {
  songSearchCache.flush();
  albumSearchCache.flush();
}

export function scaleItunesArtwork(url: string | null | undefined, size = 600) {
  if (!url || !/^https:\/\//i.test(url)) return null;
  return url.replace(ITUNES_ARTWORK_SIZE, `/${size}x${size}$1`);
}

async function searchItunes<Schema extends v.GenericSchema>(
  schema: LooseIntegrationSchema<Schema>,
  entity: "song" | "album",
  term: string,
  timeoutMs = 5000,
): Promise<v.InferOutput<Schema>[]> {
  return limiter.schedule(() =>
    outage.run(async () => {
      const response = await http.get(ITUNES_SEARCH_URL, {
        query: { term, media: "music", entity, limit: 10 },
        headers: { Accept: "application/json" },
        // iTunes labels its JSON as text/javascript.
        responseType: "json",
        timeoutMs,
      });
      const parsed = v.safeParse(itunesPageSchema, response.data);
      if (!parsed.success || !Array.isArray(parsed.output.results)) return [];
      return readMany(schema, parsed.output.results, {
        service: "iTunes",
        endpoint: `/search?entity=${entity}`,
      });
    }),
  );
}

export async function findItunesTrackPreview({
  artistName,
  trackName,
  albumTitle,
  durationMs,
}: {
  artistName: string;
  trackName: string;
  albumTitle?: string | null;
  durationMs?: number | null;
}): Promise<string | null> {
  const artist = String(artistName || "").trim();
  const track = String(trackName || "").trim();
  if (!artist || !track) return null;
  const wanted = durationMs && durationMs > 0 ? Math.round(durationMs) : null;
  const cacheKey = `${artist}\0${track}`.toLowerCase();
  try {
    const candidates = await songSearchCache.load(cacheKey, () =>
      previewPause.run(() => searchItunes(itunesSongSchema, "song", `${artist} ${track}`, 4000)),
    );
    const match = selectItunesTrackPreview(candidates, {
      artistName: artist,
      trackName: track,
      albumTitle,
      durationMs: wanted,
    });
    return match?.previewUrl ?? null;
  } catch {
    return null;
  }
}

async function findItunesAlbumMatch(
  artist: string,
  album: string,
  targetAlbum: string,
  targetArtist: string,
  mainArtist: string,
) {
  const term = artist ? `${artist} ${album}` : album;
  const albums = await albumSearchCache.load(term.toLowerCase(), () =>
    searchItunes(itunesAlbumSchema, "album", term, 5000),
  );
  const matchedAlbum = albums.find(
    (candidate) =>
      scaleItunesArtwork(candidate.artworkUrl100) &&
      normalizeAlbumName(candidate.collectionName) === targetAlbum &&
      (!targetArtist || artistMatches(candidate.artistName, targetArtist, mainArtist)),
  );
  return matchedAlbum ? scaleItunesArtwork(matchedAlbum.artworkUrl100) : null;
}

async function findItunesTrackAlbumCover(
  artist: string,
  track: string,
  targetAlbum: string,
  targetArtist: string,
  mainArtist: string,
) {
  const targetTrack = normalizeTitle(track);
  const cacheKey = `${artist}\0${track}`.toLowerCase();
  const songs = await songSearchCache.load(cacheKey, () =>
    searchItunes(itunesSongSchema, "song", `${artist} ${track}`, 4000),
  );
  const matchedSong = songs.find(
    (candidate) =>
      scaleItunesArtwork(candidate.artworkUrl100) &&
      normalizeAlbumName(candidate.collectionName) === targetAlbum &&
      normalizeTitle(candidate.trackName) === targetTrack &&
      artistMatches(candidate.artistName, targetArtist, mainArtist),
  );
  return matchedSong ? scaleItunesArtwork(matchedSong.artworkUrl100) : null;
}

export async function findItunesAlbumCover({
  artistName,
  albumTitle,
  trackName,
  throwOnError = false,
}: {
  artistName?: string | null;
  albumTitle?: string | null;
  trackName?: string | null;
  throwOnError?: boolean;
}): Promise<string | null> {
  const artist = String(artistName || "").trim();
  const album = String(albumTitle || "").trim();
  const track = String(trackName || "").trim();
  const targetAlbum = normalizeAlbumName(album);
  if (!targetAlbum) return null;
  const targetArtist = normalizeTitle(artist);
  const mainArtist = splitPrimaryArtist(artist);

  try {
    const direct = await findItunesAlbumMatch(artist, album, targetAlbum, targetArtist, mainArtist);
    if (direct) return direct;
    if (!track || !artist) return null;
    return await findItunesTrackAlbumCover(artist, track, targetAlbum, targetArtist, mainArtist);
  } catch (error) {
    if (throwOnError) throw error;
    return null;
  }
}
