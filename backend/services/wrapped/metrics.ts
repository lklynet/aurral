import type { WrappedBeats } from "./beats.ts";
import { isVariousArtistsCredit } from "../../../lib/artistCredit.ts";
import { genreKey } from "../../../lib/genreKey.ts";
export const WRAPPED_SOURCES = [
  "aurral",
  "listenbrainz",
  "koito",
  "navidrome",
  "plex",
  "jellyfin",
] as const;

type WrappedSource = (typeof WRAPPED_SOURCES)[number];

export type WrappedPlay = {
  source: WrappedSource;
  account: string;
  id: string;
  playedAt: number;
  title: string;
  artist: string;
  albumArtist?: string | null;
  album?: string | null;
  albumKey?: string | null;
  eventTrackId?: string;
  trackMbid?: string | null;
  artistMbid?: string | null;
  albumMbid?: string | null;
  releaseMbid?: string | null;
  durationMs?: number | null;
  listenedMs?: number | null;
  genres?: string[];
  releaseDate?: string | null;
  artwork?: string | null;
  libraryTrackId?: number;
  libraryAlbumId?: number;
  libraryArtistId?: number;
};

export type WrappedPeriod = ReturnType<typeof wrappedPeriod>;

const DEFAULT_TRACK_MS = 4 * 60_000;
const MIRROR_SLACK_MS = 60_000;
const MAX_MIRROR_GAP_MS = 30 * 60_000;
const DAY_MS = 86_400_000;

export const wrappedKey = (value: string) => {
  const folded = value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  return folded.replace(/[^\p{L}\p{N}]+/gu, "") || folded.trim();
};

const positive = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

const songKey = (play: WrappedPlay) => `${wrappedKey(play.artist)}\u0000${wrappedKey(play.title)}`;

export function wrappedPeriod(year: number, timeZone: string, cutoff = Date.now()) {
  if (!Number.isInteger(year) || year < 1970 || year > 9998) throw new Error("Invalid year");
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const midnight = (value: number) => {
    const target = Date.UTC(value, 0, 1);
    let timestamp = target;
    for (let attempt = 0; attempt < 4; attempt++) {
      const parts = new Map(
        format.formatToParts(timestamp).map(({ type, value }) => [type, Number(value)]),
      );
      const part = (type: Intl.DateTimeFormatPartTypes) => parts.get(type) ?? 0;
      const represented = Date.UTC(
        part("year"),
        part("month") - 1,
        part("day"),
        part("hour"),
        part("minute"),
        part("second"),
      );
      const next = timestamp + target - represented;
      if (next === timestamp) break;
      timestamp = next;
    }
    return timestamp;
  };
  return { year, timeZone, start: midnight(year), end: Math.min(midnight(year + 1), cutoff) };
}

type OriginTaggedPlay = WrappedPlay & { origins: Set<string> };

function findMirroredPlay(group: OriginTaggedPlay[], play: WrappedPlay, origin: string) {
  for (let index = group.length - 1; index >= 0; index--) {
    const other = group[index];
    if (!other) break;
    const gap = play.playedAt - other.playedAt;
    if (gap > MAX_MIRROR_GAP_MS) break;
    const length = [play.durationMs, other.durationMs].find(positive) ?? DEFAULT_TRACK_MS;
    if (!other.origins.has(origin) && gap <= length + MIRROR_SLACK_MS) return other;
  }
  return undefined;
}

function fillMissingMirrorFields(mirror: OriginTaggedPlay, play: WrappedPlay) {
  mirror.albumArtist ||= play.albumArtist;
  mirror.album ||= play.album;
  mirror.trackMbid ||= play.trackMbid;
  mirror.artistMbid ||= play.artistMbid;
  mirror.albumMbid ||= play.albumMbid;
  mirror.releaseMbid ||= play.releaseMbid;
  mirror.artwork ||= play.artwork;
}

function mergeMirrorMetadata(mirror: OriginTaggedPlay, play: WrappedPlay, origin: string) {
  mirror.origins.add(origin);
  fillMissingMirrorFields(mirror, play);
  if (mirror.libraryTrackId == null) {
    mirror.libraryTrackId = play.libraryTrackId;
    mirror.libraryAlbumId = play.libraryAlbumId;
  }
  if (!positive(mirror.durationMs)) mirror.durationMs = play.durationMs;
  if (!positive(mirror.listenedMs)) mirror.listenedMs = play.listenedMs;
  if (play.genres?.length) {
    mirror.genres = [...new Set([...(mirror.genres ?? []), ...play.genres])];
  }
}

export function mergeWrappedPlays(input: WrappedPlay[]) {
  const seen = new Set<string>();
  const groups = new Map<string, OriginTaggedPlay[]>();
  const merged: OriginTaggedPlay[] = [];
  const sorted = input
    .filter((play) => play.artist.trim() && play.title.trim() && Number.isFinite(play.playedAt))
    .sort((a, b) => a.playedAt - b.playedAt || a.source.localeCompare(b.source));
  for (const play of sorted) {
    const origin = `${play.source}:${play.account}`;
    if (seen.has(`${origin}:${play.id}`)) continue;
    seen.add(`${origin}:${play.id}`);
    const key = songKey(play);
    const group = groups.get(key) ?? [];
    const mirror = findMirroredPlay(group, play, origin);
    if (!mirror) {
      const entry: OriginTaggedPlay = { ...play, origins: new Set([origin]) };
      merged.push(entry);
      group.push(entry);
      groups.set(key, group);
      continue;
    }
    mergeMirrorMetadata(mirror, play, origin);
  }
  return merged.map(({ origins: _origins, ...play }) => play);
}

type Tally = {
  key: string;
  name: string;
  artist: string;
  album: string | null;
  plays: number;
  durationMs?: number | null;
  timedMs: number;
  untimedPlays: number;
  firstPlayedAt: number;
  artwork: string | null;
  color: string | null;
  preview: string | null;
  beats: WrappedBeats | null;
  mbid: string | null;
  albumMbid: string | null;
  libraryTrackId: number | null;
  libraryAlbumId: number | null;
};

function createEmptyTally(key: string, name: string, play: WrappedPlay): Tally {
  return {
    key,
    name,
    artist: play.artist,
    album: play.album ?? null,
    plays: 0,
    timedMs: 0,
    untimedPlays: 0,
    firstPlayedAt: play.playedAt,
    artwork: null,
    color: null,
    preview: null,
    beats: null,
    mbid: null,
    albumMbid: null,
    libraryTrackId: null,
    libraryAlbumId: null,
  };
}

function mergeTallyIdentity(row: Tally, play: WrappedPlay, mbid: string | null | undefined) {
  row.artwork ||= play.artwork ?? null;
  row.album ||= play.album ?? null;
  row.mbid ||= mbid ?? null;
  row.albumMbid ||= play.albumMbid ?? null;
  if (row.libraryTrackId == null && play.libraryTrackId != null) {
    row.libraryTrackId = play.libraryTrackId;
    row.libraryAlbumId = play.libraryAlbumId ?? null;
  }
}

function tallyWrappedEntity(
  target: Map<string, Tally>,
  key: string,
  name: string,
  play: WrappedPlay,
  duration: number,
  mbid: string | null | undefined,
) {
  const row = target.get(key) ?? createEmptyTally(key, name, play);
  row.plays++;
  if (duration) row.timedMs += duration;
  else row.untimedPlays++;
  mergeTallyIdentity(row, play, mbid);
  target.set(key, row);
  return row;
}

function albumKeyRank(key: string) {
  if (key.startsWith("mbid:")) return 0;
  if (key.startsWith("library:")) return 1;
  return 2;
}

function playAlbumKeys(play: WrappedPlay) {
  const keys: string[] = [];
  if (play.albumMbid) keys.push(`mbid:${play.albumMbid.toLowerCase()}`);
  if (play.libraryAlbumId != null) keys.push(`library:${play.libraryAlbumId}`);
  if (play.albumKey) keys.push(`key:${play.albumKey}`);
  return keys;
}

export function buildWrappedAlbumIndex(plays: WrappedPlay[]) {
  const albumParent = new Map<string, string>();
  const findAlbumRoot = (key: string): string => {
    let root = key;
    for (;;) {
      const parent = albumParent.get(root);
      if (!parent || parent === root) break;
      root = parent;
    }
    let current = key;
    while (current !== root) {
      const next = albumParent.get(current);
      albumParent.set(current, root);
      if (!next) break;
      current = next;
    }
    return root;
  };
  const unionAlbumKeys = (left: string, right: string) => {
    const rootLeft = findAlbumRoot(left);
    const rootRight = findAlbumRoot(right);
    if (rootLeft === rootRight) return;
    if (albumKeyRank(rootLeft) <= albumKeyRank(rootRight)) albumParent.set(rootRight, rootLeft);
    else albumParent.set(rootLeft, rootRight);
  };
  for (const play of plays) {
    const [first, ...rest] = playAlbumKeys(play);
    if (!first) continue;
    for (const other of rest) unionAlbumKeys(first, other);
  }
  const albumIdsByName = new Map<string, Set<string>>();
  for (const play of plays) {
    if (!play.album) continue;
    const [first] = playAlbumKeys(play);
    if (!first) continue;
    const canonical = findAlbumRoot(first);
    const nameKey = albumNameKey(play);
    albumIdsByName.set(nameKey, (albumIdsByName.get(nameKey) ?? new Set()).add(canonical));
  }
  return { findAlbumRoot, albumIdsByName };
}

function albumNameKey(play: WrappedPlay) {
  return `${wrappedKey(play.albumArtist || play.artist)}\u0000${wrappedKey(play.album || "")}`;
}

export function resolveCanonicalAlbumKey(
  play: WrappedPlay,
  albumIndex: ReturnType<typeof buildWrappedAlbumIndex>,
) {
  const nameKey = albumNameKey(play);
  const knownIds = albumIndex.albumIdsByName.get(nameKey);
  const [first] = playAlbumKeys(play);
  const canonical = first ? albumIndex.findAlbumRoot(first) : null;
  if (canonical && !canonical.startsWith("key:")) return canonical;
  const strongIds = knownIds ? [...knownIds].filter((id) => !id.startsWith("key:")) : [];
  if (strongIds.length === 1 && strongIds[0]) return strongIds[0];
  if (canonical) return canonical;
  const knownList = knownIds ? [...knownIds] : [];
  if (knownList.length === 1 && knownList[0]) return knownList[0];
  return nameKey;
}

function readPlayDurationMs(play: WrappedPlay) {
  if (positive(play.listenedMs)) return play.listenedMs;
  if (positive(play.durationMs)) return play.durationMs;
  return 0;
}

function recordWrappedPlayGenres(
  play: WrappedPlay,
  genres: Map<string, { name: string; plays: number }>,
) {
  const tags = new Map(
    (play.genres ?? []).map((genre) => [genreKey(genre), genre.trim().toLowerCase()] as const),
  );
  tags.delete("");
  tags.delete("unknown");
  for (const [key, name] of tags) {
    const genre = genres.get(key) ?? { name, plays: 0 };
    genres.set(key, { name: genre.name, plays: genre.plays + 1 });
  }
  return tags.size > 0;
}

function recordWrappedPlayTimeBuckets(params: {
  play: WrappedPlay;
  artistKey: string;
  isCompilationArtist: boolean;
  dateOf: Intl.DateTimeFormat;
  hourOf: Intl.DateTimeFormat;
  days: Map<string, { plays: number; songs: Map<string, number> }>;
  months: Map<string, { plays: number; artists: Map<string, number> }>;
  hours: number[];
}) {
  const { play, artistKey, isCompilationArtist, dateOf, hourOf, days, months, hours } = params;
  const date = dateOf.format(play.playedAt);
  const day = days.get(date) ?? { plays: 0, songs: new Map<string, number>() };
  day.plays++;
  day.songs.set(songKey(play), (day.songs.get(songKey(play)) ?? 0) + 1);
  days.set(date, day);
  const monthKey = date.slice(0, 7);
  const month = months.get(monthKey) ?? { plays: 0, artists: new Map<string, number>() };
  month.plays++;
  if (!isCompilationArtist) {
    month.artists.set(artistKey, (month.artists.get(artistKey) ?? 0) + 1);
  }
  months.set(monthKey, month);
  const hour = Number(hourOf.format(play.playedAt)) % 24;
  hours[hour] = (hours[hour] ?? 0) + 1;
}

function recordWrappedPlayAlbum(params: {
  play: WrappedPlay;
  duration: number;
  albumIndex: ReturnType<typeof buildWrappedAlbumIndex>;
  albums: Map<string, Tally>;
  albumSongs: Map<string, Set<string>>;
}) {
  const { play, duration, albumIndex, albums, albumSongs } = params;
  if (!play.album) return;
  const albumArtist = play.albumArtist || play.artist;
  const albumKey = resolveCanonicalAlbumKey(play, albumIndex);
  const existingAlbum = albums.get(albumKey);
  tallyWrappedEntity(
    albums,
    albumKey,
    play.album,
    { ...play, artist: albumArtist },
    duration,
    play.albumMbid,
  );
  if (existingAlbum && play.albumArtist && existingAlbum.artist !== play.albumArtist) {
    existingAlbum.artist = play.albumArtist;
  }
  albumSongs.set(albumKey, (albumSongs.get(albumKey) ?? new Set()).add(songKey(play)));
}

function computeLongestStreak(dayKeys: Iterable<string>) {
  const dates = [...dayKeys].sort();
  let streak = { days: 0, start: "", end: "" };
  let runDays = 0;
  let runStart = "";
  let previousDate: string | undefined;
  for (const date of dates) {
    if (previousDate !== undefined && Date.parse(date) - Date.parse(previousDate) === DAY_MS) {
      runDays += 1;
    } else {
      runDays = 1;
      runStart = date;
    }
    if (runDays > streak.days) streak = { days: runDays, start: runStart, end: date };
    previousDate = date;
  }
  return streak;
}

function aggregateWrappedPlays(
  plays: WrappedPlay[],
  dateOf: Intl.DateTimeFormat,
  hourOf: Intl.DateTimeFormat,
) {
  const artists = new Map<string, Tally>();
  const songs = new Map<string, Tally>();
  const albums = new Map<string, Tally>();
  const albumSongs = new Map<string, Set<string>>();
  const genres = new Map<string, { name: string; plays: number }>();
  const days = new Map<string, { plays: number; songs: Map<string, number> }>();
  const months = new Map<string, { plays: number; artists: Map<string, number> }>();
  const hours = Array.from({ length: 24 }, () => 0);
  let timedMs = 0;
  let timedPlays = 0;
  let measuredPlays = 0;
  let genrePlays = 0;

  const albumIndex = buildWrappedAlbumIndex(plays);
  for (const play of plays) {
    const duration = readPlayDurationMs(play);
    if (positive(play.listenedMs)) measuredPlays++;
    if (duration) {
      timedPlays++;
      timedMs += duration;
    }
    const artistKey = wrappedKey(play.artist);
    const isCompilationArtist = isVariousArtistsCredit(play.artist, play.artistMbid);
    if (!isCompilationArtist) {
      tallyWrappedEntity(artists, artistKey, play.artist, play, duration, play.artistMbid);
    }
    const song = tallyWrappedEntity(
      songs,
      songKey(play),
      play.title,
      play,
      duration,
      play.trackMbid,
    );
    if (song.album === play.album) song.durationMs ??= play.durationMs;
    recordWrappedPlayAlbum({ play, duration, albumIndex, albums, albumSongs });
    recordWrappedPlayTimeBuckets({
      play,
      artistKey,
      isCompilationArtist,
      dateOf,
      hourOf,
      days,
      months,
      hours,
    });
    if (recordWrappedPlayGenres(play, genres)) genrePlays++;
  }
  return {
    artists,
    songs,
    albums,
    albumSongs,
    genres,
    days,
    months,
    hours,
    timedMs,
    timedPlays,
    measuredPlays,
    genrePlays,
  };
}

export function calculateWrapped(
  input: WrappedPlay[],
  period: WrappedPeriod,
  enrich: (plays: WrappedPlay[]) => void = () => {},
) {
  const eligible = input.filter(
    (play) => play.playedAt >= period.start && play.playedAt < period.end,
  );
  const plays = mergeWrappedPlays(eligible);
  enrich(plays);
  const dateOf = new Intl.DateTimeFormat("en-CA", {
    timeZone: period.timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const hourOf = new Intl.DateTimeFormat("en-US", {
    timeZone: period.timeZone,
    hour: "numeric",
    hourCycle: "h23",
  });
  const {
    artists,
    songs,
    albums,
    albumSongs,
    genres,
    days,
    months,
    hours,
    timedMs,
    timedPlays,
    measuredPlays,
    genrePlays,
  } = aggregateWrappedPlays(plays, dateOf, hourOf);

  const averageMs = timedPlays ? timedMs / timedPlays : 0;
  const minutesOf = (row: Pick<Tally, "timedMs" | "untimedPlays">) =>
    Math.round((row.timedMs + row.untimedPlays * averageMs) / 60_000);
  const rank = <T extends { plays: number; name: string }>(rows: Iterable<T>) =>
    [...rows].sort((a, b) => b.plays - a.plays || a.name.localeCompare(b.name));
  const ranked = (rows: Map<string, Tally>, limit: number) =>
    rank(rows.values())
      .slice(0, limit)
      .map((tally) => {
        const { timedMs: _timedMs, untimedPlays: _untimedPlays, ...row } = tally;
        return { ...row, minutes: minutesOf(tally) };
      });
  const leader = (counts: Map<string, number>, names: Map<string, Tally>) => {
    const [key, plays] =
      [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0] ?? [];
    const row = key ? names.get(key) : undefined;
    return row && plays ? { name: row.name, artist: row.artist, plays } : null;
  };

  const streak = computeLongestStreak(days.keys());
  const lastDate = dateOf.format(Math.max(period.start, period.end - 1));
  const lastMonth = lastDate.slice(0, 7);
  const firstDay = Date.UTC(period.year, 0, 1);
  const busiest = [...days].sort((a, b) => b[1].plays - a[1].plays || a[0].localeCompare(b[0]))[0];

  return {
    ...period,
    totalPlays: plays.length,
    importedPlays: eligible.length,
    duplicatesRemoved: eligible.length - plays.length,
    minutes: timedPlays ? minutesOf({ timedMs, untimedPlays: plays.length - timedPlays }) : null,
    minutesMeasured: plays.length > 0 && measuredPlays === plays.length,
    uniqueArtists: artists.size,
    uniqueSongs: songs.size,
    uniqueAlbums: albums.size,
    uniqueGenres: genres.size,
    genrePlays,
    activeDays: days.size,
    longestStreak: streak.days ? streak : null,
    firstPlayedAt: plays[0]?.playedAt ?? null,
    topArtists: ranked(artists, 5),
    topSongs: ranked(songs, 100),
    topAlbums: ranked(albums, 5).map((album) => ({
      ...album,
      songs: albumSongs.get(album.key)?.size ?? 0,
    })),
    topGenres: rank(genres.values()).slice(0, 5),
    busiestDay: busiest
      ? { date: busiest[0], plays: busiest[1].plays, topSong: leader(busiest[1].songs, songs) }
      : null,
    months: Array.from(
      { length: 12 },
      (_, index) => `${period.year}-${String(index + 1).padStart(2, "0")}`,
    )
      .filter((month) => month <= lastMonth)
      .map((month) => ({
        month,
        plays: months.get(month)?.plays ?? 0,
        topArtist: leader(months.get(month)?.artists ?? new Map<string, number>(), artists),
      })),
    hours,
    calendar: Array.from(
      { length: (Date.parse(lastDate) - firstDay) / DAY_MS + 1 },
      (_, index) =>
        days.get(new Date(firstDay + index * DAY_MS).toISOString().slice(0, 10))?.plays ?? 0,
    ),
  };
}
