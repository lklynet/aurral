import * as v from "valibot";
import { http } from "../../../lib/http.ts";
import { readMany, type LooseIntegrationSchema } from "../integrationData.ts";
import { MATCH_POLICY } from "../trackMatching/nativeMatcher.ts";
import { normalizeTitle } from "./deezer.ts";
import { createOutagePause } from "./outagePause.ts";
import createRateLimiter from "./rateLimiter.ts";
import createCache from "./simpleCache.ts";

const ITUNES_SEARCH_URL = "https://itunes.apple.com/search";
const ITUNES_ARTWORK_SIZE = /\/\d+x\d+(bb\.[a-z]+)$/i;
const APPLE_RELEASE_SUFFIX = /\s+-\s+(?:single|ep)$/i;

const itunesPageSchema = v.looseObject({
  results: v.optional(v.array(v.unknown())),
});

const itunesSongSchema = v.looseObject({
  trackId: v.optional(v.number()),
  trackName: v.optional(v.string()),
  artistName: v.optional(v.string()),
  collectionName: v.optional(v.string()),
  trackTimeMillis: v.optional(v.number()),
  previewUrl: v.nullish(v.string()),
  artworkUrl100: v.nullish(v.string()),
});

const itunesAlbumSchema = v.looseObject({
  collectionId: v.optional(v.number()),
  collectionName: v.optional(v.string()),
  artistName: v.optional(v.string()),
  artworkUrl100: v.nullish(v.string()),
});

type ItunesSong = v.InferOutput<typeof itunesSongSchema>;
type ItunesAlbum = v.InferOutput<typeof itunesAlbumSchema>;

const outage = createOutagePause("iTunes");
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

function isTrustedPreviewUrl(value: string | null | undefined): value is string {
  if (!value) return false;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return (
      url.protocol === "https:" && (host.endsWith(".apple.com") || host.endsWith(".mzstatic.com"))
    );
  } catch {
    return false;
  }
}

const normalizeAlbumName = (value: string | null | undefined) =>
  normalizeTitle(String(value || "").replace(APPLE_RELEASE_SUFFIX, ""));

const splitPrimaryArtist = (artistName: string) =>
  normalizeTitle(artistName.split(/,|&|\s(?:feat\.?|ft\.?|with|x)\s/i)[0]);

function artistMatches(
  candidateArtist: string | undefined,
  targetArtist: string,
  mainArtist: string,
) {
  const normalized = normalizeTitle(candidateArtist);
  if (!normalized) return false;
  if (normalized === targetArtist || (mainArtist && normalized === mainArtist)) return true;
  const candidatePrimary = splitPrimaryArtist(candidateArtist || "");
  return Boolean(
    candidatePrimary && (candidatePrimary === targetArtist || candidatePrimary === mainArtist),
  );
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

export function selectItunesTrackPreview(
  candidates: ItunesSong[],
  {
    artistName,
    trackName,
    albumTitle,
    durationMs,
  }: {
    artistName: string;
    trackName: string;
    albumTitle?: string | null;
    durationMs?: number | null;
  },
) {
  const targetArtist = normalizeTitle(artistName);
  const targetTrack = normalizeTitle(trackName);
  if (!targetArtist || !targetTrack) return null;
  const mainArtist = splitPrimaryArtist(artistName);
  const targetAlbum = albumTitle ? normalizeAlbumName(albumTitle) : "";
  const wanted = durationMs && durationMs > 0 ? durationMs : null;
  const gap = (candidate: ItunesSong) =>
    wanted === null ? 0 : Math.abs((candidate.trackTimeMillis ?? Infinity) - wanted);

  const playable = candidates
    .filter(
      (candidate) =>
        isTrustedPreviewUrl(candidate.previewUrl) &&
        artistMatches(candidate.artistName, targetArtist, mainArtist) &&
        gap(candidate) <= MATCH_POLICY.maxDurationGapMs,
    )
    .sort((a, b) => {
      const aAlbum = targetAlbum && normalizeAlbumName(a.collectionName) === targetAlbum ? 0 : 1;
      const bAlbum = targetAlbum && normalizeAlbumName(b.collectionName) === targetAlbum ? 0 : 1;
      if (aAlbum !== bAlbum) return aAlbum - bAlbum;
      return gap(a) - gap(b);
    });

  return (
    playable.find((candidate) => candidate.trackName?.toLowerCase() === trackName.toLowerCase()) ??
    playable.find((candidate) => normalizeTitle(candidate.trackName) === targetTrack) ??
    playable.find((candidate) => {
      const candidateTrack = normalizeTitle(candidate.trackName);
      return (
        candidateTrack &&
        (candidateTrack.includes(targetTrack) || targetTrack.includes(candidateTrack))
      );
    }) ??
    null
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
      searchItunes(itunesSongSchema, "song", `${artist} ${track}`, 4000),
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
