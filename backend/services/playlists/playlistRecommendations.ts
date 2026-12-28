import { createHash } from "node:crypto";
import { audioAnalysisEnabled } from "../../config/constants.ts";
import { db } from "../../config/db-sqlite.ts";
import { deezerPreviewSearchPath } from "../../../lib/deezerPreview.ts";
import {
  artistMatchKeys,
  buildArtistMatchKeySet,
  matchesArtistKeys,
} from "../../../lib/artistMatch.ts";
import { shuffle } from "../../../lib/shuffle.ts";
import { recommendFromTasteMap } from "../../../lib/tasteMap.ts";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import { deezerGetArtistTopTrackList, normalizeTitle } from "../apiClients/index.ts";
import createCache from "../apiClients/simpleCache.ts";
import { cachedArtistGuess } from "../artistMatch.ts";
import { getBlockedTagKeys, hasBlockedTag } from "../discovery/blockedTags.ts";
import {
  artistCatalogTracks,
  toCatalogTrack,
  type CatalogTrack,
} from "../discovery/discoveryPlaylists.ts";
import { getBlockedArtistKeys } from "../discovery/feedback.ts";
import { getStoredTasteMap } from "../discovery/tasteMap.ts";
import { interleaveLists, mapWithConcurrency } from "../discovery/helpers.ts";
import { seededRandom } from "../discovery/mixes.ts";
import { getUserDiscovery } from "../discovery/userDiscovery.ts";
import { buildImageProxyUrl } from "../imageProxyService.ts";
import { getSimilarArtists } from "../musicDataSource/index.ts";
import { getTopPlayedArtists } from "../playEventService.ts";
import { getLinkedDeezerArtistId } from "../providers/metadataMappers.ts";
import {
  getArtistByMbid,
  getRecordingAudioHints,
  getRelatedTracks,
} from "../providers/metadataProvider.ts";
import { rerankByCatalogAudioHints } from "../discovery/catalogAudioHints.ts";
import { readProfiles } from "../audioProfiles/readProfiles.ts";
import { addLibrarySample, soundMatches } from "../soundGroups/neighbors.ts";
import { closeDistance, nearestDistance, normalize } from "../soundGroups/profile.ts";
import { withOwnedTracks } from "../queueTracks.ts";
import type { PlaylistTrack } from "./playlistTracks.ts";

const CACHE_TTL_SECONDS = 10 * 60;
const CACHE_MAX_ENTRIES = 200;
const DEFAULT_POOL_LIMIT = 30;
const MAX_POOL_LIMIT = 50;
const MAX_SEED_ARTISTS = 6;
const MAX_SEED_RECORDINGS = 10;
const CLOSE_ARTISTS = 300;
const PICKED_ARTISTS = 20;
// Set against 1 / (5 + rank) for a song people play alongside the playlist's.
const TOP_SONG_SCORE = 0.15;
const MAX_SOUND_RANKED = 90;
const PLAYLIST_ARTIST_FIT = 0.7;
const DISTANT_ARTIST_FIT = 0.05;
const MAX_CANDIDATE_ARTISTS = 12;
const SIMILAR_PER_SEED = 10;
const TOP_TRACKS_PER_ARTIST = 10;
const MAX_TRACKS_PER_ARTIST = 2;
const SIMILAR_CONCURRENCY = 3;
const TRACKS_CONCURRENCY = 4;

type RecommendationSource = "playlist" | "discover";

type PlaylistRecommendationInput = {
  id: string;
  tracks: Pick<
    PlaylistTrack,
    "artistName" | "trackName" | "artistMbid" | "trackMbid" | "libraryTrackId"
  >[];
};

type ArtistSeed = {
  name: string;
  mbid: string | null;
  weight: number;
};

type CandidateArtist = {
  name: string;
  mbid: string | null;
  score: number;
  fromPlaylist: boolean;
};

type RecommendationResult = {
  source: RecommendationSource;
  tracks: ReturnType<typeof withOwnedTracks<CatalogTrack>>;
};

const recommendationCache = createCache<RecommendationResult>(CACHE_TTL_SECONDS, CACHE_MAX_ENTRIES);

const libraryArtistMbidStmt = db.prepare<[string], { mbid: string }>(
  "SELECT mbid FROM library_artists WHERE LOWER(name) = LOWER(?) AND mbid IS NOT NULL AND mbid != '' LIMIT 1",
);

const sampleLibraryArtistsStmt = db.prepare<[number], { name: string; mbid: string | null }>(
  "SELECT name, mbid FROM library_artists WHERE name IS NOT NULL AND name != '' ORDER BY id DESC LIMIT ?",
);

const normalizeMbid = (value: string | null | undefined) => {
  const trimmed = String(value || "")
    .trim()
    .toLowerCase();
  return UUID_REGEX.test(trimmed) ? trimmed : null;
};

const quickResolveArtistMbid = (name: string, mbid?: string | null) => {
  const direct = normalizeMbid(mbid);
  if (direct) return direct;
  const fromLibrary = normalizeMbid(libraryArtistMbidStmt.get(name)?.mbid);
  if (fromLibrary) return fromLibrary;
  return normalizeMbid(cachedArtistGuess(name));
};

const artistNameKey = (value: string) => value.trim().toLowerCase();

const trackDedupKey = (artistName: string, trackName: string) =>
  `${artistNameKey(artistName)}\u0001${normalizeTitle(trackName) || trackName.trim().toLowerCase()}`;

function buildPlaylistSignature(
  playlist: PlaylistRecommendationInput,
  blockedArtists: ReadonlySet<string>,
  blockedTags: ReadonlySet<string>,
) {
  const hash = createHash("sha1");
  const trackKeys = playlist.tracks
    .map(
      (track) =>
        `${trackDedupKey(track.artistName, track.trackName)}:${normalizeMbid(track.artistMbid) ?? ""}:${normalizeMbid(track.trackMbid) ?? ""}:${track.libraryTrackId ?? ""}`,
    )
    .sort();
  hash.update(String(playlist.tracks.length));
  hash.update("\u0000");
  hash.update(trackKeys.join("\u0001"));
  hash.update("\u0000");
  hash.update([...blockedArtists].sort().join(","));
  hash.update("\u0000");
  hash.update([...blockedTags].sort().join(","));
  return hash.digest("hex");
}

function groupPlaylistArtists(tracks: PlaylistRecommendationInput["tracks"]) {
  const grouped = new Map<string, ArtistSeed>();
  for (const track of tracks) {
    const name = track.artistName.trim();
    const key = artistNameKey(name);
    if (!key) continue;
    const existing = grouped.get(key);
    const mbid = normalizeMbid(track.artistMbid);
    if (existing) {
      existing.weight += 1;
      if (!existing.mbid && mbid) existing.mbid = mbid;
    } else {
      grouped.set(key, { name, mbid, weight: 1 });
    }
  }
  return grouped;
}

function extractPlaylistArtistSeeds(
  tracks: PlaylistRecommendationInput["tracks"],
  refresh: boolean,
): ArtistSeed[] {
  const all = [...groupPlaylistArtists(tracks).values()].map((seed) => ({
    ...seed,
    mbid: quickResolveArtistMbid(seed.name, seed.mbid),
  }));
  if (all.length <= MAX_SEED_ARTISTS) {
    return refresh ? shuffle(all) : all.sort((a, b) => b.weight - a.weight);
  }

  const sorted = [...all].sort((a, b) => b.weight - a.weight);
  if (refresh) {
    const topPool = sorted.slice(0, Math.min(sorted.length, MAX_SEED_ARTISTS * 3));
    return shuffle(topPool).slice(0, MAX_SEED_ARTISTS);
  }

  const topCount = Math.ceil(MAX_SEED_ARTISTS / 2);
  const top = sorted.slice(0, topCount);
  const rest = shuffle(sorted.slice(topCount)).slice(0, MAX_SEED_ARTISTS - topCount);
  return [...top, ...rest];
}

function selectDiscoverCandidateArtists(
  userId: number,
  blockedArtists: ReadonlySet<string>,
  refresh: boolean,
): CandidateArtist[] {
  const candidates: CandidateArtist[] = [];
  const seen = new Set<string>();

  const pushArtist = (name: string, mbid: string | null | undefined, score: number) => {
    const trimmed = name.trim();
    const key = artistNameKey(trimmed);
    if (!key || seen.has(key)) return;
    const resolvedMbid = quickResolveArtistMbid(trimmed, mbid);
    if (matchesArtistKeys({ name: trimmed, mbid: resolvedMbid }, blockedArtists)) return;
    seen.add(key);
    candidates.push({ name: trimmed, mbid: resolvedMbid, score, fromPlaylist: false });
  };

  const discovery = getUserDiscovery(userId, 30, 0).body.recommendations;
  const orderedDiscovery = refresh ? shuffle(discovery) : discovery;
  for (const [index, artist] of orderedDiscovery.entries()) {
    pushArtist(artist.name, artist.mbid, 1 - index / Math.max(orderedDiscovery.length, 1));
  }

  if (candidates.length < MAX_CANDIDATE_ARTISTS) {
    const played = getTopPlayedArtists(userId, { limit: 16 });
    for (const artist of refresh ? shuffle(played) : played) {
      pushArtist(artist.artistName, artist.mbid, 0.5);
    }
  }

  if (candidates.length < MAX_CANDIDATE_ARTISTS) {
    const librarySample = sampleLibraryArtistsStmt.all(20);
    for (const artist of refresh ? shuffle(librarySample) : librarySample) {
      pushArtist(artist.name, artist.mbid, 0.25);
    }
  }

  return candidates.slice(0, MAX_CANDIDATE_ARTISTS);
}

async function selectPlaylistCandidateArtists(
  seeds: ArtistSeed[],
  blockedArtists: ReadonlySet<string>,
  refresh: boolean,
): Promise<CandidateArtist[]> {
  const similarByKey = new Map<string, CandidateArtist>();

  await mapWithConcurrency(seeds, SIMILAR_CONCURRENCY, async (seed) => {
    const similar = await getSimilarArtists(
      { name: seed.name, mbid: seed.mbid },
      { limit: SIMILAR_PER_SEED },
    ).catch(() => []);
    for (const entry of similar) {
      const name = entry.name.trim();
      const key = artistNameKey(name);
      if (!key) continue;
      const mbid = quickResolveArtistMbid(name, entry.mbid);
      if (matchesArtistKeys({ name, mbid }, blockedArtists)) continue;
      const weight =
        Math.max(0.1, Number(entry.match) || 0.5) * (1 + Math.min(seed.weight, 4) * 0.2);
      const existing = similarByKey.get(key);
      if (existing) {
        existing.score += weight + 0.35;
        if (!existing.mbid && mbid) existing.mbid = mbid;
      } else {
        similarByKey.set(key, { name, mbid, score: weight, fromPlaylist: false });
      }
    }
  });

  const rankedSimilar = [...similarByKey.values()].sort((a, b) => b.score - a.score);
  const pickedSimilar = refresh
    ? shuffle(rankedSimilar.slice(0, MAX_CANDIDATE_ARTISTS * 2)).slice(0, MAX_CANDIDATE_ARTISTS - 3)
    : rankedSimilar.slice(0, MAX_CANDIDATE_ARTISTS - 3);

  const usedKeys = new Set(pickedSimilar.map((entry) => artistNameKey(entry.name)));
  const seedCandidates: CandidateArtist[] = [];
  for (const seed of seeds) {
    const key = artistNameKey(seed.name);
    if (!key || usedKeys.has(key)) continue;
    if (matchesArtistKeys({ name: seed.name, mbid: seed.mbid }, blockedArtists)) continue;
    usedKeys.add(key);
    seedCandidates.push({
      name: seed.name,
      mbid: seed.mbid,
      score: 0.4,
      fromPlaylist: true,
    });
    if (pickedSimilar.length + seedCandidates.length >= MAX_CANDIDATE_ARTISTS) break;
  }

  return [...pickedSimilar, ...seedCandidates];
}

async function fetchCandidateTopTracks(
  artist: CandidateArtist,
  blockedTags: ReadonlySet<string>,
): Promise<CatalogTrack[]> {
  let deezerArtistId: string | null = null;
  if (artist.mbid) {
    const metadata = await getArtistByMbid(artist.mbid).catch(() => null);
    if (metadata) {
      if (hasBlockedTag(metadata.genres, blockedTags)) return [];
      deezerArtistId = getLinkedDeezerArtistId(metadata.links);
      if (metadata.topTracks.length > 0) {
        return artistCatalogTracks(metadata, TOP_TRACKS_PER_ARTIST, artist.name);
      }
    }
  }

  const fallbackTracks = await deezerGetArtistTopTrackList(artist.name, {
    limit: TOP_TRACKS_PER_ARTIST,
    deezerArtistId,
  }).catch(() => []);

  return fallbackTracks.flatMap((track): CatalogTrack[] => {
    const trackName = track.name.trim();
    if (!trackName) return [];
    const artistName = track.artistName || artist.name;
    return [
      {
        artistName,
        trackName,
        albumName: track.albumName || null,
        durationMs: track.durationMs ?? null,
        preview_url:
          track.previewUrl || deezerPreviewSearchPath(artistName, trackName, track.durationMs),
        artworkUrl: buildImageProxyUrl(track.artworkUrl),
        deezerAlbumId: track.deezerAlbumId || null,
        artistMbid: artist.mbid,
        albumMbid: null,
        trackMbid: null,
      },
    ];
  });
}

function recordingSeeds(playlist: PlaylistRecommendationInput, refresh: boolean) {
  const random = refresh ? Math.random : seededRandom(playlist.id);
  const artists = new Set<string>();
  const seeds = new Set<string>();
  const repeats = new Set<string>();
  for (const track of shuffle(playlist.tracks, (bound) => Math.floor(random() * bound))) {
    const id = normalizeMbid(track.trackMbid);
    if (!id || seeds.has(id) || repeats.has(id)) continue;
    const artist = artistNameKey(track.artistName);
    if (artists.has(artist)) repeats.add(id);
    else {
      artists.add(artist);
      seeds.add(id);
      if (seeds.size === MAX_SEED_RECORDINGS) break;
    }
  }
  return [...seeds, ...repeats].slice(0, MAX_SEED_RECORDINGS);
}

/** The artists that sit closest to the whole playlist, or null without a taste map. */
async function closestArtists(
  playlist: PlaylistRecommendationInput,
  blockedArtists: ReadonlySet<string>,
  blockedTags: ReadonlySet<string>,
) {
  const map = await getStoredTasteMap();
  if (!map) return null;
  const artists = [...groupPlaylistArtists(playlist.tracks).values()].map((artist) => ({
    artistName: artist.name,
    mbid: artist.mbid,
    source: "playlist",
    weight: Math.log1p(artist.weight),
  }));
  const picks = recommendFromTasteMap(map, artists, {
    excludedKeys: new Set([...blockedArtists, ...buildArtistMatchKeySet(artists)]),
    topGenres: [],
    limit: CLOSE_ARTISTS,
  });
  const best = picks?.[0]?.scoreSimilarity;
  if (!picks || !best) return null;
  return picks.flatMap(({ id, name, tags, scoreSimilarity }): CandidateArtist[] =>
    id && name && !hasBlockedTag(tags, blockedTags)
      ? [{ name, mbid: id, score: (scoreSimilarity ?? 0) / best, fromPlaylist: false }]
      : [],
  );
}

async function closestTopSongs(
  close: CandidateArtist[],
  blockedTags: ReadonlySet<string>,
  refresh: boolean,
) {
  const artists = refresh ? shuffle(close.slice(0, PICKED_ARTISTS * 3)) : close;
  const songs = await mapWithConcurrency(
    artists.slice(0, PICKED_ARTISTS),
    TRACKS_CONCURRENCY,
    async (artist) => {
      const top = await fetchCandidateTopTracks(artist, blockedTags);
      return (refresh ? shuffle(top.slice(0, 5)) : top).slice(0, 1);
    },
  );
  return songs.flat();
}

async function catalogRecommendations(
  playlist: PlaylistRecommendationInput,
  blockedArtists: ReadonlySet<string>,
  blockedTags: ReadonlySet<string>,
  refresh: boolean,
) {
  const seeds = recordingSeeds(playlist, refresh);
  const close = await closestArtists(playlist, blockedArtists, blockedTags);
  const [related, topSongs] = await Promise.all([
    Promise.all(seeds.map((id) => getRelatedTracks(id).catch(() => []))),
    closestTopSongs(close ?? [], blockedTags, refresh),
  ]);

  const playlistArtists = buildArtistMatchKeySet(playlist.tracks);
  const fits = new Map(close?.map(({ mbid, score }) => [mbid, score]));
  const fit = (track: CatalogTrack) => {
    if (!close) return 1;
    if (matchesArtistKeys(track, playlistArtists)) return PLAYLIST_ARTIST_FIT;
    return Math.max(DISTANT_ARTIST_FIT, fits.get(normalizeMbid(track.artistMbid)) ?? 0);
  };
  const ranked = new Map<string, { track: CatalogTrack; score: number }>();
  const add = (track: CatalogTrack, weight: number) => {
    const key = track.trackMbid ?? trackDedupKey(track.artistName, track.trackName);
    const score = weight * fit(track);
    const existing = ranked.get(key);
    if (existing) existing.score += score;
    else ranked.set(key, { track, score });
  };
  for (const list of related) {
    const seen = new Set<string>();
    for (const [rank, song] of list.entries()) {
      if (seen.has(song.recordingId) || hasBlockedTag(song.genres, blockedTags)) continue;
      seen.add(song.recordingId);
      add(toCatalogTrack(song), 1 / (5 + rank));
    }
  }
  for (const track of topSongs) add(track, TOP_SONG_SCORE);

  // A refresh draws again, still leaning to the closest songs.
  const order = (score: number) => (refresh ? -Math.log(1 - Math.random()) / score ** 2 : -score);
  const tracks = [...ranked.values()]
    .map(({ track, score }) => ({ track, order: order(score) }))
    .sort((a, b) => a.order - b.order)
    .map(({ track }) => track);
  if (refresh || tracks.length < 2 || seeds.length === 0) return tracks;
  const leading = tracks.splice(0, MAX_SOUND_RANKED);
  const candidateMbids = leading.flatMap((track) => (track.trackMbid ? [track.trackMbid] : []));
  const hints = await getRecordingAudioHints([...seeds, ...candidateMbids]).catch(() => new Map());
  return [...rerankByCatalogAudioHints(leading, seeds, hints), ...tracks];
}

function libraryRecommendations(
  tracks: PlaylistRecommendationInput["tracks"],
  blocked: ReadonlySet<string>,
  tags: ReadonlySet<string>,
): CatalogTrack[] {
  if (!audioAnalysisEnabled) return [];
  const ids = new Set(tracks.flatMap((track) => track.libraryTrackId ?? []));
  if (!ids.size) return [];
  const profiles = readProfiles(shuffle([...ids]).slice(0, 12));
  const seeds = [...profiles.values()];
  if (!seeds.length) return [];
  addLibrarySample(profiles, Math.random);
  normalize([...profiles.values()]);
  const close = [...profiles]
    .filter(([id]) => !ids.has(id))
    .map(([id, profile]) => ({ id, cost: nearestDistance(seeds, [profile]) }))
    .filter((song) => song.cost <= closeDistance)
    .sort((a, b) => a.cost - b.cost);
  return soundMatches(
    close.slice(0, 32).map((song) => song.id),
    blocked,
    tags,
  ).map((song) => ({
    artistName: song.artistName,
    artistMbid: song.artistMbid,
    trackName: song.title,
    trackMbid: song.mbid,
    albumName: song.albumName,
    albumMbid: song.albumMbid,
    durationMs: song.durationMs,
    libraryTrackId: song.id,
    libraryAlbumId: song.albumId,
    preview_url: null,
    artworkUrl: null,
    deezerAlbumId: null,
  }));
}

function recommendationPool(
  tracks: PlaylistRecommendationInput["tracks"],
  blockedArtists: ReadonlySet<string>,
  limit: number,
) {
  const playlistArtists = buildArtistMatchKeySet(tracks);
  const seenKeys = new Set(tracks.map((track) => trackDedupKey(track.artistName, track.trackName)));
  const seenMbids = new Set(tracks.map((track) => normalizeMbid(track.trackMbid)));
  const artistCounts = new Map<string, number>();
  const selected: CatalogTrack[] = [];

  function add(candidates: CatalogTrack[]) {
    for (const track of candidates) {
      if (selected.length >= limit) break;
      if (matchesArtistKeys(track, blockedArtists)) continue;
      const key = trackDedupKey(track.artistName, track.trackName);
      const mbid = normalizeMbid(track.trackMbid);
      if (seenKeys.has(key) || (mbid && seenMbids.has(mbid))) continue;
      const artistKey = matchesArtistKeys(track, playlistArtists)
        ? "playlist"
        : artistMatchKeys(track)[0] || artistNameKey(track.artistName);
      const count = artistCounts.get(artistKey) ?? 0;
      if (count >= MAX_TRACKS_PER_ARTIST) continue;
      seenKeys.add(key);
      if (mbid) seenMbids.add(mbid);
      artistCounts.set(artistKey, count + 1);
      selected.push(track);
    }
  }
  return { selected, add };
}

export async function getStaticPlaylistRecommendations(
  userId: number,
  playlist: PlaylistRecommendationInput,
  { limit = DEFAULT_POOL_LIMIT, refresh = false }: { limit?: number; refresh?: boolean } = {},
): Promise<RecommendationResult> {
  const safeLimit = Math.min(MAX_POOL_LIMIT, Math.max(1, Math.round(limit) || DEFAULT_POOL_LIMIT));
  const blockedArtists = getBlockedArtistKeys(userId);
  const blockedTags = getBlockedTagKeys(userId);
  const signature = buildPlaylistSignature(playlist, blockedArtists, blockedTags);
  const cacheKey = `${userId}:${playlist.id}:${signature}:${safeLimit}`;

  if (!refresh) {
    const cached = recommendationCache.get(cacheKey);
    if (cached) return cached;
  }

  const source: RecommendationSource = playlist.tracks.length > 0 ? "playlist" : "discover";

  const pool = recommendationPool(playlist.tracks, blockedArtists, safeLimit);
  if (source === "playlist") {
    const local = libraryRecommendations(playlist.tracks, blockedArtists, blockedTags);
    pool.add(
      interleaveLists(
        local,
        await catalogRecommendations(playlist, blockedArtists, blockedTags, refresh),
      ),
    );
  }
  if (pool.selected.length < safeLimit) {
    const artists =
      source === "playlist"
        ? await selectPlaylistCandidateArtists(
            extractPlaylistArtistSeeds(playlist.tracks, refresh),
            blockedArtists,
            refresh,
          )
        : selectDiscoverCandidateArtists(userId, blockedArtists, refresh);
    const lists = await mapWithConcurrency(artists, TRACKS_CONCURRENCY, (artist) =>
      fetchCandidateTopTracks(artist, blockedTags),
    );
    pool.add(interleaveLists(...lists.map((list) => (refresh ? shuffle(list) : list))));
  }

  const result: RecommendationResult = {
    source,
    tracks: withOwnedTracks(pool.selected),
  };

  recommendationCache.set(cacheKey, result);
  return result;
}

export function clearPlaylistRecommendationsCache() {
  recommendationCache.flushAll();
}
