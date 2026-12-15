import { audioAnalysisEnabled } from "../../config/constants.ts";
import { db } from "../../config/db-sqlite.ts";
import type { PlaylistTracksRow } from "../../db/rows.ts";
import { readProfiles } from "../audioProfiles/readProfiles.ts";
import { distance, normalize, type Profile } from "../soundGroups/profile.ts";
import type { PlaylistTrack } from "./playlistTracks.ts";

type Track = PlaylistTrack & { membershipId: string };
type Song = { track: Track; artist: string; profile: Profile };

const placed = db.prepare<[string], Pick<PlaylistTracksRow, "membership_id">>(`
  SELECT membership_id FROM playlist_tracks WHERE playlist_id = ? AND smart_pending = 0
`);

const waiting = db.prepare<[string], Pick<PlaylistTracksRow, "playlist_id">>(`
  SELECT DISTINCT t.playlist_id FROM json_each(?) ids
  CROSS JOIN library_media_files f ON f.id = ids.value
  CROSS JOIN playlist_tracks t ON t.library_track_id = f.track_id AND t.smart_pending = 1
`);

export function playlistsAwaitingAudio(fileIds: number[]) {
  return waiting.all(JSON.stringify(fileIds)).map((row) => row.playlist_id);
}

const ready = db.prepare<[string]>(`
  SELECT 1 FROM playlist_tracks t
  CROSS JOIN library_media_files f ON f.track_id = t.library_track_id AND f.available = 1
  CROSS JOIN audio_profiles a ON a.file_id = f.id AND a.bpm > 0 AND a.features IS NOT NULL
  WHERE t.playlist_id = ? AND t.smart_pending = 1 LIMIT 1
`);

export const hasNewPlaylistAudio = (id: string) => audioAnalysisEnabled && !!ready.get(id);

function cost(a: Song | undefined, b: Song | undefined) {
  if (!a || !b) return 0;
  return distance(a.profile, b.profile) + (a.artist === b.artist ? 0.75 : 0);
}

function insert(order: Song[], song: Song, maxGaps: number) {
  let best = order.length;
  let lowest = cost(order.at(-1), song);
  const stride = Math.max(1, Math.ceil(order.length / maxGaps));
  const consider = (i: number) => {
    const left = order[i - 1];
    const right = order[i];
    const increase = cost(left, song) + cost(song, right) - cost(left, right);
    if (increase < lowest - 1e-8) {
      best = i;
      lowest = increase;
    }
  };
  for (let i = order.length - stride; i > 0; i -= stride) consider(i);
  consider(0);
  if (stride > 1) {
    const end = Math.min(order.length, best + stride);
    for (let i = Math.max(0, best - stride + 1); i < end; i++) consider(i);
  }
  order.splice(best, 0, song);
}

export function organizeTracks(id: string, tracks: Track[], wasEnabled: boolean) {
  const fixed = new Set(wasEnabled ? placed.all(id).map((row) => row.membership_id) : []);
  const pending = new Set<string>();
  if (tracks.every((track) => fixed.has(track.membershipId))) return { tracks, pending };
  const ids = tracks.flatMap((t) => (t.libraryTrackId ? [t.libraryTrackId] : []));
  const profiles = audioAnalysisEnabled ? readProfiles(ids) : new Map<number, Profile>();
  const order: Song[] = [];
  const additions: Song[] = [];
  for (const track of tracks) {
    const profile = profiles.get(track.libraryTrackId ?? 0);
    const keep = fixed.has(track.membershipId);
    if (!profile) {
      if (!keep) pending.add(track.membershipId);
      continue;
    }
    const artist = track.artistName.trim().toLowerCase();
    (keep ? order : additions).push({ track, artist, profile });
  }
  if (!additions.length) return { tracks, pending };
  normalize([...profiles.values()]);
  const maxGaps = Math.max(256, Math.ceil(100000 / additions.length));
  for (const song of additions) insert(order, song, maxGaps);
  let index = 0;
  const sorted = tracks.map((t) =>
    profiles.has(t.libraryTrackId ?? 0) ? (order[index++]?.track ?? t) : t,
  );
  return { tracks: sorted, pending };
}
