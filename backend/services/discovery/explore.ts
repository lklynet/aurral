import { decadeLabel } from "../../../lib/browsePlaylists.ts";
import { shuffle } from "../../../lib/shuffle.ts";
import { genreKey } from "../../../lib/genreKey.ts";
import { buildImageProxyUrl } from "../imageProxyService.ts";
import { buildLibraryArtworkUrl } from "../libraryArtwork.ts";
import { queueTrackLookup } from "../queueTracks.ts";
import { selectBestArtistImage } from "../imageRanking.ts";
import type {
  EditorialEntry,
  PlaylistEdition,
  PlaylistGenre,
} from "../providers/metadataMappers.ts";
import { getCachedArtistsByMbid, getEditorialEdition } from "../providers/metadataProvider.ts";
import { logger, safeLogDiagnostic } from "../logger.ts";
import {
  catalogCard,
  catalogSelection,
  editorialCard,
  editorialOrder,
  editorialSelection,
  visibleEditionTracks,
  visibleEditorialTracks,
  type EditorialSelection,
} from "./catalogPlaylists.ts";
import { recordEditorialShown } from "./editorialImpressions.ts";
import {
  editorialLayout,
  yearDecade,
  editionDecade,
  decadeTopics,
  RAIL_SIZE,
  varied,
} from "../../../lib/editorialExplore.ts";
import { seededRandom } from "./mixes.ts";

async function channelMusic(userId: number, tags: Set<string>, sample: PlaylistEdition) {
  const visible = await visibleEditionTracks(userId, tags, sample);
  if (!visible.length) return [];
  const artists = await getCachedArtistsByMbid(visible.map((track) => track.artistId));
  return visible.map(({ artistId, artistName, albumId, albumTitle, cover }) => {
    const artist = artists.get(artistId);
    return {
      artistId,
      artistName,
      albumId,
      albumTitle,
      cover: buildImageProxyUrl(cover),
      image: artist ? buildImageProxyUrl(selectBestArtistImage(artist.images)?.url) : null,
    };
  });
}

async function editorialChannelMusic(userId: number, tags: Set<string>, sample: EditorialEntry) {
  const loaded = await visibleEditorialTracks(userId, tags, sample);
  if (!loaded?.tracks.length) return [];
  const artists = await getCachedArtistsByMbid(loaded.tracks.map((track) => track.artistId));
  return loaded.tracks.slice(0, 30).map(({ artistId, artistName, albumId, albumTitle, cover }) => {
    const artist = artists.get(artistId);
    return {
      artistId,
      artistName,
      albumId,
      albumTitle,
      cover: buildImageProxyUrl(cover),
      image: artist ? buildImageProxyUrl(selectBestArtistImage(artist.images)?.url) : null,
    };
  });
}

type Card = ReturnType<typeof catalogCard>;

type Section = {
  id: string;
  name: string;
  total: number;
  playlists: Card[];
};

type Selection = NonNullable<Awaited<ReturnType<typeof catalogSelection>>>;
type Topic = { id: string; name: string; image: string | null };
type Channel = {
  name: string;
  genres: Topic[];
  genre?: string;
  decade?: number;
  sample?: PlaylistEdition;
  songs?: ReturnType<typeof songPicks>;
};

function exploreCatalog(selection: Selection, section?: string) {
  const { index, ranked, allowed } = selection;
  const available = index.playlists.filter(allowed);
  const genres = new Map(ranked.map((g) => [g.key, g]));
  const related = (keys: string[]) => keys.flatMap((key) => genres.get(key) ?? []);
  const forGenre = (key: string) => index.forGenre(key).filter(allowed);
  const essentials = (genre: PlaylistGenre) =>
    index.forGenre(genre.key).find((p) => p.kind === "essentials" && allowed(p));
  const topic = (genre: PlaylistGenre) => {
    const pick = essentials(genre);
    return {
      id: "genre-" + genre.key,
      name: genre.name,
      image: pick ? catalogCard(pick).artworkUrl : null,
    };
  };
  const decadePicks = (year: number) =>
    ranked.flatMap((g) =>
      index.forGenre(g.key).filter((p) => p.decade === year && p.genres[0] === g.key && allowed(p)),
    );
  const sections: Section[] = [];
  const add = (id: string, name: string, entries: PlaylistEdition[]) => {
    if ((section && section !== id) || !entries.length) return;
    sections.push({
      id,
      name,
      total: entries.length,
      playlists: (section ? entries : entries.slice(0, RAIL_SIZE)).map(catalogCard),
    });
  };
  return {
    ...selection,
    available,
    related,
    forGenre,
    essentials,
    topic,
    decadePicks,
    decades: decadeTopics(available, catalogCard),
    sections,
    add,
  };
}

type Catalog = ReturnType<typeof exploreCatalog>;

function songPicks({ taste, ranked, topic, forGenre }: Catalog) {
  if (!taste) return [];
  const picks = [];
  const seen = new Set<string>();
  for (const genre of ranked) {
    const song = taste.inspiration.get(genreKey(genre.name));
    if (!song || seen.has(song.artist)) continue;
    seen.add(song.artist);
    picks.push({ genre, song });
    if (picks.length === 6) break;
  }
  const lookup = queueTrackLookup(picks.map(({ song }) => song.trackId));
  return picks.flatMap(({ song, genre }) => {
    const track = lookup(song.trackId, song.albumId);
    if (!track) return [];
    return [
      {
        track,
        title: track.title,
        artist: track.artist,
        image: track.artworkUrl ?? buildLibraryArtworkUrl("album", track.libraryAlbumId, undefined),
        topic: topic(genre),
        editionId: song.decade
          ? forGenre(genre.key).find((p) => p.decade === song.decade)?.id
          : undefined,
      },
    ];
  });
}

function editorialSongPicks(v2: EditorialSelection) {
  if (!v2.taste) return [];
  const picks = [];
  const seen = new Set<string>();
  for (const [key, song] of v2.taste.inspiration) {
    if (seen.has(song.artist)) continue;
    seen.add(song.artist);
    picks.push({ key, song });
    if (picks.length === 6) break;
  }
  const lookup = queueTrackLookup(picks.map(({ song }) => song.trackId));
  return picks.flatMap(({ key, song }) => {
    const track = lookup(song.trackId, song.albumId);
    if (!track) return [];
    const matches = v2.index.playlists.filter((entry) =>
      entry.genres.some((g) => genreKey(g) === key),
    );
    const match = matches[0];
    return [
      {
        track,
        title: track.title,
        artist: track.artist,
        image: track.artworkUrl ?? buildLibraryArtworkUrl("album", track.libraryAlbumId, undefined),
        topic: {
          id: "genre-" + (match?.genres.find((g) => genreKey(g) === key) ?? key),
          name: key.replaceAll("-", " ").replace(/\b\w/g, (c) => c.toUpperCase()),
          image: match ? editorialCard(match).artworkUrl : null,
        },
        editionId: song.decade ? matches.find((p) => p.decade === song.decade)?.id : undefined,
      },
    ];
  });
}

function rankForHome(
  entries: PlaylistEdition[],
  ranked: PlaylistGenre[],
  taste: Selection["taste"],
  userId: number,
  day: number,
  { globalFirst = false }: { globalFirst?: boolean } = {},
) {
  const order = new Map(ranked.map((g, index) => [g.key, index]));
  const favorites = new Set(
    ranked.filter((g) => (taste?.genres.get(genreKey(g.name)) ?? 0) > 0).map((g) => g.key),
  );
  const neighbors = new Set(ranked.filter((g) => favorites.has(g.key)).flatMap((g) => g.related));
  const rankOf = (entry: PlaylistEdition) => {
    if (!entry.genres.length) return globalFirst ? -2 : 0;
    const best = Math.min(...entry.genres.map((key) => order.get(key) ?? ranked.length));
    if (entry.genres.some((key) => favorites.has(key))) return best;
    if (entry.genres.some((key) => neighbors.has(key))) return ranked.length + best;
    return ranked.length * 2 + best;
  };
  const namedBonus = (entry: PlaylistEdition) =>
    entry.kind === "blend" && entry.name.includes(" + ") ? 1 : 0;
  const jitter = (entry: PlaylistEdition) => seededRandom(`rail:${userId}:${day}:${entry.id}`)();
  return [...entries]
    .map((entry) => ({
      entry,
      named: namedBonus(entry),
      rank: rankOf(entry),
      tie: jitter(entry),
    }))
    .sort((a, b) => a.named - b.named || a.rank - b.rank || a.tie - b.tie)
    .map(({ entry }) => entry);
}

function exploreHome(catalog: Catalog, userId: number): Channel {
  const { ranked, related, available, taste, week, essentials, add, topic } = catalog;
  const day = Math.floor(Date.now() / 86_400_000);
  const major = related([
    "pop",
    "rock",
    "hip-hop",
    "electronic",
    "jazz",
    "r-b",
    "country",
    "indie-rock",
    "soul",
    "metal",
    "k-pop",
    "dance",
    "folk",
  ]);
  const topics = [
    ...new Set([...major.slice(0, 5), ...ranked.slice(0, 4), ...major, ...ranked]),
  ].slice(0, 18);
  const outside = ranked.filter((g) => !taste?.genres.has(genreKey(g.name)));
  const random = seededRandom(`explore:${userId}:${day}:${week}`);
  const unexpected = outside
    .map((g) => ({ genre: g, rank: random() }))
    .sort((a, b) => a.rank - b.rank)
    .flatMap(({ genre }) => essentials(genre) ?? []);
  const highlights = available.filter((p) => p.spotlight);
  const tailored = (entries: PlaylistEdition[], options?: { globalFirst?: boolean }) =>
    varied(rankForHome(entries, ranked, taste, userId, day, options));
  add(
    "fresh",
    "Fresh this week",
    tailored(
      available.filter((p) => ["fresh", "now", "rising"].includes(p.kind)),
      { globalFirst: true },
    ),
  );
  add(
    "seasonal",
    "In season",
    tailored(
      highlights.filter((p) => p.kind === "seasonal"),
      { globalFirst: true },
    ),
  );
  const yearly = highlights.filter((p) => p.kind === "year");
  add("year", "Best of " + yearly[0]?.year, tailored(yearly, { globalFirst: true }));
  add("eras", "Back in time", tailored(available.filter((p) => p.kind === "era")));
  add(
    "outside",
    taste?.genres.size ? "Outside your usual rotation" : "Something different",
    varied(unexpected),
  );
  add("blends", "Where genres meet", tailored(available.filter((p) => p.kind === "blend")));
  add("cuts", "Deep cuts", tailored(available.filter((p) => p.kind === "deep-cuts")));
  return { name: "Explore", genres: topics.map(topic), songs: songPicks(catalog) };
}

function genreChannel(
  { add, related, topic, forGenre, essentials }: Catalog,
  genre: PlaylistGenre,
): Channel {
  const picks = forGenre(genre.key).sort(editorialOrder);
  add(
    "picks",
    genre.name + " playlists",
    picks.filter((p) => !p.decade && !p.year && p.kind !== "blend"),
  );
  add(
    "decades",
    genre.name + " through the years",
    picks.filter((p) => p.decade),
  );
  add(
    "blends",
    "Where genres meet",
    picks.filter((p) => p.kind === "blend"),
  );
  add(
    "years",
    "Pick a year",
    picks.filter((p) => p.year),
  );
  return {
    name: genre.name,
    genre: genreKey(genre.name),
    genres: related(genre.related).map(topic),
    sample: essentials(genre) ?? picks[0],
  };
}

function decadesDirectory({ add, available, decades, week }: Catalog): Channel {
  const groups = Map.groupBy(available, editionDecade);
  for (const { id, name, year } of decades) {
    const random = seededRandom(`${id}:${week}`);
    const picks = shuffle(groups.get(year) ?? [], (size) => Math.floor(random() * size));
    add(id, "The " + name, varied(picks));
  }
  return { name: "Decades", genres: [] };
}

function decadeChannel({ add, available, decadePicks }: Catalog, year: number): Channel {
  const years = available
    .filter((p) => yearDecade(p) === year)
    .sort((a, b) => (a.year ?? 0) - (b.year ?? 0));
  const picks = decadePicks(year);
  const name = decadeLabel(year);
  add("picks", name + " by genre", varied(picks));
  add("years", "Pick a year", years);
  return {
    name: "The " + name,
    genres: [],
    decade: year,
    sample: years[Math.floor(years.length / 2)] ?? picks[0],
  };
}

function playlistChannel(
  { add, related, topic, forGenre, decadePicks }: Catalog,
  entry: PlaylistEdition,
): Channel {
  const roots = related(entry.genres);
  const topics = [...new Set([...roots, ...related(roots.flatMap((g) => g.related))])].slice(0, 6);
  if (entry.decade)
    add(
      "picks",
      "Also from the " + decadeLabel(entry.decade),
      varied(decadePicks(entry.decade).filter((p) => p !== entry)),
    );
  const root = roots[0];
  if (root)
    add(
      "more",
      "More " + root.name,
      forGenre(root.key)
        .filter((p) => p !== entry)
        .sort(editorialOrder),
    );
  return { name: entry.name, genres: topics.map(topic), decade: entry.decade };
}

function channelFor(catalog: Catalog, userId: number, category: string): Channel | null {
  if (category === "home") return exploreHome(catalog, userId);
  if (category === "decades") return decadesDirectory(catalog);
  if (category === "for-you") return { name: "Playlists for you", genres: [] };
  const genre = catalog.ranked.find((g) => "genre-" + g.key === category);
  if (genre) return genreChannel(catalog, genre);
  const decade = catalog.decades.find((d) => d.id === category);
  if (decade) return decadeChannel(catalog, decade.year);
  if (!category.startsWith("playlist-")) return null;
  const entry = catalog.index.get(category.slice(9));
  return entry && catalog.allowed(entry) ? playlistChannel(catalog, entry) : null;
}

async function getEditorialExplorePage(
  v2: EditorialSelection,
  userId: number,
  category: string,
  section?: string,
) {
  const layout = await editorialLayout(
    { ...v2, card: editorialCard, edition: getEditorialEdition, recordShown: recordEditorialShown },
    userId,
    category,
    section,
  );
  if (!layout) return null;
  const { sample, ...page } = layout;
  const music =
    !section && sample
      ? await editorialChannelMusic(userId, v2.tags, sample).catch((error: unknown) => {
          logger.info("discovery", "Channel music is unavailable", {
            reason: safeLogDiagnostic(error),
          });
          return [];
        })
      : [];
  const isHome = category === "home" || category === "for-you";
  const forYou =
    isHome && !section ? await v2.recommendations(category === "for-you" ? 60 : undefined) : [];

  return { ...page, forYou, songs: category === "home" ? editorialSongPicks(v2) : [], music };
}

const PERSONALIZED_CATEGORIES = new Set(["home", "for-you", "moods", "scenes", "labels"]);
const PERSONALIZED_PREFIXES = ["mood-", "moment-", "channel-", "decade-"];

function shouldPersonalizeCategory(category: string) {
  return (
    PERSONALIZED_CATEGORIES.has(category) ||
    PERSONALIZED_PREFIXES.some((prefix) => category.startsWith(prefix))
  );
}

async function getLegacyExplorePage(
  userId: number,
  category: string,
  isHome: boolean,
  section?: string,
) {
  const selection = await catalogSelection(userId, isHome || category.startsWith("decade-"));
  if (!selection) return null;
  const catalog = exploreCatalog(selection, section);
  const channel = channelFor(catalog, userId, category);
  if (!channel) return null;
  const { sample, songs = [], ...summary } = channel;
  const music =
    !section && sample
      ? await channelMusic(userId, selection.tags, sample).catch((error: unknown) => {
          logger.info("discovery", "Channel music is unavailable", {
            reason: safeLogDiagnostic(error),
          });
          return [];
        })
      : [];
  const forYou =
    isHome && !section
      ? await selection.recommendations(category === "for-you" ? 60 : undefined)
      : [];
  return {
    ...summary,
    forYou,
    genreCount: catalog.ranked.length,
    decades: catalog.decades,
    moods: [] as Topic[],
    scenes: [] as Topic[],
    labels: [] as Topic[],
    hasEditorialCatalog: false,
    sections: catalog.sections,
    songs,
    music,
  };
}

export async function getExplorePage(
  userId: number,
  category = "home",
  section?: string,
  timeZone?: string,
) {
  const isHome = category === "home" || category === "for-you";
  const v2 = await editorialSelection(userId, shouldPersonalizeCategory(category), timeZone);
  if (v2) {
    const result = await getEditorialExplorePage(v2, userId, category, section);
    if (result) return result;
  }
  return getLegacyExplorePage(userId, category, isHome, section);
}
