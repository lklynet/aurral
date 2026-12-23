import { Hono } from "hono";
import type { InferResponseType } from "hono/client";
import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { catalogPreviewPath } from "../../../../lib/deezerPreview.ts";
import {
  idLookupSchema,
  freshReleasesSchema,
  toNormalizedFreshReleases,
  type EditorialIndex,
} from "../../../../lib/metadataMappers.ts";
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
} from "../../../../lib/trendingCharts.ts";
import {
  FALLBACK_REGION,
  TRENDING_REGION_CHOICES,
  WORLDWIDE_REGION,
  type TrendingRegionChoice,
} from "../../../../lib/trendingRegions.ts";
import type { discoveryClient } from "../../utils/api/clients/discovery.ts";
import { catalogDocument, editorial, editorialEdition } from "./catalog.ts";
import { editGuest, readGuest } from "./storage.ts";

type Charts = InferResponseType<typeof discoveryClient.trending.$get, 200>;
const regionInput = v.object({ region: v.picklist(TRENDING_REGION_CHOICES) });
const historySchema = v.array(v.object({ day: v.string(), keys: v.array(v.string()) }));

function historyFor(region: string, keys: string[]) {
  const key = "aurral.guest.charts." + region;
  const day = dayOf(Date.now());
  const cutoff = shiftDay(day, -HISTORY_DAYS);
  const days = [{ day, keys }];
  try {
    const raw = localStorage.getItem(key);
    const previous = raw ? v.parse(historySchema, JSON.parse(raw)) : [];
    days.push(...previous.filter((entry) => entry.day < day && entry.day > cutoff));
    const stored = JSON.stringify(days);
    if (raw !== stored) localStorage.setItem(key, stored);
  } catch {}
  return summarizeChartHistory(days);
}

const countryFor = (choice: TrendingRegionChoice) => (choice === "auto" ? FALLBACK_REGION : choice);

async function appleFeed(storefront: string, kind: "songs" | "albums") {
  const data = await catalogDocument("charts/" + storefront + "/" + kind, appleFeedSchema);
  return data.feed?.results ?? [];
}

async function albumsFor(region: string) {
  try {
    return await regionalChart(region, async (storefront) =>
      appleAlbums(await appleFeed(storefront, "albums")),
    );
  } catch {
    const releases = await catalogDocument("fresh-releases", freshReleasesSchema);
    return freshAlbums(toNormalizedFreshReleases(releases));
  }
}

async function songsFor(region: string, index: Promise<EditorialIndex | null>) {
  try {
    return await regionalChart(region, async (storefront) =>
      appleSongs(await appleFeed(storefront, "songs"), storefront, region, catalogPreviewPath),
    );
  } catch {
    const entry = freshChartEntry(await index);
    if (!entry) return null;
    const edition = await editorialEdition(entry);
    return editorialChart(entry.id, region, edition.tracks, catalogPreviewPath);
  }
}

function genreCards(index: EditorialIndex | null) {
  if (!index) return [];
  return genreChartEntries(index).map(({ id, name, entry, channel }) => {
    const choices = [entry, ...index.forChannel(channel)];
    const covers = [...new Set(choices.flatMap((e) => e.image || []))].slice(0, 4);
    return { id, name, covers, artists: [] };
  });
}

async function chartIds(keys: string[]) {
  if (keys.length === 0) return {};
  const query = new URLSearchParams({ keys: keys.sort().join(",") });
  const result = await catalogDocument("chart-ids?" + query, idLookupSchema).catch(() => null);
  return result?.ids ?? {};
}

function chartSongs(
  region: string,
  songs: Awaited<ReturnType<typeof songsFor>>,
  ids: Awaited<ReturnType<typeof chartIds>>,
) {
  if (!songs) return null;
  const history = historyFor(
    region,
    songs.data.items.map((item) => item.key),
  );
  return {
    ...songs.data,
    libraryPlaylistId: null,
    spotlight: history.spotlight,
    items: songs.data.items.map((item, i) => {
      const appleId = songs.signals[i]?.appleArtistId;
      const artistMbid = appleId && ids["apple-artist:" + appleId]?.artistId;
      return {
        ...item,
        ...(artistMbid && { artistMbid }),
        position: i + 1,
        movement: history.movementOf(item.key, i),
        owned: null,
      };
    }),
  };
}

async function charts(regionChoice: TrendingRegionChoice): Promise<Charts> {
  const region = countryFor(regionChoice);
  const catalog = editorial();
  const [songs, albums, index] = await Promise.all([
    songsFor(region, catalog).catch(() => null),
    albumsFor(region).catch(() => null),
    catalog,
  ]);
  const genres = genreCards(index);
  if (!songs && !albums && !genres.length) throw new HTTPException(502);
  const artists = rankArtistsFromSignals([...(songs?.signals ?? []), ...(albums?.signals ?? [])]);
  const rail = albums?.items.slice(0, ALBUM_RAIL_LIMIT) ?? [];
  const ids = await chartIds([
    ...artists.flatMap((a) => (a.appleArtistId ? ["apple-artist:" + a.appleArtistId] : [])),
    ...rail.flatMap((a) => (a.mbid ? [] : ["apple-album:" + a.key])),
  ]);
  return {
    region,
    regionChoice,
    updatedAt: Date.now(),
    songs: chartSongs(region, songs, ids),
    albums:
      albums &&
      rail.map((item, i) => {
        const match = ids["apple-album:" + item.key];
        return {
          ...item,
          position: i + 1,
          mbid: match?.albumId ?? item.mbid,
          artistMbid: match?.artistId ?? item.artistMbid,
        };
      }),
    genreShare: albums && summarizeGenres(albums.items),
    artists: artists.map(({ name, appleArtistId, fallbackImage }, i) => ({
      key: appleArtistId ?? name,
      name,
      imageUrl: fallbackImage,
      position: i + 1,
      fans: null,
      mbid: ids["apple-artist:" + appleArtistId]?.artistId ?? null,
    })),
    genres,
  };
}

const regionChoice = () => readGuest().chartRegion ?? WORLDWIDE_REGION;

export const trendingRoutes = new Hono()
  .get("/discover/trending", async (c) => c.json(await charts(regionChoice())))
  .put("/discover/trending/region", async (c) => {
    const input = v.safeParse(regionInput, await c.req.json());
    if (!input.success) throw new HTTPException(400);
    const { region } = input.output;
    const result = await charts(region);
    editGuest((state) => {
      state.chartRegion = region;
    });
    return c.json(result);
  })
  .get("/discover/trending/genres/:genreId", async (c) => {
    const id = Number(c.req.param("genreId"));
    const index = await editorial();
    if (!index) throw new HTTPException(502);
    const chart = genreChartEntries(index).find((item) => item.id === id);
    if (!chart) throw new HTTPException(404);
    const { tracks } = await editorialEdition(chart.entry);
    const items = editorialSongs(tracks.slice(0, GENRE_TRACK_LIMIT), catalogPreviewPath);
    return c.json({
      id,
      name: chart.name,
      region: countryFor(regionChoice()),
      updatedAt: Date.now(),
      items: items.map((track, i) => ({ ...track, position: i + 1, owned: null })),
    });
  });
