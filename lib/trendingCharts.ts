import * as v from "valibot";
import { lenient, listOf, orNull } from "./storedSchemas.ts";
import { CHART_SIZE, FALLBACK_REGION, WORLDWIDE_REGION } from "./trendingRegions.ts";
import type {
  EditorialIndex,
  PublishedTrack,
  toNormalizedFreshReleases,
} from "./metadataMappers.ts";

const lenientText = lenient(v.string());
type PreviewPath = (artist: string, track: string, durationMs?: number | null) => string | null;
const WORLDWIDE_CHART_TITLE = "Top Worldwide";
const REGION_NAMES: Record<string, string> = {
  US: "USA",
  GB: "UK",
  CZ: "Czech Republic",
  CI: "Ivory Coast",
  TR: "Turkey",
};
export const ALBUM_RAIL_LIMIT = 25;
const ARTIST_LIMIT = 25;
export const GENRE_TRACK_LIMIT = 50;
const GENRE_SHARE_LIMIT = 6;
export const HISTORY_DAYS = 30;
const SPOTLIGHT_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
const GENRE_ARCHETYPE_PRIORITY = ["fresh", "rising", "now", "essentials"] as const;

const chartText = v.pipe(v.string(), v.trim(), v.nonEmpty());
const appleEntrySchema = v.looseObject({
  id: chartText,
  name: chartText,
  artistName: chartText,
  artistId: lenientText,
  durationMs: lenient(v.pipe(v.number(), v.integer(), v.minValue(1))),
  artworkUrl100: lenientText,
  releaseDate: lenientText,
  genres: lenient(v.array(v.fallback(v.looseObject({ name: lenientText }), {}))),
});
export const chartFeedSchema = v.looseObject({
  feed: v.looseObject({ results: v.pipe(listOf(appleEntrySchema), v.nonEmpty()) }),
});
type AppleEntryPayload = v.InferOutput<typeof appleEntrySchema>;

const text = (value: unknown) => String(value ?? "").trim();

const isPresent = <T>(value: T | null): value is T => value !== null;

export const uniqueByKey = <T extends { key: string }>(items: T[]) => {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.key)) return false;
    seen.add(item.key);
    return true;
  });
};

export const dayOf = (time: number) => new Date(time).toISOString().slice(0, 10);

export const shiftDay = (day: string, offset: number) =>
  dayOf(Date.parse(`${day}T00:00:00Z`) + offset * DAY_MS);

const scaleAppleArt = (url: string | undefined, size: number) =>
  url?.replace(/\/\d+x\d+bb\./, `/${size}x${size}bb.`) || null;

export const trendingSongSchema = v.looseObject({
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

export const trendingAlbumSchema = v.looseObject({
  key: v.string(),
  name: v.string(),
  artistName: v.string(),
  artworkUrl: orNull(v.string()),
  releaseDate: orNull(v.string()),
  genre: orNull(v.string()),
});

type TrendingSong = v.InferOutput<typeof trendingSongSchema>;
export type TrendingAlbum = v.InferOutput<typeof trendingAlbumSchema>;
export type ChartDay = { day: string; keys: string[] };
export type ArtistSignal = {
  name: string;
  appleArtistId: string | null;
  score: number;
  fallbackImage: string | null;
};

const toAppleSong = (entry: AppleEntryPayload, preview: PreviewPath) => {
  const key = text(entry.id);
  const trackName = text(entry.name);
  const artistName = text(entry.artistName);
  if (!key || !trackName || !artistName) return null;
  const artworkUrl = scaleAppleArt(entry.artworkUrl100, 300);
  const largeArtworkUrl = scaleAppleArt(entry.artworkUrl100, 600);
  return {
    song: {
      key,
      trackName,
      artistName,
      albumName: null,
      deezerAlbumId: null,
      durationMs: entry.durationMs ?? null,
      artworkUrl,
      largeArtworkUrl,
      preview_url: preview(artistName, trackName, entry.durationMs),
    } satisfies TrendingSong,
    appleArtistId: text(entry.artistId) || null,
  };
};

const toAppleAlbum = (entry: AppleEntryPayload) => {
  const key = text(entry.id);
  const name = text(entry.name);
  const artistName = text(entry.artistName);
  if (!key || !name || !artistName) return null;
  return {
    album: {
      key,
      mbid: null,
      artistMbid: null,
      name,
      artistName,
      artworkUrl: scaleAppleArt(entry.artworkUrl100, 500),
      releaseDate: text(entry.releaseDate) || null,
      genre:
        (entry.genres || []).map((genre) => text(genre.name)).find((g) => g && g !== "Music") ||
        null,
    } satisfies TrendingAlbum,
    appleArtistId: text(entry.artistId) || null,
  };
};

export const chartPlaylistTitle = (region: string) => {
  if (region === WORLDWIDE_REGION) return WORLDWIDE_CHART_TITLE;
  const code = region.toUpperCase();
  try {
    return `Top ${REGION_NAMES[code] ?? new Intl.DisplayNames(["en"], { type: "region" }).of(code)}`;
  } catch {
    return WORLDWIDE_CHART_TITLE;
  }
};

export function appleSongs(
  raw: AppleEntryPayload[],
  storefront: string,
  region: string,
  preview: PreviewPath,
) {
  const parsed = raw.map((song) => toAppleSong(song, preview)).filter(isPresent);
  const seen = new Set<string>();
  const items: TrendingSong[] = [];
  const signals: ArtistSignal[] = [];
  for (const entry of parsed) {
    if (seen.has(entry.song.key)) continue;
    seen.add(entry.song.key);
    items.push(entry.song);
    signals.push({
      name: entry.song.artistName,
      appleArtistId: entry.appleArtistId,
      score: CHART_SIZE + 1 - items.length,
      fallbackImage: entry.song.largeArtworkUrl || entry.song.artworkUrl,
    });
  }
  if (items.length === 0) throw new Error("Apple Music returned an empty songs chart");
  return {
    data: {
      playlistId: `apple-songs:${storefront}`,
      playlistName: chartPlaylistTitle(region),
      items,
    },
    signals,
  };
}

export function appleAlbums(raw: AppleEntryPayload[]) {
  const parsed = raw.map(toAppleAlbum).filter(isPresent);
  const seen = new Set<string>();
  const items: (typeof parsed)[number]["album"][] = [];
  const signals: ArtistSignal[] = [];
  for (const entry of parsed) {
    if (seen.has(entry.album.key)) continue;
    seen.add(entry.album.key);
    items.push(entry.album);
    signals.push({
      name: entry.album.artistName,
      appleArtistId: entry.appleArtistId,
      score: CHART_SIZE + 1 - items.length,
      fallbackImage: entry.album.artworkUrl,
    });
  }
  if (items.length === 0) throw new Error("Apple Music returned an empty albums chart");
  return { items, signals };
}

export function freshAlbums(releases: ReturnType<typeof toNormalizedFreshReleases>) {
  const items = uniqueByKey(
    releases.slice(0, CHART_SIZE).map((release) => ({
      key: release.releaseGroupMbid,
      mbid: release.releaseGroupMbid,
      artistMbid: release.artistMbids[0] ?? null,
      name: release.title,
      artistName: release.artistName,
      artworkUrl: release.coverUrl,
      releaseDate: release.releaseDate,
      genre: null,
    })),
  );
  if (items.length === 0) throw new Error("AurralBrainz fresh releases empty");
  return {
    items,
    signals: items.map((item, index): ArtistSignal => ({
      name: item.artistName,
      appleArtistId: null,
      score: items.length - index,
      fallbackImage: item.artworkUrl,
    })),
  };
}

export async function regionalChart<T>(region: string, load: (storefront: string) => Promise<T>) {
  if (region !== WORLDWIDE_REGION && region !== FALLBACK_REGION) {
    try {
      return await load(region.toLowerCase());
    } catch {}
  }
  return load(FALLBACK_REGION.toLowerCase());
}

export function editorialSongs(tracks: PublishedTrack[], preview: PreviewPath) {
  return uniqueByKey(
    tracks.map((track): TrendingSong => ({
      key: track.recordingId,
      trackMbid: track.recordingId,
      artistMbid: track.artistId,
      albumMbid: track.albumId,
      trackName: track.title,
      artistName: track.artistName,
      albumName: track.albumTitle,
      deezerAlbumId: null,
      durationMs: track.durationMs,
      artworkUrl: track.cover,
      largeArtworkUrl: track.cover,
      preview_url: preview(track.artistName, track.title, track.durationMs),
    })),
  );
}

export function freshChartEntry(index: EditorialIndex | null) {
  return (
    index?.get("pulse-fresh") ??
    index?.forArchetype("fresh")[0] ??
    index?.forArchetype("year")[0] ??
    null
  );
}

export function editorialChart(
  id: string,
  region: string,
  tracks: PublishedTrack[],
  preview: PreviewPath,
) {
  const items = editorialSongs(tracks, preview);
  if (items.length === 0) throw new Error("AurralBrainz editorial tracks empty");
  return {
    data: {
      playlistId: `aurral-editorial:${id}`,
      playlistName: chartPlaylistTitle(region),
      items,
    },
    signals: items.map((item, index): ArtistSignal => ({
      name: item.artistName,
      appleArtistId: null,
      score: items.length - index,
      fallbackImage: item.artworkUrl,
    })),
  };
}

export function genreChartEntries(index: EditorialIndex) {
  return index.channels.flatMap((channel, idx) => {
    const entries = index.forChannel(channel.key);
    const chosen =
      GENRE_ARCHETYPE_PRIORITY.map((archetype) =>
        entries.find((entry) => entry.archetype === archetype),
      ).find(Boolean) ?? entries[0];
    return chosen ? [{ id: idx + 1, name: channel.name, channel: channel.key, entry: chosen }] : [];
  });
}

export function rankArtistsFromSignals(signals: ArtistSignal[]) {
  const byName = new Map<string, ArtistSignal>();
  for (const signal of signals) {
    const name = text(signal.name);
    if (!name || /^various artists$/i.test(name)) continue;
    const key = name.toLowerCase();
    const existing = byName.get(key);
    if (existing) {
      existing.score += signal.score;
      existing.appleArtistId ||= signal.appleArtistId;
      existing.fallbackImage ||= signal.fallbackImage;
    } else {
      byName.set(key, { ...signal, name });
    }
  }
  return [...byName.values()].sort((a, b) => b.score - a.score).slice(0, ARTIST_LIMIT);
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

export function summarizeGenres(albums: TrendingAlbum[]) {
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
