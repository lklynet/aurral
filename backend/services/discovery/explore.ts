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
  clockHeading,
  labelForMoment,
  labelForMood,
  ROTATING_SHELF_TEMPLATES,
  selectDailyShelfTemplates,
  type ScoredEditorial,
} from "./editorialScoring.ts";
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

function varied<T extends { image: string | null }>(entries: T[]) {
  const used = new Set<string>();
  const repeats: T[] = [];
  const first: T[] = [];
  for (const entry of entries) {
    if (entry.image && used.has(entry.image)) repeats.push(entry);
    else first.push(entry);
    if (entry.image) used.add(entry.image);
  }
  return [...first, ...repeats];
}

type Selection = NonNullable<Awaited<ReturnType<typeof catalogSelection>>>;
type Topic = { id: string; name: string; image: string | null };
type DecadeTopic = Topic & { year: number };
type Channel = {
  name: string;
  genres: Topic[];
  genre?: string;
  decade?: number;
  sample?: PlaylistEdition;
  songs?: ReturnType<typeof songPicks>;
};

function yearDecade(entry: Pick<PlaylistEdition, "year" | "genres">) {
  return entry.year && !entry.genres.length ? Math.floor(entry.year / 10) * 10 : null;
}

function editionDecade(entry: Pick<PlaylistEdition, "decade" | "year" | "genres">) {
  return entry.decade ?? yearDecade(entry);
}

function decadeTopics<
  T extends { decade?: number; year?: number; genres: string[]; image: string | null },
>(available: T[], toCard: (entry: T) => Card): DecadeTopic[] {
  const eras = new Map<number, T>();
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
      image: toCard(pick).artworkUrl,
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

function editorialTopics(v2: EditorialSelection) {
  const rankedChannels = [...v2.index.channels].sort(
    (a, b) =>
      (v2.profile.channelWeights.get(b.key) ?? 0) - (v2.profile.channelWeights.get(a.key) ?? 0) ||
      a.name.localeCompare(b.name),
  );
  const channelTopics: Topic[] = rankedChannels.map((ch) => {
    const pick = v2.scored.find(
      ({ entry }) => entry.channels.includes(ch.key) && entry.tier <= 2,
    )?.entry;
    return {
      id: "channel-" + ch.key,
      name: ch.name,
      image: pick ? editorialCard(pick).artworkUrl : null,
    };
  });

  const moodTopics: Topic[] = [
    ...v2.index.moments.map((m) => {
      const pick = v2.scored.find(({ entry }) => entry.moments.includes(m))?.entry;
      return {
        id: "moment-" + m,
        name: labelForMoment(m),
        image: pick ? editorialCard(pick).artworkUrl : null,
      };
    }),
    ...v2.index.moods
      .filter((m) => !v2.index.moments.includes(m))
      .map((m) => {
        const pick = v2.scored.find(({ entry }) => entry.moods.includes(m))?.entry;
        return {
          id: "mood-" + m,
          name: labelForMood(m),
          image: pick ? editorialCard(pick).artworkUrl : null,
        };
      }),
  ].filter((t) => t.image);

  const sceneTopics: Topic[] = v2.scored
    .filter(({ entry }) => entry.archetype === "scene" || entry.archetype === "city")
    .slice(0, 6)
    .map(({ entry }) => ({
      id: "scenes",
      name: entry.name,
      image: editorialCard(entry).artworkUrl,
    }));

  const labelTopics: Topic[] = v2.scored
    .filter(({ entry }) => entry.archetype === "label")
    .slice(0, 6)
    .map(({ entry }) => ({
      id: "labels",
      name: entry.name,
      image: editorialCard(entry).artworkUrl,
    }));

  return { channelTopics, moodTopics, sceneTopics, labelTopics };
}

function pickEntries(
  scored: ScoredEditorial[],
  predicate: (item: ScoredEditorial) => boolean,
  usedHomeIds?: Set<string>,
) {
  const entries = scored
    .filter((item) => predicate(item) && (!usedHomeIds || !usedHomeIds.has(item.entry.id)))
    .map(({ entry }) => entry);
  return varied(entries);
}

type EditorialChannelResult = {
  name: string;
  genres: Topic[];
  genre?: string;
  decade?: number;
  sample?: EditorialEntry;
};

type EditorialExploreContext = {
  v2: EditorialSelection;
  userId: number;
  section?: string;
  decades: ReturnType<typeof decadeTopics>;
  channelTopics: Topic[];
  moodTopics: Topic[];
  sections: Section[];
  add: (id: string, name: string, entries: EditorialEntry[], dedupeHome?: Set<string>) => void;
};

function buildEditorialHome(ctx: EditorialExploreContext): EditorialChannelResult {
  const { scored, profile, day, now } = ctx.v2;
  const usedHome = new Set<string>();
  ctx.add(
    "now-moment",
    clockHeading(profile.clockPeriod),
    pickEntries(
      scored,
      ({ entry, ring }) =>
        (entry.archetype === "moment" || entry.archetype === "mood") &&
        entry.tier <= 2 &&
        (ring === "core" || ring === "adjacent"),
      usedHome,
    ),
    usedHome,
  );
  ctx.add(
    "fresh",
    "Fresh in your world",
    pickEntries(
      scored,
      ({ entry, ring }) =>
        (entry.archetype === "fresh" ||
          entry.archetype === "now" ||
          entry.archetype === "rising") &&
        (!entry.channels.length || ring === "core" || ring === "adjacent"),
      usedHome,
    ),
    usedHome,
  );
  ctx.add(
    "seasonal",
    "In season",
    pickEntries(
      scored,
      ({ entry }) => entry.archetype === "seasonal" && Boolean(entry.spotlight),
      usedHome,
    ),
    usedHome,
  );
  const yearPicks = pickEntries(
    scored,
    ({ entry }) => entry.archetype === "year" && Boolean(entry.spotlight),
    usedHome,
  );
  if (yearPicks.length) ctx.add("year", `Best of ${yearPicks[0]?.year}`, yearPicks, usedHome);

  const templates = ctx.section
    ? ROTATING_SHELF_TEMPLATES
    : selectDailyShelfTemplates(ctx.userId, day, 6);
  for (const template of templates) {
    const picks = pickEntries(
      scored,
      ({ entry, ring }) =>
        template.archetypes.includes(entry.archetype) &&
        entry.tier <= template.maxTier &&
        template.rings.includes(ring),
      ctx.section ? undefined : usedHome,
    );
    if (picks.length >= 2 || ctx.section === template.id) {
      ctx.add(template.id, template.title, picks, usedHome);
    }
  }
  ctx.add(
    "outside",
    profile.hasTaste ? "Step outside your rotation" : "Something different",
    pickEntries(
      scored,
      ({ entry, ring }) =>
        entry.tier === 1 &&
        ring === "stretch" &&
        entry.archetype !== "seasonal" &&
        entry.archetype !== "year",
      ctx.section ? undefined : usedHome,
    ),
  );
  if (!ctx.section) {
    const topVisible = ctx.sections
      .slice(0, 3)
      .flatMap((s) => s.playlists.slice(0, 4).map((p) => p.id));
    recordEditorialShown(ctx.userId, topVisible, now);
  }
  return { name: "Explore", genres: ctx.channelTopics };
}

function buildEditorialMoodsHub(ctx: EditorialExploreContext): EditorialChannelResult {
  const { scored, profile } = ctx.v2;
  ctx.add(
    "for-right-now",
    clockHeading(profile.clockPeriod),
    pickEntries(scored, ({ entry }) => entry.archetype === "moment" || entry.archetype === "mood"),
  );
  ctx.add(
    "chill-focus",
    "Chill, focus & unwind",
    pickEntries(scored, ({ entry }) =>
      entry.moods.some((m) => ["chill", "calm", "focus", "sleep", "dreamy", "warm"].includes(m)),
    ),
  );
  ctx.add(
    "energy-party",
    "Energy, workout & party",
    pickEntries(scored, ({ entry }) =>
      entry.moods.some((m) =>
        ["upbeat", "feel-good", "party", "energetic", "aggressive", "euphoric"].includes(m),
      ),
    ),
  );
  ctx.add(
    "after-dark",
    "After dark & moody",
    pickEntries(scored, ({ entry }) =>
      entry.moods.some((m) => ["dark", "nocturnal", "sad", "melancholic", "hypnotic"].includes(m)),
    ),
  );
  ctx.add(
    "seasonal",
    "Seasonal collections",
    pickEntries(scored, ({ entry }) => entry.archetype === "seasonal"),
  );
  return { name: "Moods & Moments", genres: ctx.moodTopics };
}

function buildEditorialMoodOrMoment(
  ctx: EditorialExploreContext,
  category: string,
): EditorialChannelResult | null {
  const isMood = category.startsWith("mood-");
  const key = isMood ? category.slice(5) : category.slice(7);
  const matches = pickEntries(ctx.v2.scored, ({ entry }) =>
    isMood ? entry.moods.includes(key) : entry.moments.includes(key),
  );
  if (!matches.length) return null;
  const name = isMood ? labelForMood(key) : labelForMoment(key);
  ctx.add("picks", isMood ? `${name} for you` : `${name} playlists`, matches);
  return {
    name,
    genres: ctx.moodTopics.filter((t) => t.id !== category).slice(0, 10),
    sample: matches[0],
  };
}

function buildEditorialScenesHub(ctx: EditorialExploreContext): EditorialChannelResult {
  const { scored } = ctx.v2;
  ctx.add(
    "micro-worlds",
    "Scenes & micro-worlds",
    pickEntries(scored, ({ entry }) => entry.archetype === "scene"),
  );
  ctx.add(
    "cities",
    "Cities & local scenes",
    pickEntries(scored, ({ entry }) => entry.archetype === "city"),
  );
  ctx.add(
    "movements",
    "Cultural movements & eras",
    pickEntries(scored, ({ entry }) => entry.archetype === "movement"),
  );
  ctx.add(
    "producers",
    "Behind the glass",
    pickEntries(scored, ({ entry }) => entry.archetype === "producer"),
  );
  ctx.add(
    "craft",
    "Instruments, screen & craft",
    pickEntries(scored, ({ entry }) => entry.archetype === "craft"),
  );
  ctx.add(
    "voices",
    "Voices & icons",
    pickEntries(scored, ({ entry }) => entry.archetype === "voices"),
  );
  return { name: "Scenes & Places", genres: ctx.channelTopics.slice(0, 10) };
}

function buildEditorialChannelPage(
  ctx: EditorialExploreContext,
  category: string,
): EditorialChannelResult | null {
  const chKey = category.slice(8);
  const ch = ctx.v2.index.channels.find((c) => c.key === chKey);
  if (!ch) return null;
  const inCh = ctx.v2.scored.filter(({ entry }) => entry.channels.includes(chKey));
  ctx.add(
    "picks",
    `${ch.name} scenes & moods`,
    pickEntries(
      inCh,
      ({ entry }) =>
        entry.tier <= 2 && ["scene", "mood", "moment", "voices", "craft"].includes(entry.archetype),
    ),
  );
  ctx.add(
    "fresh",
    `Fresh & trending in ${ch.name}`,
    pickEntries(inCh, ({ entry }) => ["fresh", "now", "rising"].includes(entry.archetype)),
  );
  ctx.add(
    "labels",
    `${ch.name} labels & producers`,
    pickEntries(inCh, ({ entry }) => entry.archetype === "label" || entry.archetype === "producer"),
  );
  ctx.add(
    "movements",
    `${ch.name} movements & cities`,
    pickEntries(inCh, ({ entry }) => entry.archetype === "movement" || entry.archetype === "city"),
  );
  ctx.add(
    "vault",
    `${ch.name} essentials & decades`,
    pickEntries(inCh, ({ entry }) => entry.tier === 3),
  );
  return {
    name: ch.name,
    genre: chKey,
    genres: ctx.channelTopics.filter((t) => t.id !== category).slice(0, 10),
    sample: inCh[0]?.entry,
  };
}

function buildEditorialGenrePage(
  ctx: EditorialExploreContext,
  gKey: string,
): EditorialChannelResult | null {
  const normalized = genreKey(gKey);
  const inGenre = ctx.v2.scored.filter(
    ({ entry }) =>
      entry.genres.some((g) => g === gKey || genreKey(g) === normalized) ||
      entry.channels.includes(gKey),
  );
  if (!inGenre.length) return null;
  const chMatch = ctx.v2.index.channels.find((c) => c.key === gKey);
  const name = chMatch?.name ?? gKey.replaceAll("-", " ").replace(/\b\w/g, (c) => c.toUpperCase());
  ctx.add(
    "picks",
    `${name} curated`,
    pickEntries(inGenre, ({ entry }) => entry.tier <= 2),
  );
  ctx.add(
    "decades",
    `${name} through the years`,
    pickEntries(inGenre, ({ entry }) => Boolean(entry.decade || entry.archetype === "movement")),
  );
  ctx.add(
    "vault",
    `${name} essentials & deep cuts`,
    pickEntries(
      inGenre,
      ({ entry }) => entry.archetype === "essentials" || entry.archetype === "deep-cuts",
    ),
  );
  return { name, genre: gKey, genres: ctx.channelTopics.slice(0, 10), sample: inGenre[0]?.entry };
}

function buildEditorialDecadesHub(ctx: EditorialExploreContext): EditorialChannelResult {
  for (const d of ctx.decades) {
    const picks = pickEntries(
      ctx.v2.scored,
      ({ entry }) =>
        entry.decade === d.year ||
        Boolean(
          entry.era &&
          entry.era[0] <= d.year + 9 &&
          entry.era[1] >= d.year &&
          entry.archetype === "movement",
        ),
    );
    ctx.add(d.id, "The " + d.name, picks);
  }
  return { name: "Decades", genres: [] };
}

function buildEditorialDecadePage(
  ctx: EditorialExploreContext,
  category: string,
): EditorialChannelResult | null {
  const d = ctx.decades.find((item) => item.id === category);
  if (!d) return null;
  const movements = pickEntries(
    ctx.v2.scored,
    ({ entry }) =>
      entry.archetype === "movement" &&
      Boolean(entry.era && entry.era[0] <= d.year + 9 && entry.era[1] >= d.year),
  );
  ctx.add("movements", `${d.name} movements & scenes`, movements);
  const byGenre = pickEntries(ctx.v2.scored, ({ entry }) => entry.decade === d.year);
  ctx.add("picks", `${d.name} by genre`, byGenre);
  const years = pickEntries(ctx.v2.scored, ({ entry }) => yearDecade(entry) === d.year).sort(
    (a, b) => (a.year ?? 0) - (b.year ?? 0),
  );
  ctx.add("years", "Pick a year", years);
  return {
    name: "The " + d.name,
    decade: d.year,
    genres: [],
    sample: movements[0] ?? byGenre[0] ?? years[0],
  };
}

async function buildEditorialPlaylistPage(
  ctx: EditorialExploreContext,
  pid: string,
): Promise<EditorialChannelResult | null> {
  const entry = ctx.v2.index.get(pid);
  if (!entry) return null;
  const loaded = await getEditorialEdition(entry).catch(() => null);
  const relatedEntries = (loaded?.relatedIds ?? [])
    .map((rid) => ctx.v2.index.get(rid))
    .filter((e): e is EditorialEntry => e !== undefined && e.id !== entry.id);
  if (relatedEntries.length) ctx.add("related", "Keep listening", relatedEntries);

  const channelPeers = pickEntries(
    ctx.v2.scored,
    ({ entry: other }) =>
      other.id !== entry.id &&
      !relatedEntries.some((r) => r.id === other.id) &&
      (other.channels.some((ch) => entry.channels.includes(ch)) ||
        other.moods.some((m) => entry.moods.includes(m))),
  );
  if (channelPeers.length) ctx.add("more", "More in this world", channelPeers.slice(0, 16));

  const genres = [
    ...entry.moods
      .map((m) => ctx.moodTopics.find((t) => t.id === `mood-${m}`))
      .filter((t): t is Topic => t !== undefined),
    ...entry.channels
      .map((ch) => ctx.channelTopics.find((t) => t.id === `channel-${ch}`))
      .filter((t): t is Topic => t !== undefined),
  ].slice(0, 6);
  return { name: entry.name, decade: entry.decade, genres };
}

const EXACT_EDITORIAL_RESOLVERS: Record<
  string,
  (ctx: EditorialExploreContext) => EditorialChannelResult
> = {
  home: buildEditorialHome,
  "for-you": () => ({ name: "Playlists for you", genres: [] }),
  moods: buildEditorialMoodsHub,
  scenes: buildEditorialScenesHub,
  labels: (ctx) => {
    const labels = pickEntries(ctx.v2.scored, ({ entry }) => entry.archetype === "label");
    ctx.add("picks", "Sound of the label", labels);
    return { name: "Record Labels", genres: ctx.channelTopics.slice(0, 10), sample: labels[0] };
  },
  decades: buildEditorialDecadesHub,
};

async function resolveEditorialCategory(
  ctx: EditorialExploreContext,
  category: string,
): Promise<EditorialChannelResult | null> {
  const exact = EXACT_EDITORIAL_RESOLVERS[category];
  if (exact) return exact(ctx);
  if (category.startsWith("mood-") || category.startsWith("moment-"))
    return buildEditorialMoodOrMoment(ctx, category);
  if (category.startsWith("channel-")) return buildEditorialChannelPage(ctx, category);
  if (category.startsWith("genre-")) return buildEditorialGenrePage(ctx, category.slice(6));
  if (category.startsWith("decade-")) return buildEditorialDecadePage(ctx, category);
  if (category.startsWith("playlist-")) return buildEditorialPlaylistPage(ctx, category.slice(9));
  return null;
}

async function getEditorialExplorePage(
  v2: EditorialSelection,
  userId: number,
  category: string,
  section?: string,
) {
  const available = v2.scored.map(({ entry }) => entry);
  const decades = decadeTopics(available, editorialCard);
  const { channelTopics, moodTopics, sceneTopics, labelTopics } = editorialTopics(v2);
  const sections: Section[] = [];
  const add = (id: string, name: string, entries: EditorialEntry[], dedupeHome?: Set<string>) => {
    if ((section && section !== id) || !entries.length) return;
    const shown = section ? entries : entries.slice(0, RAIL_SIZE);
    if (dedupeHome && !section) {
      for (const e of shown.slice(0, 6)) dedupeHome.add(e.id);
    }
    sections.push({ id, name, total: entries.length, playlists: shown.map(editorialCard) });
  };
  const ctx: EditorialExploreContext = {
    v2,
    userId,
    section,
    decades,
    channelTopics,
    moodTopics,
    sections,
    add,
  };
  const resolved = await resolveEditorialCategory(ctx, category);
  if (!resolved) return null;

  const music =
    !section && resolved.sample
      ? await editorialChannelMusic(userId, v2.tags, resolved.sample).catch((error: unknown) => {
          logger.info("discovery", "Channel music is unavailable", {
            reason: safeLogDiagnostic(error),
          });
          return [];
        })
      : [];
  const isHome = category === "home" || category === "for-you";
  const forYou =
    isHome && !section ? await v2.recommendations(category === "for-you" ? 60 : undefined) : [];

  return {
    name: resolved.name,
    genres: resolved.genres,
    ...(resolved.genre && { genre: resolved.genre }),
    ...(resolved.decade && { decade: resolved.decade }),
    forYou,
    genreCount: v2.index.channels.length,
    decades,
    moods: moodTopics,
    scenes: sceneTopics,
    labels: labelTopics,
    hasEditorialCatalog: true,
    sections,
    songs: category === "home" ? editorialSongPicks(v2) : [],
    music,
  };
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
