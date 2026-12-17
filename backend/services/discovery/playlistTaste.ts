import { playedSongKey } from "../playedSongKey.ts";
import { db } from "../../config/db-sqlite.ts";
import { dbOps } from "../../db/helpers/index.ts";
import type { DiscoveryBasedOn } from "../../db/helpers/discovery.ts";
import { artistMatchKeys, matchesArtistKeys } from "../../../lib/artistMatch.ts";
import { listeningPeriods } from "../../../lib/browsePlaylists.ts";
import { genreKey } from "../../../lib/genreKey.ts";
import { hasPersonalSeeds } from "./recommendationPipeline.ts";
import { getUserDiscoveryNamespace } from "./userRefreshRequests.ts";
import { getBlockedArtistKeys } from "./feedback.ts";
import { getBlockedTagKeys } from "./blockedTags.ts";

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
    trackId: number | null;
    albumId: number | null;
  }
>(`
  WITH plays AS (
    SELECT artist, artist_mbid, title, album_key, track_id, played_at FROM taste_plays
    WHERE user_id = ? AND played_at BETWEEN ? AND ?
    ORDER BY played_at DESC LIMIT 500
  )
  SELECT plays.artist, coalesce(plays.artist_mbid, track.artist_mbid, artist.mbid) AS mbid,
    plays.title, plays.played_at, track.id AS trackId, album.id AS albumId, album.release_date AS date,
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
  const recentTracks = new Set<number>();
  const thisPeriod = new Set<number>();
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
    soundSeeds() {
      return [...(thisPeriod.size >= 3 ? thisPeriod : recentTracks)].slice(0, 24);
    },
    record(play: ReturnType<typeof recent.all>[number], key: string, artist: string, song: string) {
      if (!clock) return;
      if (play.trackId) recentTracks.add(play.trackId);
      const { day, period, weekday } = clock.local(play.played_at);
      if (period !== clock.period) return;
      if (play.trackId) thisPeriod.add(play.trackId);
      const name = play.genre;
      if (!name) return;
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
  const inspiration = new Map<
    string,
    { artist: string; trackId: number; albumId: number; decade: number | null }
  >();
  const currentYear = new Date(now).getUTCFullYear();
  function remember(key: string, play: ReturnType<typeof recent.all>[number]) {
    const year = Number(play.date?.slice(0, 4));
    const decade = year >= 1900 && year <= currentYear ? Math.floor(year / 10) * 10 : null;
    if (play.trackId && play.albumId && !inspiration.has(key))
      inspiration.set(key, {
        artist: play.artist,
        trackId: play.trackId,
        albumId: play.albumId,
        decade,
      });
    return decade;
  }
  const habits = timeInterests(clock);
  const eras = new Map<string, Interest>();
  for (const play of recent.all(userId, now - 90 * 86_400_000, now)) {
    if (matchesArtistKeys({ name: play.artist, mbid: play.mbid }, blocked)) continue;
    const artist = play.artist.trim().toLowerCase();
    const song = `${artist}\0${play.title.trim().toLowerCase()}`;
    const key = genreKey(play.genre);
    if (tags.has(key)) continue;
    habits.record(play, key, artist, song);
    artists.set(artist, (artists.get(artist) ?? new Set()).add(song));
    if (play.mbid) seeds.set(play.mbid, artist);
    if (!play.genre) continue;
    genres.set(key, (genres.get(key) ?? new Set()).add(song));
    const decade = remember(key, play);
    if (!decade) continue;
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
    inspiration,
    soundSeeds: habits.soundSeeds(),
    habits: habits.ranked(),
    eras: [...eras.values()]
      .filter((era) => era.artists.size >= 3 && era.songs.size >= 5)
      .sort((a, b) => b.artists.size - a.artists.size || b.songs.size - a.songs.size),
  };
}

function artistWeights(
  listening: ReturnType<typeof recentListening>,
  profile: DiscoveryBasedOn[],
  blocked: Set<string>,
) {
  const names = new Set(listening.artists.keys());
  const known = new Set<string>();
  const weights = new Map<string, number>();
  function add(name: string, id?: string) {
    if (id) known.add(name);
    const weight = listening.artists.get(name)?.size ?? 1;
    for (const key of artistMatchKeys({ name, id }))
      weights.set(key, Math.max(weight, weights.get(key) ?? 0));
  }
  for (const seed of profile) {
    const name = (seed.name || seed.artistName)?.trim().toLowerCase();
    if (!name || matchesArtistKeys(seed, blocked)) continue;
    if (seed.id) add(name, seed.id);
    else names.add(name);
  }
  for (const [id, name] of listening.seeds) add(name, id);
  for (const name of names) if (!known.has(name)) add(name);
  return weights;
}

export function playlistTaste(userId: number, now = Date.now()) {
  const blocked = getBlockedArtistKeys(userId);
  const tags = getBlockedTagKeys(userId);
  const listening = recentListening(userId, now, blocked, tags);
  const profile = dbOps.getDiscoveryCache(getUserDiscoveryNamespace(userId));
  const genres = new Map([...listening.genres].map(([key, songs]) => [key, songs.size]));
  const personal = hasPersonalSeeds(profile.basedOn);
  if (personal) {
    const names = [...profile.topGenres, ...profile.topTags].filter(
      (name) => typeof name === "string",
    );
    for (const [rank, name] of names.entries()) {
      const key = genreKey(name);
      if (!tags.has(key) && !genres.has(key)) genres.set(key, 1 / (rank + 1));
    }
  }
  const seeds = [...listening.seeds]
    .filter(([, name]) => (listening.artists.get(name)?.size ?? 0) >= 3)
    .sort(
      ([, a], [, b]) =>
        (listening.artists.get(b)?.size ?? 0) - (listening.artists.get(a)?.size ?? 0),
    )
    .map(([mbid]) => mbid);
  return {
    inspiration: listening.inspiration,
    artistWeights: artistWeights(listening, personal ? profile.basedOn : [], blocked),
    genres,
    seeds,
    eras: listening.eras,
    blocked,
    tags,
  };
}
