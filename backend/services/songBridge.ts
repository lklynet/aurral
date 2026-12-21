import { audioAnalysisEnabled } from "../config/constants.ts";
import { db } from "../config/db-sqlite.ts";
import type { LibraryMediaFilesRow } from "../db/rows.ts";
import { profileBytes } from "./audioProfiles/profile.ts";
import { readProfiles } from "./audioProfiles/readProfiles.ts";
import { getBlockedArtistKeys } from "./discovery/feedback.ts";
import { getBlockedTagKeys } from "./discovery/blockedTags.ts";
import { mediaSourceLiteral } from "./libraryQuery/core.ts";
import { queueTrackLookup } from "./queueTracks.ts";
import { seedTracks } from "./smartPlaylists/query.ts";
import { addLibrarySample, soundMatches } from "./soundGroups/neighbors.ts";
import { distance, normalize, type Profile, tempoCost } from "./soundGroups/profile.ts";

const available = db.prepare<[number], Pick<LibraryMediaFilesRow, "track_id">>(`
  SELECT DISTINCT f.track_id FROM audio_profiles p INDEXED BY audio_sample
  CROSS JOIN library_media_files f ON f.id=p.file_id
  WHERE p.bpm>0 AND length(p.features)=${profileBytes} AND f.available=1 AND ${mediaSourceLiteral("local", "f")}
  LIMIT ?`);

const recentPlayed = db.prepare<[number, number], Pick<LibraryMediaFilesRow, "track_id">>(`
  WITH latest AS (
    SELECT track_id, played_at
    FROM play_events
    WHERE user_id=?
    ORDER BY played_at DESC
    LIMIT 64
  ),
  recent AS (
    SELECT CAST(track_id AS INTEGER) AS track_id, max(played_at) AS played_at
    FROM latest
    WHERE track_id GLOB '[0-9]*'
    GROUP BY track_id
  )
  SELECT f.track_id
  FROM recent r
  CROSS JOIN library_media_files f ON f.track_id=r.track_id
  CROSS JOIN audio_profiles p ON p.file_id=f.id
  WHERE p.bpm>0 AND length(p.features)=${profileBytes} AND f.available=1 AND ${mediaSourceLiteral("local", "f")}
  GROUP BY f.track_id
  ORDER BY max(r.played_at) DESC
  LIMIT ?`);

export const canBridge = () => audioAnalysisEnabled && available.all(5).length === 5;

function eligible(userId: number, ids: number[]) {
  return soundMatches(ids, getBlockedArtistKeys(userId), getBlockedTagKeys(userId));
}

function defaultBridgeIds(userId: number) {
  const seen = new Set<number>();
  const ids: number[] = [];
  for (const row of recentPlayed.all(userId, 12)) {
    if (seen.has(row.track_id)) continue;
    seen.add(row.track_id);
    ids.push(row.track_id);
  }
  if (ids.length < 12) {
    for (const row of available.all(12)) {
      if (seen.has(row.track_id)) continue;
      seen.add(row.track_id);
      ids.push(row.track_id);
      if (ids.length >= 12) break;
    }
  }
  return ids;
}

export function bridgeSongs(userId: number, q: string) {
  if (!audioAnalysisEnabled) return [];
  const ids = q ? [] : defaultBridgeIds(userId);
  if (!q && !ids.length) return [];
  const tracks = seedTracks(q, ids);
  const allowed = new Set(
    eligible(
      userId,
      tracks.map((t) => t.libraryTrackId),
    ).map((song) => song.id),
  );
  return tracks.filter((t) => allowed.has(t.libraryTrackId));
}

function between(start: Profile, end: Profile, fraction: number): Profile {
  const gap = Math.log2(end.bpm / start.bpm);
  const step = tempoCost(Math.abs(gap)) < Math.abs(gap) ? gap - Math.sign(gap) : gap;
  return {
    bpm: start.bpm * 2 ** (step * fraction),
    features: start.features.map(
      (value, i) => value + fraction * ((end.features[i] ?? value) - value),
    ),
  };
}

type Bridge = { from: number; to: number; avoid: number[]; length?: number };

export function songBridge(userId: number, { from, to, avoid, length = 5 }: Bridge) {
  if (!audioAnalysisEnabled || from === to) return [];
  const targetLength = Math.max(5, Math.min(20, Math.trunc(length)));
  const profiles = readProfiles([from, to]);
  const start = profiles.get(from);
  const end = profiles.get(to);
  if (!start || !end) return [];
  addLibrarySample(profiles, Math.random);
  normalize([...profiles.values()]);
  const songs = eligible(userId, [...profiles.keys()]);
  const first = songs.find((song) => song.id === from);
  const last = songs.find((song) => song.id === to);
  if (!first || !last || key(first) === key(last)) return [];
  return buildPath(
    songs,
    profiles,
    { song: first, profile: start },
    { song: last, profile: end },
    avoid,
    targetLength - 2,
  );
}

type Song = ReturnType<typeof soundMatches>[number];
const key = (song: Song) =>
  song.mbid || JSON.stringify([song.artistName, song.title]).toLowerCase();

function buildPath(
  songs: Song[],
  profiles: Map<number, Profile>,
  { song: first, profile: start }: { song: Song; profile: Profile },
  { song: last, profile: end }: { song: Song; profile: Profile },
  avoid: number[],
  middleCount: number,
) {
  const used = new Set([key(first), key(last)]);
  const artists = new Set([first.artistId, last.artistId]);
  const avoidSet = new Set(avoid);
  const path = [first];
  let previous = start;
  for (let step = 1; step <= middleCount; step++) {
    const fraction = step / (middleCount + 1);
    const target = between(start, end, fraction);
    const finalHop = step === middleCount;
    let best;
    let lowest = Infinity;
    for (const song of songs) {
      const profile = profiles.get(song.id);
      if (!profile || used.has(key(song))) continue;
      const cost =
        distance(target, profile) +
        0.3 * distance(previous, profile) +
        (finalHop ? 0.3 * distance(profile, end) : 0) +
        (artists.has(song.artistId) ? 0.15 : 0) +
        (avoidSet.has(song.id) ? 0.35 : 0);
      if (cost < lowest) {
        lowest = cost;
        best = { song, profile };
      }
    }
    if (!best) return [];
    path.push(best.song);
    used.add(key(best.song));
    artists.add(best.song.artistId);
    previous = best.profile;
  }
  path.push(last);
  const lookup = queueTrackLookup(
    path.map((song) => song.id),
    "local",
  );
  const tracks = path.flatMap((song) => lookup(song.id, song.albumId) ?? []);
  return tracks.length === path.length ? tracks : [];
}
