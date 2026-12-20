import { profileListening } from "./profileListening.ts";
import { isVariousArtistsCredit } from "../../../lib/artistCredit.ts";
import { genreKey } from "../../../lib/genreKey.ts";
import { MBID_PATTERN } from "../../../lib/mbid.ts";
import type { ProfileRange } from "../../../lib/profileTelemetry.ts";
import { db } from "../../config/db-sqlite.ts";
import type { LibraryEntityGenresRow } from "../../db/rows.ts";
import { topPlaysWithArt, type TopPlays } from "../friendArt.ts";
import { getCachedArtistsByMbid } from "../providers/metadataProvider.ts";
import { serverTimeZone } from "../serverTimeZone.ts";
import { enrichWrappedPlaysFromLibrary, readLocalWrappedHistory } from "./history.ts";
import { calculateWrapped, mergeWrappedPlays, wrappedKey, type WrappedPlay } from "./metrics.ts";

const TOP_PLAYS_DAYS = 30;
const SIX_MONTHS_DAYS = 180;
const TOP_TRACKS = 10;
const TOP_GENRES = 12;
const DAY_MS = 86_400_000;
const ALBUM_SESSION_GAP_MS = 45 * 60_000;
const SQL_CHUNK = 400;

const WEEKDAY_INDEX: Record<string, number> = {
  Mon: 0,
  Tue: 1,
  Wed: 2,
  Thu: 3,
  Fri: 4,
  Sat: 5,
  Sun: 6,
};

const known = (mbid: string | null | undefined) => (mbid && MBID_PATTERN.test(mbid) ? mbid : null);

function rangeStart(now: number, range: ProfileRange) {
  if (range === "all") return 0;
  if (range === "6m") return now - SIX_MONTHS_DAYS * DAY_MS;
  return now - TOP_PLAYS_DAYS * DAY_MS;
}

function compilationCandidates(plays: WrappedPlay[]) {
  const groups = new Map<
    string,
    { artists: Set<string>; hasVaAlbum: boolean; hasUnresolved: boolean; plays: WrappedPlay[] }
  >();
  const add = (key: string, play: WrappedPlay) => {
    const group = groups.get(key) ?? {
      artists: new Set<string>(),
      hasVaAlbum: false,
      hasUnresolved: false,
      plays: [],
    };
    group.artists.add(wrappedKey(play.artist));
    if (isVariousArtistsCredit(play.albumArtist)) group.hasVaAlbum = true;
    if (!play.albumArtist) group.hasUnresolved = true;
    group.plays.push(play);
    groups.set(key, group);
  };
  const candidates = new Set<WrappedPlay>();
  for (const play of plays) {
    if (isVariousArtistsCredit(play.artist, play.artistMbid)) candidates.add(play);
    if (play.albumMbid) add(`mbid:${play.albumMbid.toLowerCase()}`, play);
    if (play.album) add(`title:${wrappedKey(play.album)}`, play);
  }
  for (const group of groups.values()) {
    if (group.hasUnresolved && (group.artists.size > 1 || group.hasVaAlbum)) {
      for (const play of group.plays) candidates.add(play);
    }
  }
  return [...candidates];
}

function enrichTopPlayCredits(plays: WrappedPlay[]) {
  const candidates = compilationCandidates(plays);
  if (!candidates.length) return;
  enrichWrappedPlaysFromLibrary(candidates, { includeGenres: false });
}

function loadEntityGenres(kind: "artists" | "albums", ids: number[]) {
  const map = new Map<number, string[]>();
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += SQL_CHUNK) {
    const chunk = unique.slice(i, i + SQL_CHUNK);
    const rows = db
      .prepare<(string | number)[], Pick<LibraryEntityGenresRow, "entity_id" | "name" | "source">>(
        `SELECT entity_id, name, source FROM library_entity_genres
         WHERE entity_kind = ? AND entity_id IN (${chunk.map(() => "?").join(",")})
         ORDER BY entity_id, (source = 'catalog') DESC, rank, name`,
      )
      .all(kind, ...chunk);
    const hasCatalog = new Set(
      rows.filter((row) => row.source === "catalog").map((row) => row.entity_id),
    );
    for (const row of rows) {
      if (hasCatalog.has(row.entity_id) && row.source !== "catalog") continue;
      const list = map.get(row.entity_id);
      if (list) list.push(row.name);
      else map.set(row.entity_id, [row.name]);
    }
  }
  return map;
}

function loadPreviouslyHeardArtists(userId: number, before: number, artists: string[]) {
  const seen = new Set<string>();
  if (before <= 0 || !artists.length) return seen;
  const unique = [...new Set(artists.filter(Boolean))];
  for (let i = 0; i < unique.length; i += SQL_CHUNK) {
    const chunk = unique.slice(i, i + SQL_CHUNK);
    const rows = db
      .prepare<(number | string)[], { artist: string }>(
        `SELECT DISTINCT lower(artist) AS artist FROM play_events
         WHERE user_id = ? AND played_at < ? AND artist COLLATE NOCASE IN (${chunk.map(() => "?").join(",")})`,
      )
      .all(userId, before, ...chunk);
    for (const row of rows) seen.add(row.artist);
  }
  return seen;
}

function computeHeatmap(plays: WrappedPlay[], timeZone: string) {
  const hours: number[] = [];
  const heatmap = Array.from({ length: 168 }, () => 0);
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    hour: "numeric",
    hourCycle: "h23",
  });
  for (const play of plays) {
    let day = 0;
    let hour = 0;
    for (const part of formatter.formatToParts(play.playedAt)) {
      if (part.type === "weekday") day = WEEKDAY_INDEX[part.value] ?? 0;
      else if (part.type === "hour") hour = Number(part.value) % 24;
    }
    hours.push(hour);
    const idx = day * 24 + hour;
    heatmap[idx] = (heatmap[idx] ?? 0) + 1;
  }
  return { hours, heatmap };
}

function compareAlbumIdentifiers(a: WrappedPlay, b: WrappedPlay): boolean | null {
  if (a.albumMbid && b.albumMbid) return a.albumMbid.toLowerCase() === b.albumMbid.toLowerCase();
  if (a.libraryAlbumId !== undefined && b.libraryAlbumId !== undefined) {
    return a.libraryAlbumId === b.libraryAlbumId;
  }
  if (a.albumKey && b.albumKey) return a.albumKey.toLowerCase() === b.albumKey.toLowerCase();
  return null;
}

function sameAlbum(a: WrappedPlay, b: WrappedPlay) {
  const byId = compareAlbumIdentifiers(a, b);
  if (byId !== null) return byId;
  const albumA = a.album?.trim().toLowerCase();
  const albumB = b.album?.trim().toLowerCase();
  if (!albumA || !albumB || albumA !== albumB) return false;
  const artistA = (a.albumArtist || a.artist).trim().toLowerCase();
  const artistB = (b.albumArtist || b.artist).trim().toLowerCase();
  return artistA === artistB;
}

function computeAlbumPlayRate(plays: WrappedPlay[]) {
  if (!plays.length) return 0;
  const sorted = [...plays].sort((a, b) => a.playedAt - b.playedAt);
  const inSession = new Set<number>();
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    if (!prev || !curr) continue;
    if (!sameAlbum(prev, curr)) continue;
    if (prev.title.trim().toLowerCase() === curr.title.trim().toLowerCase()) continue;
    if (curr.playedAt - prev.playedAt <= ALBUM_SESSION_GAP_MS) {
      inSession.add(i - 1);
      inSession.add(i);
    }
  }
  return Math.round((inSession.size / sorted.length) * 1000) / 1000;
}

function computeDecades(plays: WrappedPlay[], now: number) {
  const maxYear = new Date(now).getUTCFullYear();
  const counts = new Map<number, number>();
  let total = 0;
  for (const play of plays) {
    const year = play.releaseDate ? Number(play.releaseDate.slice(0, 4)) : NaN;
    if (!Number.isInteger(year) || year < 1950 || year > maxYear) continue;
    const decade = Math.floor(year / 10) * 10;
    counts.set(decade, (counts.get(decade) ?? 0) + 1);
    total += 1;
  }
  if (!total) return [];
  return [...counts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([decade, count]) => ({
      decade,
      share: Math.round((count / total) * 10000) / 10000,
    }));
}

function resolveRawPlayGenres(
  play: WrappedPlay,
  artistGenres: Map<number, string[]>,
  albumGenres: Map<number, string[]>,
  cachedGenresByMbid?: Map<string, string[]>,
) {
  if (play.libraryAlbumId) {
    const albumTags = albumGenres.get(play.libraryAlbumId);
    if (albumTags?.length) return albumTags;
  }
  if (play.libraryArtistId) {
    const artistTags = artistGenres.get(play.libraryArtistId);
    if (artistTags?.length) return artistTags;
  }
  const mbid = known(play.artistMbid)?.toLowerCase();
  if (mbid && cachedGenresByMbid) return cachedGenresByMbid.get(mbid) ?? [];
  return [];
}

function normalizeUniquePlayGenres(raw: string[]) {
  const unique = new Map<string, string>();
  for (const tag of raw) {
    const key = genreKey(tag);
    if (key && key !== "unknown" && !unique.has(key)) unique.set(key, tag.trim());
  }
  return unique;
}

type GenreTally = {
  name: string;
  weight: number;
  artists: Map<string, { name: string; mbid?: string | null; weight: number }>;
};

function recordGenreArtist(artists: GenreTally["artists"], play: WrappedPlay, weight: number) {
  const artistName = play.artist.trim();
  if (!artistName) return;
  const artistKey = artistName.toLowerCase();
  const prev = artists.get(artistKey);
  const mbid = known(play.artistMbid);
  artists.set(artistKey, {
    name: prev?.name ?? artistName,
    mbid: prev?.mbid ?? mbid,
    weight: (prev?.weight ?? 0) + weight,
  });
}

function computeGenres(
  plays: WrappedPlay[],
  artistGenres: Map<number, string[]>,
  albumGenres: Map<number, string[]>,
  cachedGenresByMbid?: Map<string, string[]>,
) {
  const weights = new Map<string, GenreTally>();
  let total = 0;
  for (const play of plays) {
    const unique = normalizeUniquePlayGenres(
      resolveRawPlayGenres(play, artistGenres, albumGenres, cachedGenresByMbid),
    );
    if (!unique.size) continue;
    const weight = 1 / unique.size;
    total += 1;
    for (const [key, name] of unique) {
      const entry: GenreTally = weights.get(key) ?? { name, weight: 0, artists: new Map() };
      entry.weight += weight;
      recordGenreArtist(entry.artists, play, weight);
      weights.set(key, entry);
    }
  }
  if (!total) return [];
  return [...weights.entries()]
    .map(([key, { name, weight, artists }]) => {
      const topArtists = [...artists.values()]
        .sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name))
        .slice(0, 3)
        .map((artist) => ({ name: artist.name, ...(artist.mbid && { mbid: artist.mbid }) }));
      return {
        key,
        name,
        share: Math.round((weight / total) * 10000) / 10000,
        ...(topArtists.length && { artists: topArtists }),
      };
    })
    .filter((entry) => entry.share > 0)
    .sort((a, b) => b.share - a.share || a.key.localeCompare(b.key))
    .slice(0, TOP_GENRES);
}

function weightedMedianListeners(entries: { listeners: number; plays: number }[]) {
  const totalWeight = entries.reduce((sum, entry) => sum + entry.plays, 0);
  let cumulative = 0;
  for (const entry of entries) {
    cumulative += entry.plays;
    if (cumulative * 2 >= totalWeight) return entry.listeners;
  }
  return entries[0]?.listeners ?? 0;
}

function computeObscurity(
  plays: WrappedPlay[],
  listenersByMbid: Map<string, { name: string; listeners: number }>,
) {
  const artistPlays = new Map<string, { name: string; listeners: number; plays: number }>();
  for (const play of plays) {
    const mbid = known(play.artistMbid)?.toLowerCase();
    if (!mbid) continue;
    const cached = listenersByMbid.get(mbid);
    if (!cached || cached.listeners < 10) continue;
    const prev = artistPlays.get(mbid);
    if (prev) prev.plays += 1;
    else {
      artistPlays.set(mbid, {
        name: play.artist || cached.name,
        listeners: cached.listeners,
        plays: 1,
      });
    }
  }
  const entries = [...artistPlays.values()].sort((a, b) => a.listeners - b.listeners);
  if (!entries.length) return null;
  const deepest = entries[0];
  const mainstream = entries[entries.length - 1];
  return {
    medianListeners: Math.round(weightedMedianListeners(entries)),
    sampledArtists: entries.length,
    deepest: deepest ? { name: deepest.name, listeners: Math.round(deepest.listeners) } : null,
    mainstream:
      mainstream && entries.length > 1
        ? { name: mainstream.name, listeners: Math.round(mainstream.listeners) }
        : null,
  };
}

function collectTop(userId: number, now: number, range: ProfileRange = "30d") {
  const period = {
    year: new Date(now).getUTCFullYear(),
    timeZone: serverTimeZone(),
    start: rangeStart(now, range),
    end: now,
  };
  const rawPlays = readLocalWrappedHistory(userId, period);
  const plays = mergeWrappedPlays(rawPlays);
  enrichTopPlayCredits(plays);
  const top = calculateWrapped(plays, period);
  const artistIds = plays.flatMap((play) =>
    play.libraryArtistId !== undefined ? [play.libraryArtistId] : [],
  );
  const albumIds = plays.flatMap((play) =>
    play.libraryAlbumId !== undefined ? [play.libraryAlbumId] : [],
  );
  const artistGenres = loadEntityGenres("artists", artistIds);
  const albumGenres = loadEntityGenres("albums", albumIds);
  const previouslyHeard = loadPreviouslyHeardArtists(
    userId,
    period.start,
    plays.map((play) => play.artist),
  );
  const discoveryRate =
    period.start > 0 && plays.length > 0
      ? Math.round(
          (plays.filter((play) => !previouslyHeard.has(play.artist.toLowerCase())).length /
            plays.length) *
            1000,
        ) / 1000
      : undefined;
  const { hours, heatmap } = computeHeatmap(plays, period.timeZone);
  return {
    hours,
    rawPlays: plays,
    top,
    artistGenres,
    albumGenres,
    heatmap: plays.length ? heatmap : undefined,
    albumPlayRate: plays.length ? computeAlbumPlayRate(plays) : undefined,
    discoveryRate,
    decades: computeDecades(plays, now),
  };
}

function buildSummary(
  data: ReturnType<typeof collectTop>,
  cached?: {
    genresByMbid: Map<string, string[]>;
    listenersByMbid: Map<string, { name: string; listeners: number }>;
  },
): TopPlays {
  const {
    top,
    rawPlays,
    artistGenres,
    albumGenres,
    heatmap,
    albumPlayRate,
    discoveryRate,
    decades,
  } = data;
  const genres = computeGenres(rawPlays, artistGenres, albumGenres, cached?.genresByMbid);
  const obscurity = cached ? computeObscurity(rawPlays, cached.listenersByMbid) : undefined;
  return {
    artists: top.topArtists.map(({ name, plays, mbid }) => ({ name, plays, mbid: known(mbid) })),
    albums: top.topAlbums.map(({ name, artist, plays, mbid }) => ({
      title: name,
      artist,
      plays,
      mbid: known(mbid),
    })),
    tracks: top.topSongs.slice(0, TOP_TRACKS).map(({ name, artist, plays, mbid, albumMbid }) => ({
      title: name,
      artist,
      plays,
      mbid: known(mbid),
      albumMbid: known(albumMbid),
    })),
    stats: {
      plays: top.totalPlays,
      minutes: top.minutes ?? 0,
      artists: top.uniqueArtists,
      hours: top.hours,
      uniqueTracks: top.uniqueSongs,
      streakDays: top.longestStreak?.days ?? 0,
      ...(albumPlayRate !== undefined && { albumPlayRate }),
      ...(discoveryRate !== undefined && { discoveryRate }),
      ...(heatmap && { heatmap }),
      ...(genres.length && { genres }),
      ...(decades.length && { decades }),
      ...(obscurity && { obscurity }),
    },
  };
}

async function loadCachedArtistSignals(plays: WrappedPlay[]) {
  const mbids = [
    ...new Set(
      plays.flatMap((play) => {
        const id = known(play.artistMbid)?.toLowerCase();
        return id ? [id] : [];
      }),
    ),
  ];
  if (!mbids.length) {
    return {
      genresByMbid: new Map<string, string[]>(),
      listenersByMbid: new Map<string, { name: string; listeners: number }>(),
    };
  }
  const cached = await getCachedArtistsByMbid(mbids);
  const genresByMbid = new Map<string, string[]>();
  const listenersByMbid = new Map<string, { name: string; listeners: number }>();
  for (const [mbid, artist] of cached) {
    if (artist.genres.length) genresByMbid.set(mbid, artist.genres);
    if (artist.listeners >= 10) {
      listenersByMbid.set(mbid, { name: artist.name, listeners: artist.listeners });
    }
  }
  return { genresByMbid, listenersByMbid };
}

export const topPlaysOf = (userId: number, now = Date.now(), range: ProfileRange = "30d") =>
  buildSummary(collectTop(userId, now, range));

export async function profileTopPlaysOf(
  userId: number,
  now = Date.now(),
  range: ProfileRange = "30d",
) {
  const data = collectTop(userId, now, range);
  const cached = await loadCachedArtistSignals(data.rawPlays);
  return topPlaysWithArt(buildSummary(data, cached), {
    songs: data.top.topSongs,
    ...profileListening(data.rawPlays, data.hours, data.top.topAlbums),
  });
}

export async function sharedTopPlaysOf(userId: number, now = Date.now()) {
  const data = collectTop(userId, now, "30d");
  const cached = await loadCachedArtistSignals(data.rawPlays);
  return {
    ...buildSummary(data, cached),
    blendTracks: data.top.topSongs
      .filter(({ name, artist }) => name.trim() && artist.trim())
      .map(({ name, artist }) => ({ title: name, artist })),
  };
}
