import { matchesArtistKeys, isSameArtist } from "../../../lib/artistMatch.ts";
import { genreKey } from "../../../lib/genreKey.ts";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import { deezerPreviewSearchPath } from "../../../lib/deezerPreview.ts";
import { favoritePlaylistIds } from "../catalogFavorites.ts";
import { matchQuality, MATCH, type SearchQuery } from "../searchText.ts";
import { buildImageProxyUrl } from "../imageProxyService.ts";
import { selectBestArtistImage } from "../imageRanking.ts";
import {
  getArtistByMbid,
  getCachedArtistsByMbid,
  getPlaylistPool,
  getPlaylistPoolIndex,
  isMetadataNotFoundError,
} from "../providers/metadataProvider.ts";
import type { PlaylistEdition, PlaylistGenre, PlaylistPool } from "../providers/metadataMappers.ts";
import { browseCoverStyle, browseCoverUrl } from "./browseCovers.ts";
import { artistCatalogTracks, type CatalogTrack } from "./discoveryPlaylists.ts";
import { getBlockedArtistKeys } from "./feedback.ts";
import { getBlockedTagKeys, hasBlockedTag } from "./blockedTags.ts";
import { seededRandom } from "./mixes.ts";
import { playlistTaste } from "./playlistTaste.ts";
import { decadeLabel, type ShelfScope } from "../../../lib/browsePlaylists.ts";

const SIZE = 30;
const WEEK = 7 * 86_400_000;
const ROTATION_WEEKS = 5;
const GENRE_LIMIT = 32;
const FOR_YOU_LIMIT = 12;

type Summary = { id: string; name: string; image: string | null; trackCount: number };

function describe(genre: PlaylistGenre, { kind: edition, image }: PlaylistEdition) {
  const era = typeof edition === "number";
  return {
    id: `${era ? `${edition}s` : edition}-${genre.key}`,
    name: era
      ? `${decadeLabel(edition)} ${genre.name}`
      : `${genre.name} ${edition === "essentials" ? "Essentials" : "Deep Cuts"}`,
    image,
    trackCount: SIZE,
  };
}

function catalogCover({ id, name, image }: Summary) {
  return { title: name, ...browseCoverStyle("discovery", id), artist: null, image };
}

function card(summary: Summary) {
  return {
    provider: "discovery" as const,
    id: summary.id,
    name: summary.name,
    description: null,
    curator: "Aurral",
    artworkUrl: browseCoverUrl("discovery", summary.id, catalogCover(summary)),
    trackCount: summary.trackCount,
  };
}

function editionTracks(
  tracks: PlaylistPool["artists"][number]["tracks"],
  edition: PlaylistEdition["kind"],
) {
  if (typeof edition === "number")
    return tracks.filter(({ year }) => year && year >= edition && year < edition + 10);
  return edition === "deep-cuts" ? tracks.slice(2) : tracks.slice(0, 2);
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
    trackCount: SIZE,
    key: genre.key,
    seed: artist,
    edition: { kind: "essentials", artistId: null, image: null } satisfies PlaylistEdition,
  };
}

export function drawEdition(
  pool: PlaylistPool,
  id: string,
  { kind: edition, artistId }: PlaylistEdition,
  blocked: Set<string>,
  tags: Set<string>,
  now: number,
  similar?: { seed: Artist; familiar: ReadonlyMap<string, number> },
) {
  const neighbors = new Set(similar?.seed.similar.map(({ id }) => id));
  const sharedGenres = new Set(similar?.seed.genres.map(genreKey));
  const week = Math.floor(now / WEEK);
  const choices = pool.artists.flatMap((artist, rank) => {
    if (matchesArtistKeys(artist, blocked) || hasBlockedTag(artist.genres, tags)) return [];
    if (similar && isSameArtist(artist, similar.seed)) return [];
    const tracks = editionTracks(artist.tracks, edition);
    if (!tracks.length) return [];
    const seed = `${id}:${artist.id}`;
    const offset = Math.floor(seededRandom(seed)() * ROTATION_WEEKS);
    const rotation = Math.floor((week + offset) / ROTATION_WEEKS);
    const random = seededRandom(`${seed}:${rotation}`);
    const weight = 1 + rank / (edition === "deep-cuts" ? 60 : 12);
    let score = -Math.log(Math.max(random(), Number.EPSILON)) * weight;
    if (similar) {
      const overlap = artist.genres.filter((name) => sharedGenres.has(genreKey(name))).length;
      score /= Math.max(1, overlap ** 2);
      if (similar.familiar.has(artist.name.trim().toLowerCase())) score *= 5;
      if (neighbors.has(artist.id)) score -= 100;
    }
    const track = tracks[Math.floor(random() * tracks.length)];
    return track ? [{ artist, track, score: artist.id === artistId ? -1 : score }] : [];
  });
  const recordings = new Set<string>();
  const artists = new Set<string>();
  const tracks: CatalogTrack[] = [];
  for (const { artist, track } of choices.sort((a, b) => a.score - b.score)) {
    if (artists.has(artist.id) || recordings.has(track.recordingId)) continue;
    artists.add(artist.id);
    recordings.add(track.recordingId);
    tracks.push({
      artistName: artist.name,
      artistMbid: artist.id,
      trackName: track.title,
      trackMbid: track.recordingId,
      albumMbid: track.albumId,
      albumName: track.albumTitle,
      durationMs: track.durationMs,
      artworkUrl: buildImageProxyUrl(track.cover),
      preview_url: deezerPreviewSearchPath(artist.name, track.title, track.durationMs),
      deezerAlbumId: null,
    });
    if (tracks.length === SIZE) break;
  }
  const opener = Math.floor(seededRandom(`${id}:opener:${week}`)() * Math.min(tracks.length, 6));
  if (opener) tracks.unshift(...tracks.splice(opener, 1));
  return tracks;
}

async function playlistArtist(userId: number, mbid: string) {
  if (!UUID_REGEX.test(mbid)) return null;
  const artist = await getArtistByMbid(mbid).catch((error: unknown) => {
    if (isMetadataNotFoundError(error)) return null;
    throw error;
  });
  if (
    !artist?.name ||
    matchesArtistKeys(artist, getBlockedArtistKeys(userId)) ||
    hasBlockedTag(artist.genres, getBlockedTagKeys(userId))
  )
    return null;
  return artist;
}

async function artistEdition(userId: number, mbid: string, related = false) {
  const artist = await playlistArtist(userId, mbid);
  if (!artist) return null;
  if (related) return moreLike(artist, (await getPlaylistPoolIndex())?.genres ?? []);
  const tracks = artistCatalogTracks(artist, SIZE);
  if (tracks.length < 5) return null;
  return {
    id: `artist-${mbid}`,
    name: `${artist.name} Essentials`,
    image: selectBestArtistImage(artist.images)?.url ?? null,
    trackCount: tracks.length,
    tracks,
  };
}

export async function getArtistEditions(userId: number, mbid: string) {
  const edition = await artistEdition(userId, mbid);
  return edition ? [card(edition)] : [];
}

async function resolveEdition(userId: number, id: string) {
  if (id.startsWith("more-like-")) return artistEdition(userId, id.slice(10), true);
  if (id.startsWith("artist-")) return artistEdition(userId, id.slice(7));
  const match = /^(essentials|deep-cuts|\d{3}0s)-([a-z0-9-]+)$/.exec(id);
  const key = match?.[2];
  if (!key) return null;
  const genre = (await getPlaylistPoolIndex())?.get(key);
  if (!genre || getBlockedTagKeys(userId).has(genreKey(genre.name))) return null;
  const edition = genre.editions.find((value) => describe(genre, value).id === id);
  return edition === undefined ? null : { ...describe(genre, edition), key: genre.key, edition };
}

export async function getCatalogCover(userId: number, id: string) {
  const edition = await resolveEdition(userId, id);
  return edition && catalogCover(edition);
}

export async function getCatalogPlaylist(userId: number, id: string) {
  const summary = await resolveEdition(userId, id);
  if (!summary) return null;
  let tracks: CatalogTrack[];
  if ("tracks" in summary) tracks = summary.tracks;
  else {
    const pool = await getPlaylistPool(summary.key);
    if (!pool) return null;
    tracks = drawEdition(
      pool,
      id,
      summary.edition,
      getBlockedArtistKeys(userId),
      getBlockedTagKeys(userId),
      Date.now(),
      "seed" in summary
        ? { seed: summary.seed, familiar: playlistTaste(userId).artists }
        : undefined,
    );
  }
  return tracks.length
    ? { id, name: summary.name, description: null, cover: catalogCover(summary), tracks }
    : null;
}

export async function catalogSearch(userId: number, query: SearchQuery, limit: number) {
  const genres = (await getPlaylistPoolIndex())?.genres ?? [];
  const taste = playlistTaste(userId);
  const { tags } = taste;
  const hits = [];
  for (const summary of await personalEditions(genres, taste)) {
    const quality = matchQuality(query, summary.name);
    if (quality > MATCH.none) hits.push({ summary, quality });
  }
  for (const genre of genres) {
    if (tags.has(genreKey(genre.name))) continue;
    for (const edition of genre.editions) {
      const summary = describe(genre, edition);
      const quality = matchQuality(query, summary.name);
      if (quality > MATCH.none) hits.push({ summary, quality });
    }
  }
  return hits
    .sort((a, b) => b.quality - a.quality)
    .slice(0, limit)
    .map(({ summary }) => card(summary));
}

function rankGenres(index: PlaylistGenre[], taste: ReturnType<typeof playlistTaste>, week: number) {
  const available = index.filter((genre) => !taste.tags.has(genreKey(genre.name)));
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

async function recommendedEditions(
  userId: number,
  ranked: PlaylistGenre[],
  taste: ReturnType<typeof playlistTaste>,
  week: number,
) {
  const seen = favoritePlaylistIds(userId, "discovery");
  const forYou = [];
  for (const genre of ranked) {
    const options = genre.editions.filter((edition) => !seen.has(describe(genre, edition).id));
    if (!options.length) continue;
    const key = genreKey(genre.name);
    const era = taste.eras.find(
      (era) => era.key === key && options.some(({ kind }) => kind === era.decade),
    );
    const random = seededRandom(`${week}:${userId}:${genre.key}`);
    const preferred = options.find(({ kind }) => kind === era?.decade);
    const edition =
      preferred ?? options[random() < 0.5 ? 0 : Math.floor(random() * options.length)];
    if (edition) forYou.push(card(describe(genre, edition)));
    if (forYou.length >= FOR_YOU_LIMIT) break;
  }
  const personal = await personalEditions(ranked, taste);
  for (const [index, edition] of personal.filter(({ id }) => !seen.has(id)).entries()) {
    forYou.splice(1 + index * 4, 0, card(edition));
  }
  return forYou.slice(0, FOR_YOU_LIMIT);
}

function decadeCategories(ranked: PlaylistGenre[], category?: string) {
  const decades = new Map<number, Summary[]>();
  for (const genre of ranked) {
    for (const edition of genre.editions) {
      const decade = edition.kind;
      if (typeof decade !== "number") continue;
      if (category && category !== `decade-${decadeLabel(decade)}`) continue;
      const picks = decades.get(decade) ?? [];
      if (picks.length < (category ? GENRE_LIMIT : 1)) picks.push(describe(genre, edition));
      decades.set(decade, picks);
    }
  }
  return [...decades]
    .sort(([a], [b]) => b - a)
    .map(([decade, picks]) => ({
      id: `decade-${decadeLabel(decade)}`,
      name: decadeLabel(decade),
      group: "decade" as const,
      playlists: picks.map(card),
    }));
}

export async function getCatalogShelf(
  userId: number,
  scope: ShelfScope = "all",
  category?: string,
) {
  const index = (await getPlaylistPoolIndex())?.genres ?? [];
  const now = Date.now();
  const taste = playlistTaste(userId, now);
  const week = Math.floor(now / WEEK);
  const ranked = rankGenres(index, taste, week);
  const forYou =
    !category || category === "for-you"
      ? await recommendedEditions(userId, ranked, taste, week)
      : [];
  const categories = [];
  if (scope === "all") {
    const byKey = new Map(ranked.map((genre) => [genre.key, genre]));
    const selected = category
      ? ranked.filter(({ key }) => category === `genre-${key}`)
      : ranked.slice(0, GENRE_LIMIT);
    for (const genre of selected) {
      const adjacent = category ? genre.related.flatMap((key) => byKey.get(key) ?? []) : [];
      const editions = category ? genre.editions : genre.editions.slice(0, 1);
      categories.push({
        id: `genre-${genre.key}`,
        name: genre.name,
        group: "genre" as const,
        playlists: [
          ...editions.map((edition) => card(describe(genre, edition))),
          ...adjacent.flatMap((neighbor) => {
            const essential = neighbor.editions.find(({ kind }) => kind === "essentials");
            return essential ? [card(describe(neighbor, essential))] : [];
          }),
        ],
      });
    }
    categories.push(...decadeCategories(ranked, category));
  }
  return { forYou, categories };
}

export async function getPlaylistDirectory(userId: number) {
  const tags = getBlockedTagKeys(userId);
  const genres = (await getPlaylistPoolIndex())?.genres ?? [];
  return genres
    .filter(({ name }) => !tags.has(genreKey(name)))
    .map(({ key, name, editions }) => ({
      key,
      name,
      decades: editions.flatMap(({ kind }) => (typeof kind === "number" ? [kind] : [])),
    }));
}
