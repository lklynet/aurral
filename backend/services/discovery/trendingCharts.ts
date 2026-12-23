import * as v from "valibot";
import {
  ALBUM_RAIL_LIMIT,
  GENRE_TRACK_LIMIT,
  HISTORY_DAYS,
  appleAlbums,
  appleFeedSchema,
  appleSongs,
  dayOf,
  editorialChart,
  editorialSongs,
  freshAlbums,
  freshChartEntry,
  regionalChart,
  genreChartEntries,
  rankArtistsFromSignals,
  shiftDay,
  summarizeChartHistory,
  summarizeGenres,
  trendingAlbumSchema,
  trendingSongSchema,
  uniqueByKey,
  type ArtistSignal,
  type ChartDay,
  type TrendingAlbum,
} from "../../../lib/trendingCharts.ts";
export { chartPlaylistTitle, summarizeChartHistory } from "../../../lib/trendingCharts.ts";
import { db, dbHelpers } from "../../config/db-sqlite.ts";
import { dbOps } from "../../db/helpers/index.ts";
import { guessArtistMbid } from "../artistMatch.ts";
import { selectBestArtistImage } from "../imageRanking.ts";
import {
  getArtistByMbid,
  getEditorialEdition,
  getEditorialIndex,
  getFreshReleases,
  lookupIds,
} from "../providers/metadataProvider.ts";
import { logger, safeLogDiagnostic } from "../logger.ts";
import { lenient, listOf, orNull } from "../../db/helpers/storedSchemas.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import { interleaveLists, mapWithConcurrency } from "./helpers.ts";
import { withOwnedTracks } from "../queueTracks.ts";
import { deezerPreviewSearchPath } from "../../../lib/deezerPreview.ts";
import type { TrendingChartDaysRow, TrendingChartsRow } from "../../db/rows.ts";
import {
  appleChartUrl,
  FALLBACK_REGION,
  TRENDING_REGION_CHOICES,
  type TrendingRegionChoice,
} from "../../../lib/trendingRegions.ts";

const ITUNES_LOOKUP_URL = "https://itunes.apple.com/lookup";
const REGION_SETTING = "trendingRegion";
const GENRE_COVER_COUNT = 4;
const FRESH_FOR_MS = 5 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
const APPLE_ATTEMPTS = 3;
const APPLE_TRANSIENT_STATUSES = new Set([502, 503, 504]);
const FRESHNESS_CHARTS = ["songs", "albums", "artists"];

const isPresent = <T>(value: T | null): value is T => value !== null;

const itunesLookupSchema = v.looseObject({
  results: v.array(
    v.fallback(
      v.looseObject({ trackId: lenient(v.number()), trackTimeMillis: lenient(v.number()) }),
      {},
    ),
  ),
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

async function fetchAppleFeed(storefront: string, kind: "songs" | "albums") {
  const response = await requestAppleFeed(appleChartUrl(storefront, kind));
  if (!response.ok) throw new Error(`Apple Music returned ${response.status}`);
  const body = v.parse(appleFeedSchema, await response.json().catch(() => null));
  const results = body.feed?.results || [];
  if (results.length === 0) throw new Error("Apple Music returned an empty chart");
  return results;
}

async function fetchAppleSongLengths(storefront: string, ids: string[]) {
  const query = new URLSearchParams({ id: ids.join(","), country: storefront });
  const response = await requestAppleFeed(`${ITUNES_LOOKUP_URL}?${query}`);
  if (!response.ok) throw new Error(`iTunes returned ${response.status}`);
  const { results } = v.parse(itunesLookupSchema, await response.json());
  return new Map(results.map((song) => [String(song.trackId), song.trackTimeMillis]));
}

async function fetchAppleSongsForStorefront(storefront: string, region: string) {
  const result = appleSongs(
    await fetchAppleFeed(storefront, "songs"),
    storefront,
    region,
    deezerPreviewSearchPath,
  );
  const lengths = await fetchAppleSongLengths(
    storefront,
    result.data.items.map((song) => song.key),
  ).catch(() => null);
  for (const song of result.data.items) {
    const length = lengths?.get(song.key);
    if (!length) continue;
    song.durationMs = length;
    song.preview_url = deezerPreviewSearchPath(song.artistName, song.trackName, length);
  }
  return result;
}

async function fetchAurralSongsFallback(region: string) {
  const entry = freshChartEntry(await getEditorialIndex());
  if (!entry) throw new Error("AurralBrainz editorial catalog unavailable");
  const edition = await getEditorialEdition(entry);
  if (!edition?.tracks.length) throw new Error("AurralBrainz editorial edition empty");
  return editorialChart(entry.id, region, edition.tracks, deezerPreviewSearchPath);
}

async function fetchSongs(region: string) {
  try {
    return await regionalChart(region, (storefront) =>
      fetchAppleSongsForStorefront(storefront, region),
    );
  } catch {
    return fetchAurralSongsFallback(region);
  }
}

async function fetchAlbums(region: string) {
  const result = await regionalChart(region, async (storefront) => ({
    ...appleAlbums(await fetchAppleFeed(storefront, "albums")),
    region: storefront.toUpperCase(),
  })).catch(async () => ({
    ...freshAlbums(await getFreshReleases()),
    region: FALLBACK_REGION,
  }));
  return { region: result.region, data: { items: result.items }, signals: result.signals };
}

async function resolveArtistMbid(
  artist: ArtistSignal,
  ids: Awaited<ReturnType<typeof lookupIds>> | null,
) {
  if (artist.appleArtistId) {
    const mapped = ids?.get(`apple-artist:${artist.appleArtistId}`)?.artistMbid;
    if (mapped) return mapped;
  }
  return (await guessArtistMbid(artist.name).catch(() => null)) || null;
}

function resolveHydratedImage(
  detail: Awaited<ReturnType<typeof getArtistByMbid>> | null,
  fallbackImage: string | null,
) {
  const best = selectBestArtistImage(detail?.images)?.url;
  if (best) return best;
  if (fallbackImage) return fallbackImage;
  return detail?.albums.find((album) => album.cover)?.cover ?? null;
}

async function hydrateTrendingArtist(
  artist: ArtistSignal,
  index: number,
  ids: Awaited<ReturnType<typeof lookupIds>> | null,
) {
  const mbid = await resolveArtistMbid(artist, ids);
  const detail = mbid ? await getArtistByMbid(mbid).catch(() => null) : null;
  return {
    key: mbid || artist.appleArtistId || `artist:${index + 1}:${artist.name.toLowerCase()}`,
    name: detail?.name || artist.name,
    imageUrl: resolveHydratedImage(detail, artist.fallbackImage),
    fans: detail?.listeners ?? null,
    mbid,
  };
}

async function fetchArtists(signals: ArtistSignal[]) {
  let ranked = rankArtistsFromSignals(signals);
  if (ranked.length === 0) {
    const releases = (await getFreshReleases().catch(() => null)) ?? [];
    ranked = rankArtistsFromSignals(
      releases.map((release, index) => ({
        name: release.artistName,
        appleArtistId: null,
        score: Math.max(1, 100 - index),
        fallbackImage: release.coverUrl,
      })),
    );
  }
  if (ranked.length === 0) throw new Error("No trending artists available");

  const appleKeys = ranked
    .map((artist) => (artist.appleArtistId ? `apple-artist:${artist.appleArtistId}` : null))
    .filter(isPresent);
  const ids = appleKeys.length > 0 ? await lookupIds(appleKeys).catch(() => null) : null;

  const items = await mapWithConcurrency(ranked, 4, (artist, index) =>
    hydrateTrendingArtist(artist, index, ids),
  );
  return { items };
}

async function fetchGenreCharts() {
  const index = await getEditorialIndex();
  if (!index?.channels.length) throw new Error("AurralBrainz editorial channels unavailable");
  const targets = genreChartEntries(index);
  const charts = await mapWithConcurrency(targets, 4, async ({ id, name, entry }) => {
    try {
      const edition = await getEditorialEdition(entry);
      if (!edition?.tracks.length) return null;
      const items = editorialSongs(
        edition.tracks.slice(0, GENRE_TRACK_LIMIT),
        deezerPreviewSearchPath,
      );
      return items.length > 0 ? { id, name, items } : null;
    } catch {
      return null;
    }
  });
  const found = charts.filter(isPresent);
  if (found.length === 0) throw new Error("AurralBrainz returned no genre charts");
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
const selectGenreChartsStmt = db.prepare<[], TrendingChartsRow>(
  "SELECT * FROM trending_charts WHERE chart LIKE 'genre:%'",
);
const deleteGenreChartsStmt = db.prepare("DELETE FROM trending_charts WHERE chart LIKE 'genre:%'");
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

export const getTrendingRegionChoice = (): TrendingRegionChoice =>
  dbOps.getJSONSetting(REGION_SETTING, v.picklist(TRENDING_REGION_CHOICES)) ?? "auto";

function chartRegion() {
  const choice = getTrendingRegionChoice();
  if (choice !== "auto") return choice;
  return FALLBACK_REGION;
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

async function runSections(sections: Record<string, () => Promise<void>>) {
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
  return failed.length < entries.length;
}

async function refreshRegional(region: string, now: number) {
  const signals: ArtistSignal[] = [];
  const primaryOk = await runSections({
    songs: async () => {
      const result = await fetchSongs(region);
      // Tied artists rank in this order, so songs go first even when albums load sooner.
      signals.unshift(...result.signals);
      db.transaction(() => {
        saveChart("songs", region, result.data, now);
        upsertDayStmt.run(
          songHistoryKey(region),
          dayOf(now),
          JSON.stringify(result.data.items.map((item) => item.key)),
        );
        pruneDaysStmt.run(shiftDay(dayOf(now), -HISTORY_DAYS));
      })();
    },
    albums: async () => {
      const result = await fetchAlbums(region);
      signals.push(...result.signals);
      saveChart("albums", result.region, result.data, now);
    },
  });
  return { primaryOk, signals };
}

export async function refreshTrendingCharts({
  now = Date.now(),
  force = false,
}: { now?: number; force?: boolean } = {}) {
  if (!force && isFresh(now)) return false;
  const region = chartRegion();
  const { primaryOk, signals } = await refreshRegional(region, now);
  const secondaryOk = await runSections({
    artists: async () => {
      saveChart("artists", region, await fetchArtists(signals), now);
    },
    genres: async () => {
      const charts = await fetchGenreCharts();
      db.transaction(() => {
        deleteGenreChartsStmt.run();
        for (const chart of charts) {
          saveChart(`genre:${chart.id}`, region, { name: chart.name, items: chart.items }, now);
        }
      })();
    },
  });
  if (!primaryOk && !secondaryOk) throw new Error("Trending charts could not be refreshed");
  return true;
}

export async function setTrendingRegion(choice: TrendingRegionChoice, now: number = Date.now()) {
  dbOps.setJSONSetting(REGION_SETTING, choice);
  const region = chartRegion();
  const { primaryOk, signals } = await refreshRegional(region, now);
  if (!primaryOk) throw new Error("Trending charts could not be refreshed");
  await runSections({
    artists: async () => {
      saveChart("artists", region, await fetchArtists(signals), now);
    },
  });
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
    libraryPlaylistId: /^\d+$/.test(songs.playlistId)
      ? (flowPlaylistConfig.findSyncedPlaylist(userId, "deezer-playlist", songs.playlistId)?.id ??
        null)
      : null,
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

function parseGenreRows(rows: TrendingChartsRow[]) {
  return rows
    .flatMap((row) => {
      const match = /^genre:(\d+)$/.exec(row.chart);
      if (!match) return [];
      const chart = readChart(row, genreChartSchema);
      if (!chart) return [];
      return [{ id: Number(match[1]), chart }];
    })
    .sort((a, b) => a.id - b.id);
}

function readTrendingGenres(rows: TrendingChartsRow[]) {
  return parseGenreRows(rows).map(({ id, chart }) => ({
    id,
    name: chart.name,
    covers: chart.items
      .map((item) => item.artworkUrl)
      .filter((url) => url !== null)
      .slice(0, GENRE_COVER_COUNT),
    artists: [...new Set(chart.items.map((item) => item.artistName))].slice(0, 2),
  }));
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
    genres: readTrendingGenres(rows),
  };
}

const readGenreCharts = () =>
  parseGenreRows(selectGenreChartsStmt.all()).map(({ chart }) => chart.items);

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
