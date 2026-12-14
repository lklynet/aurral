import { artistProbeKeys, matchesArtistKeys, isSameArtist } from "../../../lib/artistMatch.ts";
import { genreKey } from "../../../lib/genreKey.ts";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import { deezerPreviewSearchPath } from "../../../lib/deezerPreview.ts";
import { logger, safeLogDiagnostic } from "../logger.ts";
import { favoritePlaylistIds } from "../catalogFavorites.ts";
import { matchQuality, MATCH, type SearchQuery } from "../../../lib/searchText.ts";
import { buildImageProxyUrl } from "../imageProxyService.ts";
import { selectBestArtistImage } from "../imageRanking.ts";
import {
  getArtistByMbid,
  getCachedArtistsByMbid,
  getPlaylistPool,
  getPlaylistIndex,
  getPublishedTracks,
  getArtistPlaylistMembership,
  isMetadataNotFoundError,
} from "../providers/metadataProvider.ts";
import {
  EDITION_SIZE,
  type PlaylistIndex,
  type PlaylistEdition,
  type PlaylistGenre,
  type PlaylistPool,
  type PublishedTrack,
} from "../providers/metadataMappers.ts";
import { browseCoverStyle, browseCoverUrl } from "./browseCovers.ts";
import { artistCatalogTracks, type CatalogTrack } from "./discoveryPlaylists.ts";
import { getBlockedArtistKeys } from "./feedback.ts";
import { getBlockedTagKeys, hasBlockedTag } from "./blockedTags.ts";
import { seededRandom } from "./mixes.ts";
import { playlistTaste } from "./playlistTaste.ts";
import { decadeLabel, type ShelfScope } from "../../../lib/browsePlaylists.ts";

const WEEK = 7 * 86_400_000;
const ROTATION_WEEKS = 5;
const GENRE_LIMIT = 32;
const FOR_YOU_LIMIT = 12;

type Summary = {
  kind?: PlaylistEdition["kind"];
  id: string;
  name: string;
  image: string | null;
  trackCount?: number;
};

function catalogCover({ id, name, image, kind }: Summary) {
  return { title: name, ...browseCoverStyle("discovery", id, kind), artist: null, image };
}

export function catalogCard(summary: Summary) {
  return {
    provider: "discovery" as const,
    id: summary.id,
    name: summary.name,
    description: null,
    curator: "Aurral",
    artworkUrl: browseCoverUrl("discovery", summary.id, catalogCover(summary)),
    trackCount: summary.trackCount ?? EDITION_SIZE,
  };
}

type Artist = NonNullable<Awaited<ReturnType<typeof getArtistByMbid>>>;

function moreLike(artist: Artist, genres: PlaylistGenre[]) {
  const keys = new Set(artist.genres.map(genreKey));
  const genre = genres
    .filter((entry) => keys.has(genreKey(entry.name)))
    .sort((a, b) => a.artists - b.artists)[0];
  if (!genre) return null;
  return {
    id: `more-like-${artist.id}`,
    name: `More Like ${artist.name}`,
    image: selectBestArtistImage(artist.images)?.url ?? null,
    trackCount: EDITION_SIZE,
    key: genre.key,
    seed: artist,
  };
}

type Taste = ReturnType<typeof playlistTaste>;

function toCatalogTrack(track: PublishedTrack): CatalogTrack {
  return {
    artistName: track.artistName,
    artistMbid: track.artistId,
    trackName: track.title,
    trackMbid: track.recordingId,
    albumMbid: track.albumId,
    albumName: track.albumTitle,
    durationMs: track.durationMs,
    artworkUrl: buildImageProxyUrl(track.cover),
    preview_url: deezerPreviewSearchPath(track.artistName, track.title, track.durationMs),
    deezerAlbumId: null,
  };
}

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
    const key = `more-like-${seed.id}:${artist.id}`;
    const offset = Math.floor(seededRandom(key)() * ROTATION_WEEKS);
    const random = seededRandom(`${key}:${Math.floor((week + offset) / ROTATION_WEEKS)}`);
    const overlap = artist.genres.filter((name) => sharedGenres.has(genreKey(name))).length;
    let score =
      (-Math.log(Math.max(random(), Number.EPSILON)) * (1 + rank / 12)) / Math.max(1, overlap ** 2);
    if (artistProbeKeys(artist).some((key) => taste.artistWeights.has(key))) score *= 5;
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

async function resolveEdition(userId: number, id: string, tags: Set<string>) {
  if (id.startsWith("artist-")) {
    const artist = await playlistArtist(userId, id.slice(7), tags);
    return artist && essentials(artist);
  }
  if (id.startsWith("more-like-")) {
    const artist = await playlistArtist(userId, id.slice(10), tags);
    return artist && moreLike(artist, (await getPlaylistIndex())?.genres ?? []);
  }
  const index = await getPlaylistIndex();
  const edition = index?.get(id);
  return index && edition && allowedEditions(index, tags)(edition) ? edition : null;
}

export async function getCatalogCover(userId: number, id: string) {
  const edition = await resolveEdition(userId, id, getBlockedTagKeys(userId));
  return edition && catalogCover(edition);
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

export async function getCatalogPlaylist(userId: number, id: string) {
  const tags = getBlockedTagKeys(userId);
  const summary = await resolveEdition(userId, id, tags);
  if (!summary) return null;
  let tracks: CatalogTrack[];
  if ("version" in summary) {
    tracks = (await visibleEditionTracks(userId, tags, summary)).map(toCatalogTrack);
  } else if ("tracks" in summary) {
    tracks = summary.tracks;
  } else {
    const pool = await getPlaylistPool(summary.key);
    if (!pool) return null;
    tracks = drawRelated(pool, summary.seed, playlistTaste(userId), Math.floor(Date.now() / WEEK));
  }
  return tracks.length
    ? { id, name: summary.name, description: null, cover: catalogCover(summary), tracks }
    : null;
}

export async function catalogSearch(userId: number, query: SearchQuery, limit: number) {
  const index = await getPlaylistIndex();
  if (!index) return [];
  const taste = playlistTaste(userId);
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

async function personalEditions(genres: PlaylistGenre[], taste: ReturnType<typeof playlistTaste>) {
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
    if (edition && !editions.some((other) => other.key === edition.key)) editions.push(edition);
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

export async function getCatalogShelf(
  userId: number,
  scope: ShelfScope = "all",
  category?: string,
) {
  const selection = await catalogSelection(userId, !category?.startsWith("genre-"));
  if (!selection) return { forYou: [], categories: [] };
  const { index, ranked, allowed, recommendations } = selection;
  const forYou =
    !category || category === "for-you" ? await recommendations(category ? 60 : FOR_YOU_LIMIT) : [];
  const categories = scope === "all" ? browseCategories(index, ranked, allowed, category) : [];
  return { forYou, categories };
}

export async function getPlaylistDirectory(userId: number) {
  const index = await getPlaylistIndex();
  if (!index) return [];
  return availableGenres(index, getBlockedTagKeys(userId)).map(({ key, name }) => ({
    key,
    name,
    decades: index.forGenre(key).flatMap(({ decade }) => (decade ? [decade] : [])),
  }));
}
