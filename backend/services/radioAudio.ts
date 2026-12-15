import { setImmediate } from "node:timers/promises";
import { audioAnalysisEnabled } from "../config/apiContract.ts";
import { db } from "../config/db-sqlite.ts";
import type { LibraryMediaFilesRow, ShuffleSongsRow } from "../db/rows.ts";
import { summarizeBeats } from "./smartShuffle/fingerprint.ts";
import { distance, normalize, type Profile } from "./soundGroups/profile.ts";

type Recording = Pick<LibraryMediaFilesRow, "track_id"> & Pick<ShuffleSongsRow, "bpm" | "beats">;

const recordings = db.prepare<[string], Recording>(`
  SELECT ids.value AS track_id, s.bpm, s.beats
  FROM json_each(?) ids CROSS JOIN shuffle_songs s ON s.file_id = (
    SELECT min(f.id) FROM library_media_files f CROSS JOIN shuffle_songs a ON a.file_id=f.id
    WHERE f.track_id=ids.value AND f.available=1 AND a.bpm>0 AND a.beats IS NOT NULL
  )`);

function readProfiles(ids: number[], profiles: Map<number, Profile>) {
  for (const { track_id, bpm, beats } of recordings.all(JSON.stringify(ids))) {
    if (!beats || !bpm) continue;
    const features = summarizeBeats(beats);
    if (features) profiles.set(track_id, { bpm, features });
  }
}

export async function radioAudio(
  { trackIds, lastArtistId }: { trackIds: number[]; lastArtistId: number | undefined },
  candidates: number[],
) {
  if (!audioAnalysisEnabled || !trackIds.length || !candidates.length) return null;
  const profiles = new Map<number, Profile>();
  const recent = trackIds.slice(0, 5);
  readProfiles(recent, profiles);
  if (!profiles.size) return null;
  for (let i = 0; i < candidates.length; i += 16) {
    if (i) await setImmediate();
    readProfiles(candidates.slice(i, i + 16), profiles);
  }
  return scoreAudio(recent, profiles, lastArtistId);
}

function scoreAudio(
  seeds: number[],
  profiles: Map<number, Profile>,
  lastArtistId: number | undefined,
) {
  normalize([...profiles.values()]);
  const references = seeds.flatMap((id, i) => {
    const profile = profiles.get(id);
    return profile ? [{ profile, weight: 0.66 ** i }] : [];
  });
  const total = references.reduce((sum, seed) => sum + seed.weight, 0);
  const distances = new Map<number, number>();
  for (const [id, candidate] of profiles) {
    if (seeds.includes(id)) continue;
    let sum = 0;
    for (const seed of references) sum += seed.weight * distance(seed.profile, candidate);
    distances.set(id, sum / total);
  }
  if (distances.size < 2) return null;
  const sorted = [...distances.values()].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const center = ((sorted[mid] ?? 0) + (sorted.at(-mid - 1) ?? 0)) / 2;
  return {
    lastArtistId,
    weight(track: number) {
      const gap = center - (distances.get(track) ?? center);
      return Math.max(0.53, Math.min(1.87, Math.exp(1.7 * gap)));
    },
    cost(track: number, previous: number | undefined) {
      const a = profiles.get(track);
      const b = profiles.get(previous ?? seeds[0] ?? 0);
      const adjacent = a && b ? distance(a, b) : center;
      return 0.6 * adjacent + 0.4 * (distances.get(track) ?? center);
    },
  };
}

export type RadioAudio = NonNullable<Awaited<ReturnType<typeof radioAudio>>>;
