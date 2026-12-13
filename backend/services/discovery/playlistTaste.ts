import { db } from "../../config/db-sqlite.ts";
import { dbOps } from "../../db/helpers/index.ts";
import { matchesArtistKeys } from "../../../lib/artistMatch.ts";
import { listeningPeriods } from "../../../lib/browsePlaylists.ts";
import { genreKey } from "../../../lib/genreKey.ts";
import { hasPersonalSeeds } from "./recommendationPipeline.ts";
import { getUserDiscoveryNamespace } from "./userRefreshRequests.ts";
import { getBlockedArtistKeys } from "./feedback.ts";
import { getBlockedTagKeys } from "./blockedTags.ts";

export function playedSongKey(value: unknown) {
  if (typeof value !== "string") return null;
  const encoded = /^(?:song:|album-song:\d+:)(.+)$/.exec(value)?.[1];
  if (!encoded) return null;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}

db.function("aurral_song_key", { deterministic: true }, playedSongKey);

export const trackGenres = `
  LEFT JOIN library_entity_genres AS songGenre
    ON songGenre.entity_kind = 'tracks' AND songGenre.entity_id = track.id
  LEFT JOIN library_entity_genres AS albumGenre
    ON songGenre.name IS NULL AND albumGenre.entity_kind = 'albums' AND albumGenre.entity_id = album.id
  LEFT JOIN library_entity_genres AS artistGenre
    ON songGenre.name IS NULL AND albumGenre.name IS NULL
    AND artistGenre.entity_kind = 'artists' AND artistGenre.entity_id = album.artist_id`;

const recent = db.prepare<
  [number, number, number],
  {
    artist: string;
    mbid: string | null;
    title: string;
    genre: string | null;
    date: string | null;
    played_at: number;
  }
>(`
  WITH plays AS (
    SELECT artist, artist_mbid, title, album_key, track_id, played_at FROM play_events
    WHERE user_id = ? AND played_at BETWEEN ? AND ?
    ORDER BY played_at DESC LIMIT 500
  )
  SELECT plays.artist, coalesce(plays.artist_mbid, track.artist_mbid, artist.mbid) AS mbid,
    plays.title, plays.played_at, album.release_date AS date,
    coalesce(songGenre.name, albumGenre.name, artistGenre.name) AS genre
  FROM plays
  LEFT JOIN library_tracks AS track ON track.id = coalesce(
    (SELECT id FROM library_tracks WHERE identity_key = aurral_song_key(plays.track_id)),
    plays.track_id
  )
  LEFT JOIN library_albums AS album ON album.id = coalesce(
    (SELECT id FROM library_albums WHERE identity_key = plays.album_key),
    (SELECT min(album_id) FROM library_album_tracks WHERE track_id = track.id)
  )
  LEFT JOIN library_artists AS artist ON artist.id = album.artist_id
  ${trackGenres}
`);

type Interest = {
  name: string;
  key: string;
  decade: number;
  artists: Set<string>;
  songs: Set<string>;
};

export function listeningClock(now: number, timeZone: string) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "long",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    hourCycle: "h23",
  });
  const local = (time: number) => {
    const parts = formatter.formatToParts(time);
    const field = (kind: Intl.DateTimeFormatPartTypes) =>
      parts.find((part) => part.type === kind)?.value;
    const hour = Number(field("hour"));
    const period = listeningPeriods.findLast((start) => hour >= start.hour)?.key ?? "night";
    return {
      day: `${field("year")}-${field("month")}-${field("day")}`,
      weekday: field("weekday"),
      period,
    };
  };
  return { ...local(now), timeZone, local };
}

type Habit = Omit<Interest, "decade"> & { days: Set<string>; period: string };

function timeInterests(clock?: ReturnType<typeof listeningClock>) {
  const habits = new Map<string, Habit>();
  function add(
    period: string,
    day: string,
    name: string,
    key: string,
    artist: string,
    song: string,
  ) {
    const id = period + "-" + key;
    const habit = habits.get(id) ?? {
      name,
      key,
      period,
      days: new Set<string>(),
      artists: new Set<string>(),
      songs: new Set<string>(),
    };
    habit.days.add(day);
    habit.artists.add(artist);
    habit.songs.add(song);
    habits.set(id, habit);
  }
  return {
    record(time: number, name: string, key: string, artist: string, song: string) {
      if (!clock) return;
      const { day, period, weekday } = clock.local(time);
      if (period !== clock.period) return;
      add(period, day, name, key, artist, song);
      if (weekday && weekday === clock.weekday)
        add(weekday + "-" + period, day, name, key, artist, song);
    },
    ranked() {
      return [...habits.values()]
        .filter((entry) => entry.days.size >= 3 && entry.artists.size >= 3 && entry.songs.size >= 5)
        .sort(
          (a, b) =>
            Number(b.period.includes("-")) - Number(a.period.includes("-")) ||
            b.days.size - a.days.size ||
            b.songs.size - a.songs.size,
        );
    },
  };
}

export function recentListening(
  userId: number,
  now: number,
  blocked: Set<string>,
  tags: Set<string>,
  clock?: ReturnType<typeof listeningClock>,
) {
  const artists = new Map<string, Set<string>>();
  const genres = new Map<string, Set<string>>();
  const seeds = new Map<string, string>();
  const habits = timeInterests(clock);
  const eras = new Map<string, Interest>();
  const currentYear = new Date(now).getUTCFullYear();
  for (const play of recent.all(userId, now - 90 * 86_400_000, now)) {
    if (matchesArtistKeys({ name: play.artist, mbid: play.mbid }, blocked)) continue;
    const artist = play.artist.trim().toLowerCase();
    const song = `${artist}\0${play.title.trim().toLowerCase()}`;
    const key = genreKey(play.genre);
    if (tags.has(key)) continue;
    artists.set(artist, (artists.get(artist) ?? new Set()).add(song));
    if (play.mbid) seeds.set(play.mbid, artist);
    if (!play.genre) continue;
    genres.set(key, (genres.get(key) ?? new Set()).add(song));
    habits.record(play.played_at, play.genre, key, artist, song);
    const year = Number(play.date?.slice(0, 4));
    if (!(year >= 1900 && year <= currentYear)) continue;
    const decade = Math.floor(year / 10) * 10;
    const id = `${decade}-${key}`;
    const era = eras.get(id) ?? {
      name: play.genre,
      key,
      decade,
      artists: new Set<string>(),
      songs: new Set<string>(),
    };
    era.artists.add(artist);
    era.songs.add(song);
    eras.set(id, era);
  }
  return {
    artists,
    genres,
    seeds,
    habits: habits.ranked(),
    eras: [...eras.values()]
      .filter((era) => era.artists.size >= 3 && era.songs.size >= 5)
      .sort((a, b) => b.artists.size - a.artists.size || b.songs.size - a.songs.size),
  };
}

export function playlistTaste(userId: number, now = Date.now()) {
  const blocked = getBlockedArtistKeys(userId);
  const tags = getBlockedTagKeys(userId);
  const listening = recentListening(userId, now, blocked, tags);
  const profile = dbOps.getDiscoveryCache(getUserDiscoveryNamespace(userId));
  const genres = new Map([...listening.genres].map(([key, songs]) => [key, songs.size]));
  const artists = new Map([...listening.artists].map(([key, songs]) => [key, songs.size]));
  if (hasPersonalSeeds(profile.basedOn)) {
    const names = [...profile.topGenres, ...profile.topTags].filter(
      (name) => typeof name === "string",
    );
    for (const [rank, name] of names.entries()) {
      const key = genreKey(name);
      if (!tags.has(key) && !genres.has(key)) genres.set(key, 1 / (rank + 1));
    }
    for (const seed of profile.basedOn) {
      const key = (seed.name || seed.artistName)?.trim().toLowerCase();
      if (key && !artists.has(key) && !matchesArtistKeys(seed, blocked)) artists.set(key, 1);
    }
  }
  const seeds = [...listening.seeds]
    .filter(([, name]) => (artists.get(name) ?? 0) >= 3)
    .sort(([, a], [, b]) => (artists.get(b) ?? 0) - (artists.get(a) ?? 0))
    .map(([mbid]) => mbid);
  return { artists, genres, seeds, eras: listening.eras, blocked, tags };
}
