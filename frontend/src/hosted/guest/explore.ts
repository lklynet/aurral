import {
  CATALOG_PLAYLIST_LIMIT,
  matchingPlaylists,
  toPlaylistResult,
} from "../../../../lib/playlistSearch.ts";
import { parseSearchQuery } from "../../../../lib/searchText.ts";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { browseCoverPath, decadeLabel } from "../../../../lib/browsePlaylists.ts";
import { browseCoverStyle } from "../../../../lib/playlistCoverTemplates.ts";
import {
  decadeTopics,
  editorialLayout,
  editionDecade,
  RAIL_SIZE,
  varied,
} from "../../../../lib/editorialExplore.ts";
import {
  collectArtistSignals,
  collectGenreSignals,
  fnv1a32,
  rankEditorial,
  safeClock,
  type EditorialProfile,
} from "../../../../lib/editorialScoring.ts";
import { genreKey } from "../../../../lib/genreKey.ts";
import {
  EDITION_SIZE,
  publishedTracksSchema,
  playlistArtistsSchema,
  type EditorialEntry,
  type PlaylistEdition,
  type PlaylistIndex,
  type EditorialIndex,
} from "../../../../lib/metadataMappers.ts";
import { playlistSchema, shelfSchema } from "../../../../lib/publicPlaylist.ts";
import { parseShareManifest } from "../../../../lib/shareManifest.ts";
import type { ExploreData } from "../../pages/ExploreSections.tsx";
import {
  catalogDocument,
  catalogLinks,
  editorial,
  editorialEdition,
  playlists,
  searchArtist,
  trackArtwork,
} from "./catalog.ts";
import { preferences, seedArtists } from "./discover.ts";
import { renderGuestCover } from "./playlistCover.ts";
import { readGuest } from "./storage.ts";

type Edition = PlaylistEdition | EditorialEntry;
const isEditorial = (entry: Edition): entry is EditorialEntry =>
  typeof entry.archetype === "string";
const index = async () => (await editorial()) ?? (await playlists());
function card(entry: Edition) {
  return {
    provider: "discovery" as const,
    id: entry.id,
    name: entry.name,
    curator: "Aurral",
    artworkUrl: browseCoverPath("discovery", entry.id),
    description: isEditorial(entry) ? entry.description || null : null,
    trackCount: isEditorial(entry) ? entry.trackCount : EDITION_SIZE,
  };
}

const edition = (entry: Edition) =>
  isEditorial(entry)
    ? editorialEdition(entry)
    : catalogDocument(
        `playlists/${entry.id}/${entry.version[0]}?v=${entry.version}`,
        publishedTracksSchema(entry.version),
      );

async function profile(now: number, timeZone?: string): Promise<EditorialProfile> {
  const state = readGuest();
  const { seeds, tags } = preferences();
  const artists = await seedArtists(seeds);
  const genres = new Map<string, number>();
  for (const a of artists) for (const tag of a.genres) genres.set(tag, (genres.get(tag) ?? 0) + 1);
  const taste = {
    genres,
    eras: [],
    artistWeights: new Map<string, number>(),
    seeds: artists.map((a) => a.id),
    blocked: new Set(
      state.feedback.flatMap((f) =>
        f.action !== "more_like_this" && f.artistId ? ["mbid:" + f.artistId] : [],
      ),
    ),
  };
  const clock = safeClock(now, timeZone);
  return {
    userId: 0,
    hasTaste: artists.length > 0,
    ...collectArtistSignals(taste),
    ...collectGenreSignals(taste),
    similarHashes: new Set(artists.flatMap((a) => a.similar.map((s) => fnv1a32(s.id)))),
    blockedTags: tags,
    excludedPlaylists: new Set(),
    impressions: new Map(),
    engagedPlaylists: new Set(
      state.favorites.flatMap(({ item }) =>
        item.kind === "playlist" && item.provider === "discovery" ? [item.id] : [],
      ),
    ),
    clockPeriod: clock.period,
    isWeekendEvening:
      ["Friday", "Saturday"].includes(clock.weekday ?? "") &&
      ["evening", "night"].includes(clock.period),
  };
}

async function currentLayout(
  index: EditorialIndex,
  category: string,
  section?: string,
  timeZone?: string,
) {
  const now = Date.now();
  const taste = await profile(now, timeZone);
  const ranking = rankEditorial(index, taste, now);
  const page = await editorialLayout(
    { index, now, profile: taste, ...ranking, card, edition: editorialEdition },
    0,
    category,
    section,
  );
  if (!page) return null;
  const picks = ranking.scored.filter(
    ({ engaged, entry }) =>
      !engaged &&
      entry.tier <= 2 &&
      (entry.spotlight || !["seasonal", "year"].includes(entry.archetype)),
  );
  return {
    ...page,
    forYou: varied(picks.map((p) => p.entry))
      .slice(0, category === "for-you" ? 60 : 12)
      .map(card),
  };
}

function legacyLayout(index: PlaylistIndex, category: string, section?: string) {
  const { tags } = preferences();
  const all = index.playlists.filter((p) => !p.genres.some((g) => tags.has(genreKey(g))));
  const genres = index.genres.flatMap((g) => {
    const first = all.find((e) => e.genres.includes(g.key));
    return first ? [{ id: "genre-" + g.key, name: g.name, image: first.image }] : [];
  });
  const decades = decadeTopics(all, card);
  const sections: ExploreData["sections"] = [];
  function add(id: string, name: string, entries: PlaylistEdition[]) {
    if (!entries.length || (section && section !== id)) return;
    sections.push({
      id,
      name,
      total: entries.length,
      playlists: (section ? entries : entries.slice(0, RAIL_SIZE)).map(card),
    });
  }
  const genre = genres.find((g) => g.id === category);
  const decade = decades.find((d) => d.id === category);
  const root = category.startsWith("playlist-") ? index.get(category.slice(9)) : null;
  function fill() {
    let sample: PlaylistEdition | undefined;
    if (genre) {
      const picks = all.filter((p) => p.genres.includes(category.slice(6)));
      add(
        "picks",
        genre.name,
        picks.filter((p) => !p.decade),
      );
      add(
        "decades",
        genre.name + " through the years",
        picks.filter((p) => p.decade),
      );
      sample = picks[0];
    } else if (decade) {
      const picks = all.filter((p) => editionDecade(p) === decade.year);
      add(
        "picks",
        decadeLabel(decade.year) + " by genre",
        picks.filter((p) => !p.year),
      );
      add(
        "years",
        "By year",
        picks.filter((p) => p.year),
      );
      sample = picks[0];
    } else if (root) {
      add(
        "related",
        "Keep listening",
        all.filter((p) => p.id !== root.id && p.genres.some((g) => root.genres.includes(g))),
      );
    } else if (category === "decades") {
      for (const d of decades)
        add(
          d.id,
          d.name,
          all.filter((p) => editionDecade(p) === d.year),
        );
    } else if (category === "home" || category === "for-you") {
      add(
        "fresh",
        "Fresh in your world",
        all.filter((p) => ["fresh", "now", "rising"].includes(p.kind)),
      );
      add(
        "essentials",
        "Essentials",
        all.filter((p) => p.kind === "essentials"),
      );
      add(
        "deep-cuts",
        "Deep cuts",
        all.filter((p) => p.kind === "deep-cuts"),
      );
    } else return null;
    return { sample };
  }
  const layout = fill();
  if (!layout) return null;
  const { sample } = layout;
  return {
    name: genre?.name ?? decade?.name ?? root?.name ?? "Explore",
    genre: genre ? category.slice(6) : undefined,
    decade: decade?.year,
    genres,
    decades,
    sections,
    genreCount: genres.length,
    moods: [],
    labels: [],
    scenes: [],
    hasEditorialCatalog: false,
    sample,
    forYou: varied(all)
      .slice(0, category === "for-you" ? 60 : 12)
      .map(card),
  };
}

async function explore({
  category = "home",
  section,
  timeZone,
}: Record<string, string | undefined>): Promise<ExploreData | null> {
  const catalog = await index();
  const layout =
    "channels" in catalog
      ? await currentLayout(catalog, category, section, timeZone)
      : legacyLayout(catalog, category, section);
  if (!layout) return null;
  const { sample, ...page } = layout;
  const loaded = sample && !section ? await edition(sample).catch(() => null) : null;
  const music =
    loaded?.tracks.slice(0, 30).map(({ artistId, artistName, albumId, albumTitle, cover }) => ({
      artistId,
      artistName,
      albumId,
      albumTitle,
      cover,
      image: null,
    })) ?? [];
  return { ...page, songs: [], music };
}

async function directory() {
  const catalog = await index();
  const keys = new Set(catalog.playlists.flatMap((e) => e.genres));
  return [...keys]
    .map((key) => ({
      key,
      name: key.replaceAll("-", " ").replace(/\b\w/g, (c) => c.toUpperCase()),
      decades: [
        ...new Set(catalog.forGenre(key).flatMap((e) => (e.decade ? [e.decade] : []))),
      ].sort((a, b) => a - b),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function community() {
  const { playlists } = await catalogDocument("community", shelfSchema);
  return {
    playlists: playlists.map((p) => ({
      provider: "community" as const,
      id: p.id,
      name: p.title,
      curator: "@" + p.handle,
      trackCount: p.trackCount,
      artworkUrl: browseCoverPath("community", p.id),
      description: null,
    })),
    styles: Object.fromEntries(playlists.flatMap((p) => (p.style ? [[p.id, p.style]] : []))),
    recommended: [],
  };
}

async function communityList(id: string) {
  const item = await catalogDocument("community/" + encodeURIComponent(id), playlistSchema);
  const manifest = parseShareManifest(item.manifest);
  if (manifest?.kind !== "playlist") throw new HTTPException(404);
  return {
    provider: "community",
    id,
    name: manifest.title,
    curator: "@" + item.handle,
    description: null,
    artworkUrl: browseCoverPath("community", id),
    updatedAt: null,
    updateCadence: null,
    libraryPlaylistId: null,
    tracks: manifest.tracks.map((t) => ({
      artistName: t.artistName,
      artistMbid: t.artistMbid,
      trackName: t.title,
      trackMbid: t.trackMbid,
      albumMbid: t.albumMbid,
      albumName: t.albumTitle,
      durationMs: t.durationMs,
      artworkUrl: trackArtwork(t.albumMbid, t.artistMbid),
      preview_url: null,
      deezerAlbumId: null,
      owned: null,
    })),
  };
}

async function communityCover(id: string) {
  const { playlists } = await catalogDocument("community", shelfSchema);
  const listed = playlists.find((p) => p.id === id);
  const detail = listed ? null : await communityList(id);
  const name = listed?.artist ?? detail?.tracks[0]?.artistName;
  const artist = name ? await searchArtist(name).catch(() => null) : null;
  return renderGuestCover(
    { title: listed?.title ?? detail?.name ?? "", ...browseCoverStyle("community", id) },
    artist?.image,
  );
}

async function publishedEntry(id: string) {
  const entry = (await index()).get(id) ?? (await playlists()).get(id);
  if (!entry) throw new HTTPException(404);
  return entry;
}

async function publishedList(id: string) {
  const entry = await publishedEntry(id);
  const { tracks } = await edition(entry);
  return {
    ...card(entry),
    updatedAt: null,
    updateCadence: null,
    libraryPlaylistId: null,
    tracks: tracks.map((t) => ({
      artistName: t.artistName,
      artistMbid: t.artistId,
      trackName: t.title,
      trackMbid: t.recordingId,
      albumMbid: t.albumId,
      albumName: t.albumTitle,
      durationMs: t.durationMs,
      artworkUrl: trackArtwork(t.albumId, t.artistId, t.cover),
      preview_url: null,
      deezerAlbumId: null,
      owned: null,
    })),
  };
}

async function searchPlaylists(q: string) {
  const query = parseSearchQuery(q.replace(/\b19(\d0)['’]?s\b/gi, "$1s"));
  if (!query) return { playlists: [] };
  const [catalog, shared] = await Promise.all([
    index().catch(() => ({ playlists: [] })),
    community().catch(() => ({ playlists: [] })),
  ]);
  const playlists = matchingPlaylists(query, [...catalog.playlists.map(card), ...shared.playlists])
    .slice(0, CATALOG_PLAYLIST_LIMIT)
    .map(toPlaylistResult);
  return { playlists };
}

async function featuring(artistId: string) {
  const catalog = await index();
  const prefix = "channels" in catalog ? "editorial-artists" : "playlist-artists";
  const membership = await catalogDocument(
    prefix + "/" + artistId.slice(0, 2),
    playlistArtistsSchema,
  ).catch(() => null);
  const versions = membership?.artists[artistId] ?? {};
  return {
    playlists: catalog.playlists
      .filter((e) => versions[e.id] === e.version)
      .slice(0, 12)
      .map(card),
  };
}

export const exploreRoutes = new Hono()
  .get("/artists/:id/playlists", async (c) =>
    c.json(await featuring(c.req.param("id").toLowerCase())),
  )
  .get("/discover/playlists/explore", async (c) => c.json(await explore(c.req.query())))
  .get("/discover/playlists/directory", async (c) => c.json(await directory()))
  .get("/discover/playlists/links", async (c) =>
    c.json(await catalogLinks(c.req.query("artist") ?? "", c.req.query("album"))),
  )
  .get("/discover/playlists/community", async (c) => c.json(await community()))
  .get("/discover/playlists/community/:id/cover", async (c) =>
    c.text(await communityCover(c.req.param("id"))),
  )
  .get("/discover/playlists/discovery/:id/cover", async (c) => {
    const entry = await publishedEntry(c.req.param("id"));
    const style = isEditorial(entry)
      ? browseCoverStyle("discovery", entry.id, undefined, entry.coverStyle)
      : browseCoverStyle("discovery", entry.id, entry.kind);
    return c.text(await renderGuestCover({ title: entry.name, ...style }, entry.image));
  })
  .get("/discover/playlists/community/:id", async (c) =>
    c.json(await communityList(c.req.param("id"))),
  )
  .get("/discover/playlists/discovery/:id", async (c) =>
    c.json(await publishedList(c.req.param("id"))),
  )
  .get("/search/playlists", async (c) => c.json(await searchPlaylists(c.req.query("q") ?? "")));
