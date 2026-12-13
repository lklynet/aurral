import * as v from "valibot";
import { lenient, lenientText } from "../integrationData.ts";
import { db, dbHelpers } from "../../config/db-sqlite.ts";
import { dbOps } from "../../db/helpers/index.ts";
import { deezerArtistSchema, deezerPreviewPath, deezerTrackSchema } from "../apiClients/deezer.ts";
import { guessArtistMbid } from "../artistMatch.ts";
import { lookupIds } from "../providers/metadataProvider.ts";
import {
  EDITORIAL_GENRES,
  deezerList,
  deezerPlaylistSchema,
  deezerRequest,
} from "../importLists/deezerPlaylists.ts";
import { logger, safeLogDiagnostic } from "../logger.ts";
import { listOf, orNull } from "../../db/helpers/storedSchemas.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import { interleaveLists, mapWithConcurrency } from "./helpers.ts";
import { withOwnedTracks } from "../queueTracks.ts";
import type { TrendingChartDaysRow, TrendingChartsRow } from "../../db/rows.ts";
import {
  TRENDING_REGION_CHOICES,
  WORLDWIDE_REGION,
  type TrendingRegionChoice,
} from "../../../lib/trendingRegions.ts";

const DEEZER_CHARTS_USER_ID = 637006841;
const WORLDWIDE_CHART_TITLE = "Top Worldwide";
const DEEZER_REGION_NAMES: Record<string, string> = {
  US: "USA",
  GB: "UK",
  CZ: "Czech Republic",
  CI: "Ivory Coast",
  TR: "Turkey",
};
const APPLE_FEED_URL = "https://rss.marketingtools.apple.com/api/v2";
const FALLBACK_REGION = "US";
const REGION_SETTING = "trendingRegion";
const SONG_LIMIT = 100;
const ALBUM_LIMIT = 100;
const ALBUM_RAIL_LIMIT = 25;
const ARTIST_LIMIT = 25;
const GENRE_TRACK_LIMIT = 50;
const GENRE_COVER_COUNT = 4;
const GENRE_SHARE_LIMIT = 6;
const HISTORY_DAYS = 30;
const SPOTLIGHT_DAYS = 14;
const FRESH_FOR_MS = 5 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
const APPLE_ATTEMPTS = 3;
const APPLE_TRANSIENT_STATUSES = new Set([502, 503, 504]);
const FRESHNESS_CHARTS = ["songs", "albums", "artists"];
const DAY_MS = 24 * 60 * 60 * 1000;

const infosSchema = v.looseObject({ country_iso: v.optional(v.string()) });

const appleAlbumSchema = v.fallback(
  v.looseObject({
    id: lenientText,
    name: lenientText,
    artistName: lenientText,
    artworkUrl100: lenientText,
    releaseDate: lenientText,
    genres: lenient(v.array(v.fallback(v.looseObject({ name: lenientText }), {}))),
  }),
  {},
);
const appleFeedSchema = v.fallback(
  v.looseObject({
    feed: lenient(v.looseObject({ results: lenient(v.array(appleAlbumSchema)) })),
  }),
  {},
);
type AppleAlbumPayload = v.InferOutput<typeof appleAlbumSchema>;

const text = (value: unknown) => String(value ?? "").trim();

const isPresent = <T>(value: T | null): value is T => value !== null;

const uniqueByKey = <T extends { key: string }>(items: T[]) => {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.key)) return false;
    seen.add(item.key);
    return true;
  });
};

const dayOf = (time: number) => new Date(time).toISOString().slice(0, 10);

const shiftDay = (day: string, offset: number) =>
  dayOf(Date.parse(`${day}T00:00:00Z`) + offset * DAY_MS);

const nonEmptyText = (value: unknown) => text(value) || null;

const songAlbumFields = (album: v.InferOutput<typeof deezerTrackSchema>["album"]) => ({
  albumName: nonEmptyText(album?.title),
  deezerAlbumId: nonEmptyText(album?.id),
  artworkUrl: album?.cover_medium || null,
  largeArtworkUrl: album?.cover_xl || null,
});

const toSong = (track: v.InferOutput<typeof deezerTrackSchema>) => {
  const key = text(track.id);
  const trackName = text(track.title);
  const artistName = text(track.artist?.name);
  if (!key || !trackName || !artistName) return null;
  const durationSeconds = Number(track.duration);
  return {
    key,
    trackName,
    artistName,
    ...songAlbumFields(track.album),
    durationMs: durationSeconds > 0 ? durationSeconds * 1000 : null,
    preview_url: track.preview ? deezerPreviewPath(key) : null,
  };
};

const toAlbum = (album: AppleAlbumPayload) => {
  const key = text(album.id);
  const name = text(album.name);
  const artistName = text(album.artistName);
  if (!key || !name || !artistName) return null;
  return {
    key,
    name,
    artistName,
    artworkUrl: album.artworkUrl100?.replace(/\/\d+x\d+bb\./, "/500x500bb.") || null,
    releaseDate: text(album.releaseDate) || null,
    genre:
      (album.genres || []).map((genre) => text(genre.name)).find((g) => g && g !== "Music") || null,
  };
};

const trendingSongSchema = v.looseObject({
  key: v.string(),
  trackName: v.string(),
  artistName: v.string(),
  albumName: orNull(v.string()),
  deezerAlbumId: orNull(v.string()),
  durationMs: orNull(v.number()),
  artworkUrl: orNull(v.string()),
  largeArtworkUrl: orNull(v.string()),
  preview_url: orNull(v.string()),
});

const trendingAlbumSchema = v.looseObject({
  key: v.string(),
  name: v.string(),
  artistName: v.string(),
  artworkUrl: orNull(v.string()),
  releaseDate: orNull(v.string()),
  genre: orNull(v.string()),
});

const trendingArtistSchema = v.looseObject({
  key: v.string(),
  name: v.string(),
  imageUrl: orNull(v.string()),
  fans: orNull(v.number()),
  mbid: orNull(v.string()),
});

const songsChartSchema = v.looseObject({
  playlistId: v.string(),
  playlistName: v.string(),
  items: listOf(trendingSongSchema),
});
const albumsChartSchema = v.looseObject({ items: listOf(trendingAlbumSchema) });
const artistsChartSchema = v.looseObject({ items: listOf(trendingArtistSchema) });
const genreChartSchema = v.looseObject({ name: v.string(), items: listOf(trendingSongSchema) });

type TrendingAlbum = v.InferOutput<typeof trendingAlbumSchema>;
type ChartDay = { day: string; keys: string[] };

export const chartPlaylistTitle = (region: string) => {
  if (region === WORLDWIDE_REGION) return WORLDWIDE_CHART_TITLE;
  const code = region.toUpperCase();
  try {
    return `Top ${DEEZER_REGION_NAMES[code] ?? new Intl.DisplayNames(["en"], { type: "region" }).of(code)}`;
  } catch {
    return WORLDWIDE_CHART_TITLE;
  }
};

async function fetchRegion() {
  const info = await deezerRequest(infosSchema, "/infos");
  const region = text(info.country_iso).toUpperCase();
  if (!/^[A-Z]{2}$/.test(region)) throw new Error("Deezer did not report a country");
  return region;
}

async function searchChartPlaylist(title: string) {
  const page = await deezerList(deezerPlaylistSchema, "/search/playlist", { q: title, limit: 25 });
  return page.items.find(
    (playlist) => playlist.user?.id === DEEZER_CHARTS_USER_ID && text(playlist.title) === title,
  );
}

async function findChartPlaylist(region: string) {
  const match =
    (await searchChartPlaylist(chartPlaylistTitle(region))) ||
    (await searchChartPlaylist(WORLDWIDE_CHART_TITLE));
  if (!match) throw new Error("Deezer has no chart playlist");
  return { id: text(match.id), name: text(match.title) };
}

async function fetchSongs(region: string) {
  const playlist = await findChartPlaylist(region);
  const page = await deezerList(deezerTrackSchema, `/playlist/${playlist.id}/tracks`, {
    limit: SONG_LIMIT,
  });
  const items = uniqueByKey(page.items.map(toSong).filter(isPresent));
  if (items.length === 0) throw new Error("Deezer returned an empty chart");
  return { playlistId: playlist.id, playlistName: playlist.name, items };
}

async function requestAppleFeed(url: string) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (attempt === APPLE_ATTEMPTS || !APPLE_TRANSIENT_STATUSES.has(response.status)) {
        return response;
      }
    } catch (error) {
      if (attempt === APPLE_ATTEMPTS) throw error;
    }
  }
}

async function fetchAppleAlbums(storefront: string) {
  const response = await requestAppleFeed(
    `${APPLE_FEED_URL}/${storefront}/music/most-played/${ALBUM_LIMIT}/albums.json`,
  );
  if (!response.ok) throw new Error(`Apple Music returned ${response.status}`);
  const body = v.parse(appleFeedSchema, await response.json().catch(() => null));
  const items = uniqueByKey((body.feed?.results || []).map(toAlbum).filter(isPresent));
  if (items.length === 0) throw new Error("Apple Music returned an empty chart");
  return { items };
}

async function fetchAlbums(region: string) {
  if (region !== WORLDWIDE_REGION) {
    try {
      return { region, data: await fetchAppleAlbums(region.toLowerCase()) };
    } catch (error) {
      if (region === FALLBACK_REGION) throw error;
    }
  }
  return { region: FALLBACK_REGION, data: await fetchAppleAlbums("us") };
}

async function fetchArtists() {
  const page = await deezerList(deezerArtistSchema, "/chart/0/artists", {
    limit: ARTIST_LIMIT,
  });
  const artists = page.items.filter((artist) => text(artist.name));
  const artistKey = (id: number) => `deezer-artist:${id}`;
  const ids = await lookupIds(artists.map((artist) => artistKey(artist.id))).catch(() => null);
  const items = await mapWithConcurrency(artists, 3, async (artist) => {
    const key = text(artist.id);
    const name = text(artist.name);
    const [details, mbid] = await Promise.all([
      deezerRequest(deezerArtistSchema, `/artist/${key}`).catch(() => null),
      ids?.get(artistKey(artist.id))?.artistMbid || guessArtistMbid(name),
    ]);
    return {
      key,
      name,
      imageUrl: artist.picture_xl || artist.picture_big || null,
      fans: Number(details?.nb_fan) || null,
      mbid: mbid || null,
    };
  });
  if (items.length === 0) throw new Error("Deezer returned an empty artist chart");
  return { items };
}

async function fetchGenreCharts() {
  const genres = EDITORIAL_GENRES.filter((genre) => genre.id !== 0);
  const charts = await mapWithConcurrency(genres, 2, async (genre) => {
    try {
      const page = await deezerList(deezerTrackSchema, `/chart/${genre.id}/tracks`, {
        limit: GENRE_TRACK_LIMIT,
      });
      const items = uniqueByKey(page.items.map(toSong).filter(isPresent));
      return items.length > 0 ? { id: genre.id, name: genre.name, items } : null;
    } catch {
      return null;
    }
  });
  const found = charts.filter(isPresent);
  if (found.length === 0) throw new Error("Deezer returned no genre charts");
  return found;
}

const chartAlbumIds = db.prepare<
  [string],
  { position: number; mbid: string | null; artistMbid: string | null }
>(`
  SELECT chart.key AS position, album.release_group_mbid AS mbid, artist.mbid AS artistMbid
    FROM json_each(?) AS chart
    JOIN library_albums AS album ON album.title = chart.value ->> 0 COLLATE NOCASE
    JOIN library_artists AS artist ON artist.id = album.artist_id
      AND artist.name = chart.value ->> 1 COLLATE NOCASE
   GROUP BY chart.key HAVING count(*) = 1
`);

const selectChartsStmt = db.prepare<[], TrendingChartsRow>("SELECT * FROM trending_charts");
const selectChartStmt = db.prepare<[string], TrendingChartsRow>(
  "SELECT * FROM trending_charts WHERE chart = ?",
);
const upsertChartStmt = db.prepare<[string, string, number, string]>(`
  INSERT INTO trending_charts (chart, region, updated_at, data) VALUES (?, ?, ?, ?)
  ON CONFLICT(chart) DO UPDATE SET
    region = excluded.region,
    updated_at = excluded.updated_at,
    data = excluded.data
`);
const selectDaysStmt = db.prepare<
  [string, number],
  Pick<TrendingChartDaysRow, "day" | "item_keys">
>("SELECT day, item_keys FROM trending_chart_days WHERE chart = ? ORDER BY day DESC LIMIT ?");
const upsertDayStmt = db.prepare<[string, string, string]>(`
  INSERT INTO trending_chart_days (chart, day, item_keys) VALUES (?, ?, ?)
  ON CONFLICT(chart, day) DO UPDATE SET item_keys = excluded.item_keys
`);
const pruneDaysStmt = db.prepare<[string]>("DELETE FROM trending_chart_days WHERE day < ?");

const saveChart = (chart: string, region: string, data: unknown, now: number) =>
  upsertChartStmt.run(chart, region, now, JSON.stringify(data));

const songHistoryKey = (region: string) => `songs:${region}`;

function readChart<Schema extends v.GenericSchema>(
  row: TrendingChartsRow | undefined,
  schema: Schema,
) {
  return row ? dbHelpers.readJSON(schema, row.data, `trending chart ${row.chart}`) : null;
}

function readDays(chart: string, limit: number): ChartDay[] {
  return selectDaysStmt.all(chart, limit).map((row) => ({
    day: row.day,
    keys: dbHelpers.readJSON(v.array(v.string()), row.item_keys, `trending chart ${chart}`) ?? [],
  }));
}

export function summarizeChartHistory(days: ChartDay[]) {
  const [latest, previous] = days;
  const previousPositions = previous
    ? new Map(previous.keys.map((key, index) => [key, index]))
    : null;
  const movementOf = (key: string, index: number) => {
    if (!previousPositions) return null;
    const before = previousPositions.get(key);
    return before === undefined ? ("new" as const) : before - index;
  };
  const lead = latest?.keys[0];
  if (!latest || days.length < 2 || lead === undefined) {
    return { movementOf, spotlight: null };
  }
  const keysByDay = new Map(days.map((entry) => [entry.day, entry.keys]));
  const ranks = Array.from({ length: SPOTLIGHT_DAYS }, (_, index) => {
    const keys = keysByDay.get(shiftDay(latest.day, index - (SPOTLIGHT_DAYS - 1)));
    const position = keys ? keys.indexOf(lead) : -1;
    return position === -1 ? null : position + 1;
  });
  let daysAtTop = 0;
  for (const [index, entry] of days.entries()) {
    if (entry.day !== shiftDay(latest.day, -index) || entry.keys[0] !== lead) break;
    daysAtTop += 1;
  }
  return { movementOf, spotlight: { ranks, daysAtTop } };
}

function summarizeGenres(albums: TrendingAlbum[]) {
  const counts = new Map<string, number>();
  for (const album of albums) {
    if (album.genre) counts.set(album.genre, (counts.get(album.genre) || 0) + 1);
  }
  const ranked = [...counts]
    .map(([name, count]) => ({ name, count }))
    .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name));
  const top = ranked.slice(0, GENRE_SHARE_LIMIT);
  return {
    total: albums.length,
    other: albums.length - top.reduce((sum, genre) => sum + genre.count, 0),
    genres: top,
  };
}

export const getTrendingRegionChoice = (): TrendingRegionChoice =>
  dbOps.getJSONSetting(REGION_SETTING, v.picklist(TRENDING_REGION_CHOICES)) ?? "auto";

async function chartRegion() {
  const choice = getTrendingRegionChoice();
  if (choice !== "auto") return choice;
  return fetchRegion().catch(() => selectChartStmt.get("songs")?.region || FALLBACK_REGION);
}

const isFresh = (now: number) => {
  const choice = getTrendingRegionChoice();
  return (
    FRESHNESS_CHARTS.every((chart) => {
      const row = selectChartStmt.get(chart);
      return row !== undefined && now - row.updated_at < FRESH_FOR_MS;
    }) &&
    (choice === "auto" || selectChartStmt.get("songs")?.region === choice)
  );
};

const regionalSections = (region: string, now: number) => ({
  songs: async () => {
    const songs = await fetchSongs(region);
    db.transaction(() => {
      saveChart("songs", region, songs, now);
      upsertDayStmt.run(
        songHistoryKey(region),
        dayOf(now),
        JSON.stringify(songs.items.map((item) => item.key)),
      );
      pruneDaysStmt.run(shiftDay(dayOf(now), -HISTORY_DAYS));
    })();
  },
  albums: async () => {
    const albums = await fetchAlbums(region);
    saveChart("albums", albums.region, albums.data, now);
  },
});

async function refreshSections(sections: Record<string, () => Promise<void>>) {
  const entries = Object.entries(sections);
  const failed = (
    await Promise.all(
      entries.map(([name, run]) =>
        run().then(
          () => [],
          (reason: unknown) => [{ name, reason }],
        ),
      ),
    )
  ).flat();
  for (const { name, reason } of failed) {
    logger.warn("discovery", `Could not refresh the trending ${name} chart`, {
      reason: safeLogDiagnostic(reason),
    });
  }
  if (failed.length === entries.length) throw new Error("Trending charts could not be refreshed");
}

export async function refreshTrendingCharts({
  now = Date.now(),
  force = false,
}: { now?: number; force?: boolean } = {}) {
  if (!force && isFresh(now)) return false;
  const region = await chartRegion();
  await refreshSections({
    ...regionalSections(region, now),
    artists: async () => {
      saveChart("artists", region, await fetchArtists(), now);
    },
    genres: async () => {
      const charts = await fetchGenreCharts();
      db.transaction(() => {
        for (const chart of charts) {
          saveChart(`genre:${chart.id}`, region, { name: chart.name, items: chart.items }, now);
        }
      })();
    },
  });
  return true;
}

export async function setTrendingRegion(choice: TrendingRegionChoice, now: number = Date.now()) {
  dbOps.setJSONSetting(REGION_SETTING, choice);
  await refreshSections(regionalSections(await chartRegion(), now));
}

function formatTrendingSongs(
  songs: v.InferOutput<typeof songsChartSchema> | null,
  songsRow: TrendingChartsRow | undefined,
  userId: number,
) {
  if (!songs) return null;
  const history = songsRow
    ? summarizeChartHistory(readDays(songHistoryKey(songsRow.region), HISTORY_DAYS))
    : null;
  return {
    playlistId: songs.playlistId,
    playlistName: songs.playlistName,
    libraryPlaylistId:
      flowPlaylistConfig.findSyncedPlaylist(userId, "deezer-playlist", songs.playlistId)?.id ??
      null,
    items: withOwnedTracks(
      songs.items.map((item, index) => ({
        ...item,
        position: index + 1,
        movement: history?.movementOf(item.key, index) ?? null,
      })),
    ),
    spotlight: history?.spotlight || null,
  };
}

function formatTrendingAlbums(albums: TrendingAlbum[]) {
  const rail = albums.slice(0, ALBUM_RAIL_LIMIT);
  const matches = chartAlbumIds.all(
    JSON.stringify(rail.map((item) => [item.name, item.artistName])),
  );
  const byIndex = new Map(matches.map((match) => [match.position, match]));
  return rail.map((item, index) => {
    const match = byIndex.get(index);
    return {
      ...item,
      position: index + 1,
      mbid: match?.mbid ?? null,
      artistMbid: match?.artistMbid ?? null,
    };
  });
}

function readTrendingGenres(byChart: Map<string, TrendingChartsRow>) {
  return EDITORIAL_GENRES.flatMap(({ id }) => {
    const chart = readChart(byChart.get(`genre:${id}`), genreChartSchema);
    if (!chart) return [];
    return [
      {
        id,
        name: chart.name,
        covers: chart.items
          .map((item) => item.artworkUrl)
          .filter((url) => url !== null)
          .slice(0, GENRE_COVER_COUNT),
        artists: [...new Set(chart.items.map((item) => item.artistName))].slice(0, 2),
      },
    ];
  });
}

export function getTrendingCharts(userId: number) {
  const rows = selectChartsStmt.all();
  const byChart = new Map(rows.map((row) => [row.chart, row]));
  const songsRow = byChart.get("songs");
  const songs = readChart(songsRow, songsChartSchema);
  const albums = readChart(byChart.get("albums"), albumsChartSchema);
  const artists = readChart(byChart.get("artists"), artistsChartSchema);

  return {
    region: songsRow?.region || byChart.get("albums")?.region || null,
    regionChoice: getTrendingRegionChoice(),
    updatedAt: rows.length > 0 ? Math.max(...rows.map((row) => row.updated_at)) : null,
    songs: formatTrendingSongs(songs, songsRow, userId),
    albums: albums ? formatTrendingAlbums(albums.items) : null,
    genreShare: albums ? summarizeGenres(albums.items) : null,
    artists: artists
      ? artists.items.map((item, index) => ({ ...item, position: index + 1 }))
      : null,
    genres: readTrendingGenres(byChart),
  };
}

const readGenreCharts = () =>
  EDITORIAL_GENRES.map(
    ({ id }) => readChart(selectChartStmt.get(`genre:${id}`), genreChartSchema)?.items ?? [],
  );

type ChartArtist = { artistName: string; mbid: string | null; imageUrl: string | null };

const uniqueArtists = (artists: ChartArtist[], limit: number) => {
  const seen = new Set<string>();
  return artists
    .filter(({ artistName }) => {
      const key = artistName.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, limit);
};

const readChartArtists = (): ChartArtist[] =>
  (readChart(selectChartStmt.get("artists"), artistsChartSchema)?.items ?? []).map((artist) => ({
    artistName: artist.name,
    mbid: artist.mbid,
    imageUrl: artist.imageUrl,
  }));

const readGenreArtists = () =>
  readGenreCharts().map((items) =>
    [...new Set(items.map((item) => item.artistName))].map((artistName): ChartArtist => ({
      artistName,
      mbid: null,
      imageUrl: null,
    })),
  );

export const getChartStarterArtists = (limit: number) =>
  uniqueArtists(interleaveLists(readChartArtists(), ...readGenreArtists()), limit);

export const getChartArtists = (limit: number) =>
  uniqueArtists([...readChartArtists(), ...interleaveLists(...readGenreArtists())], limit);

export function getChartTracks(limit: number) {
  const songs = readChart(selectChartStmt.get("songs"), songsChartSchema)?.items ?? [];
  return uniqueByKey([...songs, ...interleaveLists(...readGenreCharts())])
    .slice(0, limit)
    .map(({ artistName, trackName, albumName, durationMs }) => ({
      artistName,
      trackName,
      albumName,
      durationMs,
    }));
}

export function getTrendingGenreChart(genreId: number) {
  const row = selectChartStmt.get(`genre:${genreId}`);
  const chart = readChart(row, genreChartSchema);
  if (!row || !chart) return null;
  return {
    id: genreId,
    name: chart.name,
    region: row.region,
    updatedAt: row.updated_at,
    items: withOwnedTracks(chart.items.map((item, index) => ({ ...item, position: index + 1 }))),
  };
}
