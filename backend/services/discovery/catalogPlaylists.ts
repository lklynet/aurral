import { artistProbeKeys, matchesArtistKeys, isSameArtist } from "../../../lib/artistMatch.ts";
import { genreKey } from "../../../lib/genreKey.ts";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import { logger, safeLogDiagnostic } from "../logger.ts";
import { favoritePlaylistIds } from "../catalogFavorites.ts";
import { matchQuality, MATCH, type SearchQuery } from "../../../lib/searchText.ts";
import { selectBestArtistImage } from "../imageRanking.ts";
import {
  getAlbumByMbid,
  getArtistByMbid,
  getArtistPlaylistMembership,
  getCachedArtistsByMbid,
  getEditorialArtistMembership,
  getEditorialEdition,
  getEditorialIndex,
  getLabelByMbid,
  getPlaylistIndex,
  getPlaylistPool,
  getPublishedTracks,
  getRelatedTracks,
  isMetadataNotFoundError,
} from "../providers/metadataProvider.ts";
import {
  EDITION_SIZE,
  type EditorialCoverStyle,
  type EditorialEntry,
  type EditorialIndex,
  type PlaylistEdition,
  type PlaylistGenre,
  type PlaylistIndex,
  type PlaylistPool,
} from "../providers/metadataMappers.ts";
import { browseCoverStyle, browseCoverUrl } from "./browseCovers.ts";
import { artistCatalogTracks, toCatalogTrack, type CatalogTrack } from "./discoveryPlaylists.ts";
import { recordEditorialOpened } from "./editorialImpressions.ts";
import {
  buildEditorialProfile,
  createEditorialFilter,
  isEditorialAllowed,
  rankEditorial,
  type EditorialProfile,
  type ScoredEditorial,
} from "./editorialScoring.ts";
import { getBlockedArtistKeys } from "./feedback.ts";
import { getBlockedTagKeys, hasBlockedTag } from "./blockedTags.ts";
import { interleaveLists } from "./helpers.ts";
import { seededRandom } from "./mixes.ts";
import { playlistTaste } from "./playlistTaste.ts";
import {
  decadeLabel,
  type PlaylistUpdateCadence,
  type ShelfScope,
} from "../../../lib/browsePlaylists.ts";
import { buildImageProxyUrl } from "../imageProxyService.ts";
import { deezerPreviewSearchPath } from "../../../lib/deezerPreview.ts";

const WEEK = 7 * 86_400_000;
const ROTATION_WEEKS = 5;
const MORE_LIKE_POOL = EDITION_SIZE * 2;
const HEARD_ARTIST_PENALTY = 5;
const MORE_LIKE_PICKS = 12;
// A pick lists the artists that led to it, strongest first. Later ones say little about its sound.
const LEADING_ARTISTS = 2;
const GENRE_LIMIT = 32;
const FOR_YOU_LIMIT = 12;
const VARIOUS_ARTISTS_MBID = "89ad4ac3-39f7-470e-963a-56509c546377";

type Summary = {
  kind?: PlaylistEdition["kind"];
  coverStyle?: EditorialCoverStyle;
  id: string;
  name: string;
  description?: string | null;
  image: string | null;
  trackCount?: number;
};

function catalogCover({ id, name, image, kind, coverStyle }: Summary) {
  return {
    title: name,
    ...browseCoverStyle("discovery", id, kind, coverStyle),
    artist: null,
    image,
  };
}

export function catalogCard(summary: Summary) {
  return {
    provider: "discovery" as const,
    id: summary.id,
    name: summary.name,
    description: summary.description?.trim() || null,
    curator: "Aurral",
    artworkUrl: browseCoverUrl("discovery", summary.id, catalogCover(summary)),
    trackCount: summary.trackCount ?? EDITION_SIZE,
  };
}

export function editorialCard(entry: EditorialEntry) {
  return catalogCard({
    id: entry.id,
    name: entry.name,
    description: entry.description || null,
    image: entry.image,
    trackCount: entry.trackCount,
    coverStyle: entry.coverStyle,
  });
}

type Artist = NonNullable<Awaited<ReturnType<typeof getArtistByMbid>>>;
type Taste = ReturnType<typeof playlistTaste>;

function moreLike(artist: Artist, genres: PlaylistGenre[]) {
  const keys = new Set(artist.genres.map(genreKey));
  const genre = genres
    .filter((entry) => keys.has(genreKey(entry.name)))
    .sort((a, b) => a.artists - b.artists)[0];
  if (!genre && !artist.similar.length && !artist.topTracks.length) return null;
  return {
    id: `more-like-${artist.id}`,
    name: `More Like ${artist.name}`,
    description: `Sounds inspired by ${artist.name} and close musical neighbors.`,
    image: selectBestArtistImage(artist.images)?.url ?? null,
    trackCount: EDITION_SIZE,
    key: genre?.key ?? null,
    seed: artist,
  };
}

function weeklyRandom(key: string, week: number) {
  const offset = Math.floor(seededRandom(key)() * ROTATION_WEEKS);
  return seededRandom(`${key}:${Math.floor((week + offset) / ROTATION_WEEKS)}`);
}

const weightedDraw = (random: () => number, rank: number) =>
  -Math.log(Math.max(random(), Number.EPSILON)) * (1 + rank / 12);

const isHeardArtist = (artist: Parameters<typeof artistProbeKeys>[0], taste: Taste) =>
  artistProbeKeys(artist).some((key) => taste.artistWeights.has(key));

function drawRelated(pool: PlaylistPool, seed: Artist, taste: Taste, week: number) {
  const neighbors = new Set(seed.similar.map(({ id }) => id));
  const sharedGenres = new Set(seed.genres.map(genreKey));
  const choices = pool.artists.flatMap((artist, rank) => {
    if (
      isSameArtist(artist, seed) ||
      matchesArtistKeys(artist, taste.blocked) ||
      hasBlockedTag(artist.genres, taste.tags)
    )
      return [];
    const random = weeklyRandom(`more-like-${seed.id}:${artist.id}`, week);
    const overlap = artist.genres.filter((name) => sharedGenres.has(genreKey(name))).length;
    let score = weightedDraw(random, rank) / Math.max(1, overlap ** 2);
    if (isHeardArtist(artist, taste)) score *= HEARD_ARTIST_PENALTY;
    if (neighbors.has(artist.id)) score -= 100;
    const track = artist.tracks[Math.floor(random() * Math.min(2, artist.tracks.length))];
    return track ? [{ artist, track, score }] : [];
  });
  const recordings = new Set<string>();
  const tracks: CatalogTrack[] = [];
  for (const { artist, track } of choices.sort((a, b) => a.score - b.score)) {
    if (recordings.has(track.recordingId)) continue;
    recordings.add(track.recordingId);
    tracks.push(
      toCatalogTrack({
        ...track,
        artistId: artist.id,
        artistName: artist.name,
        genres: artist.genres,
      }),
    );
    if (tracks.length === EDITION_SIZE) break;
  }
  return tracks;
}

function isBlockedMoreLikeTrack(track: CatalogTrack, genres: string[], seed: Artist, taste: Taste) {
  const artist = { id: track.artistMbid, name: track.artistName };
  return (
    isSameArtist(artist, seed) ||
    matchesArtistKeys(artist, taste.blocked) ||
    hasBlockedTag(genres, taste.tags)
  );
}

function createMoreLikeCandidates(seed: Artist, taste: Taste) {
  const tracks: CatalogTrack[] = [];
  const seen = new Set<string>();
  const add = (track: CatalogTrack, genres: string[] = []) => {
    if (track.trackMbid && seen.has(track.trackMbid)) return;
    if (isBlockedMoreLikeTrack(track, genres, seed, taste)) return;
    if (track.trackMbid) seen.add(track.trackMbid);
    tracks.push(track);
  };
  return { tracks, add };
}

type MoreLikeCandidates = ReturnType<typeof createMoreLikeCandidates>;

async function addRelatedTracks(seed: Artist, candidates: MoreLikeCandidates) {
  const seedRecordings = seed.topTracks.slice(0, 3).map((t) => t.recordingId);
  const relatedLists = await Promise.all(
    seedRecordings.map((rid) => getRelatedTracks(rid).catch(() => [])),
  );
  for (let slot = 0; slot < 20; slot += 1) {
    for (const list of relatedLists) {
      const item = list[slot];
      if (item) candidates.add(toCatalogTrack(item), item.genres);
    }
  }
}

async function addSimilarArtists(seed: Artist, taste: Taste, candidates: MoreLikeCandidates) {
  const similarIds = seed.similar
    .filter((s) => UUID_REGEX.test(s.id) && !matchesArtistKeys(s, taste.blocked))
    .slice(0, 18)
    .map((s) => s.id);
  if (!similarIds.length) return;
  const cached = await getCachedArtistsByMbid(similarIds);
  for (const id of similarIds) {
    const neighbor = cached.get(id);
    if (!neighbor || hasBlockedTag(neighbor.genres, taste.tags)) continue;
    for (const track of artistCatalogTracks(neighbor, 2)) candidates.add(track, neighbor.genres);
  }
}

/** The listener's For You picks that also belong next to this artist, best match first. */
function pickedNear(seed: Artist, taste: Taste) {
  const similar = new Set(seed.similar.map(({ id }) => id));
  const genres = new Set(seed.genres.map(genreKey));
  return taste.recommendations
    .flatMap(({ id, tags, sourceArtists }) => {
      if (!id || !UUID_REGEX.test(id)) return [];
      const ledHere = sourceArtists
        ?.slice(0, LEADING_ARTISTS)
        .some((name) => isSameArtist({ name }, seed));
      return similar.has(id) || (ledHere && tags?.some((tag) => genres.has(genreKey(tag))))
        ? [id]
        : [];
    })
    .slice(0, MORE_LIKE_PICKS);
}

async function pickedTracks(seed: Artist, taste: Taste) {
  const artists = await Promise.all(
    pickedNear(seed, taste).map((id) => getArtistByMbid(id).catch(() => null)),
  );
  return artists.flatMap((artist) =>
    artist ? artistCatalogTracks(artist, 2).map((track) => ({ track, genres: artist.genres })) : [],
  );
}

// Candidates arrive closest first. Each week some get a new draw, so the playlist
// changes gradually and leans toward artists the listener hasn't played.
function drawMoreLike(candidates: CatalogTrack[], seed: Artist, taste: Taste, week: number) {
  return candidates
    .map((track, rank) => {
      const artist = { id: track.artistMbid, name: track.artistName };
      const random = weeklyRandom(`more-like-${seed.id}:${track.trackMbid || rank}`, week);
      const heard = isHeardArtist(artist, taste) ? HEARD_ARTIST_PENALTY : 1;
      return { track, score: weightedDraw(random, rank) * heard };
    })
    .sort((a, b) => a.score - b.score)
    .map(({ track }) => track);
}

function fillMoreLike(drawn: CatalogTrack[]) {
  const artistCounts = new Map<string, number>();
  const seen = new Set<string>();
  const tracks: CatalogTrack[] = [];
  for (const track of drawn) {
    if (track.trackMbid && seen.has(track.trackMbid)) continue;
    const artist = (track.artistMbid || track.artistName).toLowerCase();
    const count = artistCounts.get(artist) ?? 0;
    if (count >= 2) continue;
    artistCounts.set(artist, count + 1);
    if (track.trackMbid) seen.add(track.trackMbid);
    tracks.push(track);
    if (tracks.length === EDITION_SIZE) break;
  }
  return tracks;
}

async function buildMoreLikeTracks(
  seed: Artist,
  poolKey: string | null,
  taste: Taste,
  week: number,
) {
  const candidates = createMoreLikeCandidates(seed, taste);
  const picks = createMoreLikeCandidates(seed, taste);
  const [picked] = await Promise.all([
    pickedTracks(seed, taste),
    addRelatedTracks(seed, candidates),
  ]);
  for (const { track, genres } of picked) picks.add(track, genres);
  const related = new Set(candidates.tracks);
  if (candidates.tracks.length < MORE_LIKE_POOL) await addSimilarArtists(seed, taste, candidates);
  const drawn = drawMoreLike(interleaveLists(picks.tracks, candidates.tracks), seed, taste, week);
  let tracks = fillMoreLike(drawn);
  const listenBrainzSeed = tracks.some((track) => related.has(track)) ? seed.name : null;
  const pool = tracks.length < EDITION_SIZE && poolKey ? await getPlaylistPool(poolKey) : null;
  if (pool) tracks = fillMoreLike([...drawn, ...drawRelated(pool, seed, taste, week)]);
  return { tracks, listenBrainzSeed };
}

async function resolveLabelSummary(mbid: string) {
  if (!UUID_REGEX.test(mbid)) return null;
  const label = await getLabelByMbid(mbid, { sort: "popular", limit: 40 }).catch(
    (error: unknown) => {
      if (isMetadataNotFoundError(error)) return null;
      throw error;
    },
  );
  if (!label?.name || !label.releases.length) return null;
  const leadCover = label.releases.find((r) => r.cover)?.cover ?? null;
  const name = `Sound of ${label.name}`;
  return {
    id: `label-${label.id}`,
    name,
    description: `Essential releases from the ${label.name} catalog.`,
    coverStyle: "label" as const,
    image: leadCover,
    trackCount: Math.min(EDITION_SIZE, label.releases.length),
    label,
  };
}

type LabelData = NonNullable<Awaited<ReturnType<typeof getLabelByMbid>>>;
type LabelRelease = LabelData["releases"][number];
type LoadedAlbum = NonNullable<Awaited<ReturnType<typeof getAlbumByMbid>>>;

function selectLabelReleases(releases: LabelRelease[], blocked: Set<string>) {
  const chosen: LabelRelease[] = [];
  const artistCounts = new Map<string, number>();
  for (const rel of releases) {
    if (rel.artistId === VARIOUS_ARTISTS_MBID) continue;
    if (rel.secondaryTypes.includes("Compilation") || rel.secondaryTypes.includes("Live")) continue;
    if (matchesArtistKeys({ id: rel.artistId, name: rel.artistName }, blocked)) continue;
    const aid = (rel.artistId || rel.artistName).toLowerCase();
    if ((artistCounts.get(aid) ?? 0) >= 2) continue;
    artistCounts.set(aid, (artistCounts.get(aid) ?? 0) + 1);
    chosen.push(rel);
    if (chosen.length >= 16) break;
  }
  return chosen;
}

function pickAlbumHighlights(album: LoadedAlbum) {
  const release = album.releases.find((r) => r.tracks.length > 0);
  if (!release) return [];
  const named = release.tracks.filter((t) => t.recordingId && t.title);
  const popular = named.filter((t) => t.popular);
  return (popular.length ? popular : named).slice(0, 2);
}

function toLabelCatalogTrack(
  album: LoadedAlbum,
  rel: LabelRelease,
  artistId: string | null,
  artistName: string,
  track: ReturnType<typeof pickAlbumHighlights>[number],
): CatalogTrack {
  return {
    artistName,
    artistMbid: artistId,
    trackName: track.title,
    trackMbid: track.recordingId,
    albumMbid: album.id,
    albumName: album.title,
    durationMs: track.durationMs,
    artworkUrl: buildImageProxyUrl(album.cover ?? rel.cover),
    preview_url: deezerPreviewSearchPath(artistName, track.title, track.durationMs),
    deezerAlbumId: null,
  };
}

function appendAlbumTracks(
  album: LoadedAlbum,
  rel: LabelRelease,
  blocked: Set<string>,
  tags: Set<string>,
  state: { tracks: CatalogTrack[]; seenRecs: Set<string>; artistCounts: Map<string, number> },
) {
  if (hasBlockedTag(album.genres, tags)) return;
  const artistName = album.artists[0]?.name || rel.artistName;
  const artistId = album.artistId || rel.artistId;
  if (matchesArtistKeys({ id: artistId, name: artistName }, blocked)) return;
  const aid = (artistId || artistName).toLowerCase();
  for (const track of pickAlbumHighlights(album)) {
    if (state.tracks.length >= EDITION_SIZE) break;
    const count = state.artistCounts.get(aid) ?? 0;
    if (state.seenRecs.has(track.recordingId) || count >= 2) continue;
    state.seenRecs.add(track.recordingId);
    state.artistCounts.set(aid, count + 1);
    state.tracks.push(toLabelCatalogTrack(album, rel, artistId, artistName, track));
  }
}

async function buildLabelTracks(
  userId: number,
  label: LabelData,
  tags: Set<string>,
): Promise<CatalogTrack[]> {
  const blocked = getBlockedArtistKeys(userId);
  const chosenReleases = selectLabelReleases(label.releases, blocked);
  const albums = await Promise.all(
    chosenReleases.map((rel) => getAlbumByMbid(rel.id).catch(() => null)),
  );
  const state = {
    tracks: [] as CatalogTrack[],
    seenRecs: new Set<string>(),
    artistCounts: new Map<string, number>(),
  };
  for (const [idx, album] of albums.entries()) {
    const rel = chosenReleases[idx];
    if (album && rel) appendAlbumTracks(album, rel, blocked, tags, state);
    if (state.tracks.length >= EDITION_SIZE) break;
  }
  return state.tracks;
}

async function playlistArtist(userId: number, mbid: string, tags: Set<string>) {
  if (!UUID_REGEX.test(mbid)) return null;
  const artist = await getArtistByMbid(mbid).catch((error: unknown) => {
    if (isMetadataNotFoundError(error)) return null;
    throw error;
  });
  if (
    !artist?.name ||
    matchesArtistKeys(artist, getBlockedArtistKeys(userId)) ||
    hasBlockedTag(artist.genres, tags)
  )
    return null;
  return artist;
}

function essentials(artist: Artist) {
  const tracks = artistCatalogTracks(artist, EDITION_SIZE);
  if (tracks.length < 5) return null;
  return {
    id: `artist-${artist.id}`,
    name: `${artist.name} Essentials`,
    description: `Essential tracks from ${artist.name}.`,
    coverStyle: "essentials" as const,
    image: selectBestArtistImage(artist.images)?.url ?? null,
    trackCount: tracks.length,
    tracks,
  };
}

function allowedEditions(index: PlaylistIndex, tags: Set<string>) {
  const hidden = new Set(
    tags.size
      ? index.genres.filter(({ name }) => tags.has(genreKey(name))).map(({ key }) => key)
      : [],
  );
  return (edition: PlaylistEdition) => !edition.genres.some((key) => hidden.has(key));
}

const priorities = {
  fresh: 1,
  now: 2,
  rising: 3,
  essentials: 4,
  blend: 5,
  era: 6,
  "deep-cuts": 7,
  decade: 8,
  year: 9,
  seasonal: 10,
} satisfies Record<PlaylistEdition["kind"], number>;
const priority = (edition: PlaylistEdition) => (edition.spotlight ? 0 : priorities[edition.kind]);

export function editorialOrder(a: PlaylistEdition, b: PlaylistEdition) {
  return priority(a) - priority(b) || (b.decade ?? b.year ?? 0) - (a.decade ?? a.year ?? 0);
}

export async function getArtistEditions(userId: number, mbid: string) {
  const tags = getBlockedTagKeys(userId);
  const artist = await playlistArtist(userId, mbid, tags);
  if (!artist) return [];
  const lead = essentials(artist);
  const results = lead ? [catalogCard(lead)] : [];
  try {
    const editorialIndex = await getEditorialIndex();
    if (editorialIndex?.playlists.length) {
      const links = await getEditorialArtistMembership(artist.id);
      if (Object.keys(links).length) {
        const allowed = createEditorialFilter(userId, tags);
        const matches = Object.entries(links).flatMap(([id, version]) => {
          const entry = editorialIndex.get(id);
          return entry && entry.version === version && allowed(entry) ? [entry] : [];
        });
        if (matches.length) {
          matches.sort((a, b) => a.tier - b.tier || a.name.localeCompare(b.name));
          return [...results, ...matches.slice(0, FOR_YOU_LIMIT).map(editorialCard)];
        }
      }
    }
    const links = await getArtistPlaylistMembership(artist.id);
    if (!Object.keys(links).length) return results;
    const index = await getPlaylistIndex();
    if (!index?.playlists.length) return results;
    const allowed = allowedEditions(index, tags);
    const matches = Object.entries(links).flatMap(([id, version]) => {
      const edition = index.get(id);
      return edition && edition.version === version && allowed(edition) ? [edition] : [];
    });
    return [...results, ...matches.sort(editorialOrder).slice(0, FOR_YOU_LIMIT).map(catalogCard)];
  } catch (error) {
    logger.info("discovery", "Featured playlists are unavailable", {
      reason: safeLogDiagnostic(error),
    });
    return results;
  }
}

async function resolveDynamicEdition(userId: number, id: string, tags: Set<string>) {
  if (id.startsWith("artist-")) {
    const artist = await playlistArtist(userId, id.slice(7), tags);
    const data = artist ? essentials(artist) : null;
    return data ? { kind: "artist" as const, data } : null;
  }
  if (id.startsWith("more-like-")) {
    const artist = await playlistArtist(userId, id.slice(10), tags);
    if (!artist) return null;
    const legacy = await getPlaylistIndex();
    const data = moreLike(artist, legacy?.genres ?? []);
    return data ? { kind: "more-like" as const, data } : null;
  }
  if (id.startsWith("label-") && UUID_REGEX.test(id.slice(6))) {
    const data = await resolveLabelSummary(id.slice(6));
    return data ? { kind: "label" as const, data } : null;
  }
  return undefined;
}

async function resolveEdition(userId: number, id: string, tags: Set<string>) {
  const dynamic = await resolveDynamicEdition(userId, id, tags);
  if (dynamic !== undefined) return dynamic;
  const editorial = await getEditorialIndex();
  const v2 = editorial?.get(id);
  if (editorial && v2) {
    return createEditorialFilter(userId, tags)(v2)
      ? { kind: "editorial" as const, data: v2 }
      : null;
  }
  const index = await getPlaylistIndex();
  const edition = index?.get(id);
  return index && edition && allowedEditions(index, tags)(edition)
    ? { kind: "legacy" as const, data: edition }
    : null;
}

export async function getCatalogCover(userId: number, id: string) {
  const resolved = await resolveEdition(userId, id, getBlockedTagKeys(userId));
  if (!resolved?.data) return null;
  if (resolved.kind === "editorial") {
    return catalogCover({
      id: resolved.data.id,
      name: resolved.data.name,
      image: resolved.data.image,
      coverStyle: resolved.data.coverStyle,
    });
  }
  return catalogCover(resolved.data);
}

export async function visibleEditionTracks(
  userId: number,
  tags: Set<string>,
  edition: PlaylistEdition,
) {
  const songs = await getPublishedTracks(edition);
  if (!songs) return [];
  const blocked = getBlockedArtistKeys(userId);
  return songs.filter(
    ({ artistId, artistName, genres }) =>
      !matchesArtistKeys({ id: artistId, name: artistName }, blocked) &&
      !hasBlockedTag(genres, tags),
  );
}

export async function visibleEditorialTracks(
  userId: number,
  tags: Set<string>,
  entry: EditorialEntry,
) {
  const doc = await getEditorialEdition(entry);
  if (!doc) return null;
  const blocked = getBlockedArtistKeys(userId);
  const tracks = doc.tracks.filter(
    ({ artistId, artistName, genres }) =>
      !matchesArtistKeys({ id: artistId, name: artistName }, blocked) &&
      !hasBlockedTag(genres, tags),
  );
  return { ...doc, tracks };
}

type ResolvedEdition = NonNullable<Awaited<ReturnType<typeof resolveEdition>>>;

const WEEKLY_ARCHETYPES = new Set(["fresh", "now", "rising", "seasonal"]);

const editionCadence = (kind: string): PlaylistUpdateCadence =>
  WEEKLY_ARCHETYPES.has(kind) ? "weekly" : "monthly";

function toResolvedPlaylist(
  id: string,
  name: string,
  description: string | null,
  cover: ReturnType<typeof catalogCover>,
  tracks: CatalogTrack[],
  updateCadence: PlaylistUpdateCadence | null = null,
) {
  return tracks.length ? { id, name, description, cover, tracks, updateCadence } : null;
}

async function loadEditorialCatalogPlaylist(
  userId: number,
  id: string,
  tags: Set<string>,
  entry: EditorialEntry,
) {
  const loaded = await visibleEditorialTracks(userId, tags, entry);
  if (!loaded?.tracks.length) return null;
  recordEditorialOpened(userId, entry.id);
  const cover = catalogCover({
    id: entry.id,
    name: entry.name,
    image: entry.image,
    coverStyle: entry.coverStyle,
  });
  return toResolvedPlaylist(
    id,
    entry.name,
    loaded.description || entry.description || null,
    cover,
    loaded.tracks.map(toCatalogTrack),
    editionCadence(entry.archetype),
  );
}

async function loadResolvedCatalogPlaylist(
  userId: number,
  id: string,
  tags: Set<string>,
  resolved: ResolvedEdition,
) {
  switch (resolved.kind) {
    case "editorial":
      return loadEditorialCatalogPlaylist(userId, id, tags, resolved.data);
    case "legacy": {
      const tracks = (await visibleEditionTracks(userId, tags, resolved.data)).map(toCatalogTrack);
      return toResolvedPlaylist(
        id,
        resolved.data.name,
        null,
        catalogCover(resolved.data),
        tracks,
        editionCadence(resolved.data.kind),
      );
    }
    case "artist":
      return toResolvedPlaylist(
        id,
        resolved.data.name,
        resolved.data.description,
        catalogCover(resolved.data),
        resolved.data.tracks,
      );
    case "label": {
      const tracks = await buildLabelTracks(userId, resolved.data.label, tags);
      return toResolvedPlaylist(
        id,
        resolved.data.name,
        resolved.data.description,
        catalogCover(resolved.data),
        tracks,
      );
    }
    case "more-like": {
      const { tracks, listenBrainzSeed } = await buildMoreLikeTracks(
        resolved.data.seed,
        resolved.data.key,
        playlistTaste(userId),
        Math.floor(Date.now() / WEEK),
      );
      const playlist = toResolvedPlaylist(
        id,
        resolved.data.name,
        resolved.data.description,
        catalogCover(resolved.data),
        tracks,
        "weekly",
      );
      return playlist && { ...playlist, listenBrainzSeed };
    }
  }
}

export async function getCatalogPlaylist(userId: number, id: string) {
  const tags = getBlockedTagKeys(userId);
  const resolved = await resolveEdition(userId, id, tags);
  if (!resolved) return null;
  return loadResolvedCatalogPlaylist(userId, id, tags, resolved);
}

function tierSearchBoost(tier: number) {
  if (tier === 1) return 0.3;
  if (tier === 2) return 0.15;
  return 0;
}

function scoreEditorialSearchHit(entry: EditorialEntry, query: SearchQuery) {
  const nameMatch = matchQuality(query, entry.name);
  const regionMatch = entry.region ? matchQuality(query, entry.region) : MATCH.none;
  const descMatch = entry.description ? matchQuality(query, entry.description) : MATCH.none;
  const facetTexts = [...entry.moods, ...entry.moments, ...entry.genres, ...entry.channels].map(
    (key) => key.replaceAll("-", " "),
  );
  const facetMatch = facetTexts.reduce<number>(
    (best, text) => Math.max(best, matchQuality(query, text)),
    MATCH.none,
  );
  const best = Math.max(nameMatch * 2.0, regionMatch * 1.4, facetMatch * 1.2, descMatch * 0.9);
  return best > MATCH.none ? best + tierSearchBoost(entry.tier) : 0;
}

function searchEditorialCatalog(
  editorial: EditorialIndex,
  userId: number,
  taste: Taste,
  query: SearchQuery,
  limit: number,
) {
  const profile = buildEditorialProfile(userId, taste);
  const hits: { card: ReturnType<typeof catalogCard>; score: number }[] = [];
  for (const entry of editorial.playlists) {
    if (!isEditorialAllowed(entry, profile)) continue;
    const score = scoreEditorialSearchHit(entry, query);
    if (score > 0) hits.push({ card: editorialCard(entry), score });
  }
  return hits
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ card }) => card);
}

export async function catalogSearch(userId: number, query: SearchQuery, limit: number) {
  const taste = playlistTaste(userId);
  const editorial = await getEditorialIndex();
  if (editorial?.playlists.length) {
    return searchEditorialCatalog(editorial, userId, taste, query, limit);
  }

  const index = await getPlaylistIndex();
  if (!index) return [];
  const allowed = allowedEditions(index, taste.tags);
  const hits = [];
  for (const summary of await personalEditions(index.genres, taste)) {
    const quality = matchQuality(query, summary.name);
    if (quality > MATCH.none) hits.push({ summary, quality });
  }
  for (const summary of index.playlists) {
    if (!allowed(summary)) continue;
    const quality = matchQuality(query, summary.name);
    if (quality > MATCH.none) hits.push({ summary, quality });
  }
  return hits
    .sort((a, b) => b.quality - a.quality)
    .slice(0, limit)
    .map(({ summary }) => catalogCard(summary));
}

function availableGenres(index: PlaylistIndex, tags: Set<string>) {
  return index.genres.filter(({ name }) => !tags.has(genreKey(name)));
}

function rankGenres(available: PlaylistGenre[], taste: Taste, week: number) {
  const affinity = (genre: PlaylistGenre) => taste.genres.get(genreKey(genre.name)) ?? 0;
  const favorites = available
    .filter((genre) => affinity(genre) > 0)
    .sort((a, b) => affinity(b) - affinity(a));
  const nearby = new Set(favorites.slice(0, 5).flatMap(({ related }) => related));
  const neighbors = available.filter((genre) => nearby.has(genre.key));
  const explore = available
    .map((genre) => ({ genre, order: seededRandom(`${week}:${genre.key}`)() }))
    .sort((a, b) => a.order - b.order)
    .map(({ genre }) => genre);
  return [
    ...new Set([
      ...favorites.slice(0, 4),
      ...neighbors.slice(0, 3),
      ...available.slice(0, 4),
      ...explore.slice(0, 3),
      ...favorites,
      ...neighbors,
      ...explore,
    ]),
  ];
}

async function personalEditions(genres: PlaylistGenre[], taste: Taste) {
  const seeds = taste.seeds.filter((id) => UUID_REGEX.test(id)).slice(0, 8);
  if (!seeds.length) return [];
  const cached = await getCachedArtistsByMbid(seeds);
  const editions: NonNullable<ReturnType<typeof moreLike>>[] = [];
  for (const id of seeds) {
    const artist = cached.get(id);
    if (
      !artist ||
      !artist.name ||
      hasBlockedTag(artist.genres, taste.tags) ||
      matchesArtistKeys(artist, taste.blocked)
    )
      continue;
    const edition = moreLike(artist, genres);
    if (edition && !editions.some((other) => other.key && other.key === edition.key))
      editions.push(edition);
    if (editions.length === 3) break;
  }
  return editions;
}

function inSeason(edition: PlaylistEdition) {
  return edition.spotlight || (edition.kind !== "year" && edition.kind !== "seasonal");
}

async function recommendedEditions(
  index: PlaylistIndex,
  userId: number,
  ranked: PlaylistGenre[],
  taste: Taste,
  week: number,
  limit: number,
  allowed: ReturnType<typeof allowedEditions>,
) {
  const seen = favoritePlaylistIds(userId, "discovery");
  const picks: Summary[] = [];
  const add = (pick: Summary | undefined) => {
    if (!pick || seen.has(pick.id) || picks.length === limit) return;
    seen.add(pick.id);
    picks.push(pick);
  };
  const personal = await personalEditions(ranked, taste);
  const globals = index.playlists.filter((entry) => !entry.genres.length && inSeason(entry));
  const options = (genre: PlaylistGenre) =>
    index
      .forGenre(genre.key)
      .filter((entry) => allowed(entry) && inSeason(entry) && !seen.has(entry.id));
  const top = ranked.slice(0, 5);
  const features = [...top.flatMap(options), ...globals];
  const styles = ["essentials", "now", "blend", "rising", "deep-cuts", "era", "fresh"] as const;
  const spotlight = (kind: "seasonal" | "year") =>
    features.find((entry) => entry.kind === kind && entry.spotlight && !seen.has(entry.id));
  const pickFor = (genre: PlaylistGenre, i: number) => {
    const editions = options(genre);
    const era = taste.eras.find((entry) => entry.key === genreKey(genre.name));
    const preferred = era && editions.find(({ decade }) => decade === era.decade);
    const style = styles[(i + week) % styles.length];
    const regular = editions.filter((entry) => !entry.spotlight);
    const random = seededRandom(`${week}:${userId}:${genre.key}`);
    return (
      preferred ??
      regular.find(({ kind }) => kind === style) ??
      regular[Math.floor(random() * regular.length)]
    );
  };
  const featured = [
    [
      personal[0],
      spotlight("seasonal"),
      features.find((entry) => entry.kind === "fresh" && !seen.has(entry.id)),
    ],
    [spotlight("year")],
    [personal[1]],
    [globals.find((entry) => entry.kind === "now")],
    [features.find((entry) => entry.kind === "rising" && !seen.has(entry.id))],
    [personal[2]],
    ...globals.filter((entry) => !entry.spotlight).map((entry) => [entry]),
    ...top.map((genre) =>
      options(genre)
        .filter((entry) => !entry.spotlight)
        .sort(editorialOrder)
        .slice(0, 3),
    ),
  ];
  for (const [i, genre] of ranked.entries()) {
    add(pickFor(genre, i));
    featured[i]?.forEach(add);
    if (picks.length === limit) break;
  }
  for (const pick of personal) add(pick);
  for (const pick of [...globals.sort(editorialOrder), ...features]) {
    if (picks.length === limit) break;
    if (!pick.spotlight || limit > FOR_YOU_LIMIT || ranked.length < 2) add(pick);
  }
  return picks.map(catalogCard);
}

export type EditorialSelection = {
  index: EditorialIndex;
  legacyGenres: PlaylistGenre[];
  profile: EditorialProfile;
  taste: Taste | null;
  tags: Set<string>;
  scored: ScoredEditorial[];
  now: number;
  day: number;
  week: number;
  recommendations: (limit?: number) => Promise<ReturnType<typeof catalogCard>[]>;
};

export async function editorialSelection(
  userId: number,
  personalize: boolean,
  timeZone?: string,
): Promise<EditorialSelection | null> {
  const index = await getEditorialIndex();
  if (!index?.playlists.length) return null;
  const now = Date.now();
  const week = Math.floor((now - 86_400_000) / WEEK);
  const taste = personalize ? playlistTaste(userId, now) : null;
  const tags = taste?.tags ?? getBlockedTagKeys(userId);
  const profile = buildEditorialProfile(userId, taste, now, timeZone);
  const { day, scored } = rankEditorial(index, profile, now);
  const legacyGenres: PlaylistGenre[] = [];
  const recommendations = async (limit = FOR_YOU_LIMIT) => {
    const picks: ReturnType<typeof catalogCard>[] = [];
    const seen = new Set(profile.engagedPlaylists);
    const personal = taste ? await personalEditions(legacyGenres, taste) : [];
    const eligible = scored.filter(
      ({ entry, ring }) =>
        entry.tier <= 2 &&
        (ring === "core" || ring === "adjacent") &&
        (entry.spotlight || (entry.archetype !== "seasonal" && entry.archetype !== "year")) &&
        !seen.has(entry.id),
    );
    const archetypeCount = new Map<string, number>();
    let personalIdx = 0;
    for (const { entry } of eligible) {
      if (picks.length >= limit) break;
      const personalPick = picks.length % 4 === 2 ? personal[personalIdx] : undefined;
      if (personalPick) {
        personalIdx += 1;
        if (!seen.has(personalPick.id)) {
          seen.add(personalPick.id);
          picks.push(catalogCard(personalPick));
          if (picks.length >= limit) break;
        }
      }
      const count = archetypeCount.get(entry.archetype) ?? 0;
      if (limit <= FOR_YOU_LIMIT && count >= 3) continue;
      archetypeCount.set(entry.archetype, count + 1);
      seen.add(entry.id);
      picks.push(editorialCard(entry));
    }
    return picks.slice(0, limit);
  };

  return { index, legacyGenres, profile, taste, tags, scored, now, day, week, recommendations };
}

function decadeCategories(index: PlaylistIndex, ranked: PlaylistGenre[], category?: string) {
  const decades = new Map<number, Summary[]>();
  const add = (decade: number, entry: PlaylistEdition) => {
    if (category && category !== `decade-${decadeLabel(decade)}`) return;
    const picks = decades.get(decade) ?? [];
    if (picks.length < (category ? GENRE_LIMIT : 1)) picks.push(entry);
    decades.set(decade, picks);
  };
  if (category) {
    for (const edition of index.playlists) {
      if (edition.year && !edition.genres.length) add(Math.floor(edition.year / 10) * 10, edition);
    }
  }
  for (const genre of ranked) {
    for (const edition of index.forGenre(genre.key)) {
      if (edition.decade) add(edition.decade, edition);
    }
  }
  return [...decades]
    .sort(([a], [b]) => b - a)
    .map(([decade, picks]) => ({
      id: `decade-${decadeLabel(decade)}`,
      name: decadeLabel(decade),
      group: "decade" as const,
      playlists: picks.map(catalogCard),
    }));
}

function browseCategories(
  index: PlaylistIndex,
  ranked: PlaylistGenre[],
  allowed: ReturnType<typeof allowedEditions>,
  category?: string,
) {
  const categories = [];
  if (!category || category.startsWith("genre-")) {
    const selected = category
      ? ranked.filter(({ key }) => category === `genre-${key}`)
      : ranked.slice(0, GENRE_LIMIT);
    const essentialsFor = (key: string) =>
      index.forGenre(key).find((entry) => entry.kind === "essentials" && allowed(entry));
    for (const genre of selected) {
      const editions = category
        ? index.forGenre(genre.key).filter(allowed).sort(editorialOrder)
        : [essentialsFor(genre.key)];
      if (category) editions.push(...genre.related.map(essentialsFor));
      categories.push({
        id: `genre-${genre.key}`,
        name: genre.name,
        group: "genre" as const,
        playlists: editions.flatMap((entry) => (entry ? [catalogCard(entry)] : [])),
      });
    }
  }
  if (!category || category.startsWith("decade-"))
    categories.push(...decadeCategories(index, ranked, category));
  return categories;
}

export async function catalogSelection(userId: number, personalize: boolean) {
  const index = await getPlaylistIndex();
  if (!index) return null;
  const now = Date.now();
  const taste = personalize ? playlistTaste(userId, now) : null;
  const tags = taste?.tags ?? getBlockedTagKeys(userId);
  const week = Math.floor((now - 86_400_000) / WEEK);
  const genres = availableGenres(index, tags);
  const ranked = taste ? rankGenres(genres, taste, week) : genres;
  const allowed = allowedEditions(index, tags);
  const recommendations = (limit = FOR_YOU_LIMIT) =>
    taste ? recommendedEditions(index, userId, ranked, taste, week, limit, allowed) : [];
  return { index, ranked, allowed, recommendations, taste, tags, week };
}

function editorialChannelShelfCategories(v2: EditorialSelection, category?: string) {
  const categories = [];
  for (const ch of v2.index.channels) {
    const id = `channel-${ch.key}`;
    if (category && category !== id && category !== `genre-${ch.key}`) continue;
    const playlists = v2.scored
      .filter(({ entry }) => entry.channels.includes(ch.key))
      .slice(0, category ? GENRE_LIMIT : 1)
      .map(({ entry }) => editorialCard(entry));
    if (playlists.length)
      categories.push({ id, name: ch.name, group: "genre" as const, playlists });
  }
  return categories;
}

function editorialMoodShelfCategories(v2: EditorialSelection, category?: string) {
  const categories = [];
  for (const mood of v2.index.moods.slice(0, 16)) {
    const id = `mood-${mood}`;
    if (category && category !== id) continue;
    const playlists = v2.scored
      .filter(({ entry }) => entry.moods.includes(mood))
      .slice(0, category ? GENRE_LIMIT : 1)
      .map(({ entry }) => editorialCard(entry));
    if (playlists.length) categories.push({ id, name: mood, group: "mood" as const, playlists });
  }
  return categories;
}

async function getEditorialCatalogShelf(
  v2: EditorialSelection,
  scope: ShelfScope,
  category?: string,
) {
  const forYou =
    !category || category === "for-you"
      ? await v2.recommendations(category ? 60 : FOR_YOU_LIMIT)
      : [];
  if (scope !== "all") return { forYou, categories: [] };
  const includeChannels =
    !category || category.startsWith("channel-") || category.startsWith("genre-");
  const includeMoods = !category || category.startsWith("mood-");
  const categories = [
    ...(includeChannels ? editorialChannelShelfCategories(v2, category) : []),
    ...(includeMoods ? editorialMoodShelfCategories(v2, category) : []),
  ];
  return { forYou, categories };
}

export async function getCatalogShelf(
  userId: number,
  scope: ShelfScope = "all",
  category?: string,
) {
  const v2 = await editorialSelection(userId, !category?.startsWith("genre-"));
  if (v2) return getEditorialCatalogShelf(v2, scope, category);

  const selection = await catalogSelection(userId, !category?.startsWith("genre-"));
  if (!selection) return { forYou: [], categories: [] };
  const { index, ranked, allowed, recommendations } = selection;
  const forYou =
    !category || category === "for-you" ? await recommendations(category ? 60 : FOR_YOU_LIMIT) : [];
  const categories = scope === "all" ? browseCategories(index, ranked, allowed, category) : [];
  return { forYou, categories };
}

export async function getPlaylistDirectory(userId: number) {
  const tags = getBlockedTagKeys(userId);
  const editorial = await getEditorialIndex();
  if (editorial?.playlists.length) {
    const byGenre = new Map<string, Set<number>>();
    for (const entry of editorial.playlists) {
      for (const g of entry.genres) {
        if (tags.has(genreKey(g))) continue;
        const set = byGenre.get(g) ?? new Set<number>();
        if (entry.decade) set.add(entry.decade);
        byGenre.set(g, set);
      }
    }
    return [...byGenre.entries()]
      .map(([key, decades]) => ({
        key,
        name: key.replaceAll("-", " ").replace(/\b\w/g, (c) => c.toUpperCase()),
        decades: [...decades].sort((a, b) => a - b),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  const index = await getPlaylistIndex();
  if (!index) return [];
  return availableGenres(index, tags).map(({ key, name }) => ({
    key,
    name,
    decades: index.forGenre(key).flatMap(({ decade }) => (decade ? [decade] : [])),
  }));
}
