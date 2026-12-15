import { decadeLabel } from "../../../lib/browsePlaylists.ts";
import { shuffle } from "../../../lib/shuffle.ts";
import { genreKey } from "../../../lib/genreKey.ts";
import { buildImageProxyUrl } from "../imageProxyService.ts";
import { buildLibraryArtworkUrl } from "../libraryArtwork.ts";
import { queueTrackLookup } from "../queueTracks.ts";
import { selectBestArtistImage } from "../imageRanking.ts";
import type { PlaylistEdition, PlaylistGenre } from "../providers/metadataMappers.ts";
import { getCachedArtistsByMbid } from "../providers/metadataProvider.ts";
import { logger, safeLogDiagnostic } from "../logger.ts";
import {
  catalogCard,
  catalogSelection,
  editorialOrder,
  visibleEditionTracks,
} from "./catalogPlaylists.ts";
import { seededRandom } from "./mixes.ts";

const RAIL_SIZE = 16;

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

type Section = {
  id: string;
  name: string;
  total: number;
  playlists: ReturnType<typeof catalogCard>[];
};

function varied(entries: PlaylistEdition[]) {
  const used = new Set<string>();
  const repeats = [];
  const first = [];
  for (const entry of entries) {
    if (entry.image && used.has(entry.image)) repeats.push(entry);
    else first.push(entry);
    if (entry.image) used.add(entry.image);
  }
  return [...first, ...repeats];
}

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

function yearDecade(entry: PlaylistEdition) {
  return entry.year && !entry.genres.length ? Math.floor(entry.year / 10) * 10 : null;
}

function editionDecade(entry: PlaylistEdition) {
  return entry.decade ?? yearDecade(entry);
}

function decadeTopics(available: PlaylistEdition[]) {
  const eras = new Map<number, PlaylistEdition>();
  for (const entry of available) {
    const era = editionDecade(entry);
    if (era && !eras.has(era)) eras.set(era, entry);
  }
  return [...eras]
    .sort(([a], [b]) => b - a)
    .map(([year, pick]) => ({
      id: "decade-" + decadeLabel(year),
      name: decadeLabel(year),
      year,
      image: catalogCard(pick).artworkUrl,
    }));
}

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
    decades: decadeTopics(available),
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

function exploreHome(catalog: Catalog, userId: number): Channel {
  const { ranked, related, available, taste, week, essentials, add, topic } = catalog;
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
  const random = seededRandom(`explore:${userId}:${week}`);
  const unexpected = outside
    .map((g) => ({ genre: g, rank: random() }))
    .sort((a, b) => a.rank - b.rank)
    .flatMap(({ genre }) => essentials(genre) ?? []);
  const highlights = available.filter((p) => p.spotlight);
  add(
    "fresh",
    "Fresh this week",
    varied(available.filter((p) => ["fresh", "now", "rising"].includes(p.kind))),
  );
  add("seasonal", "In season", varied(highlights.filter((p) => p.kind === "seasonal")));
  const yearly = highlights.filter((p) => p.kind === "year");
  add("year", "Best of " + yearly[0]?.year, varied(yearly));
  add(
    "eras",
    "Back in time",
    available.filter((p) => p.kind === "era"),
  );
  add(
    "outside",
    taste?.genres.size ? "Outside your usual rotation" : "Something different",
    varied(unexpected),
  );
  add("blends", "Where genres meet", varied(available.filter((p) => p.kind === "blend")));
  add("cuts", "Deep cuts", varied(available.filter((p) => p.kind === "deep-cuts")));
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

export async function getExplorePage(userId: number, category = "home", section?: string) {
  const home = category === "home" || category === "for-you";
  const selection = await catalogSelection(userId, home || category.startsWith("decade-"));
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
    home && !section
      ? await selection.recommendations(category === "for-you" ? 60 : undefined)
      : [];
  return {
    ...summary,
    forYou,
    genreCount: catalog.ranked.length,
    decades: catalog.decades,
    sections: catalog.sections,
    songs,
    music,
  };
}
