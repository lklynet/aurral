import { db } from "../../config/db-sqlite.ts";
import type { LibraryMediaFilesRow, AudioProfilesRow } from "../../db/rows.ts";
import { readFeatures } from "./profile.ts";
import type { Profile } from "../soundGroups/profile.ts";

type Recording = Pick<LibraryMediaFilesRow, "track_id"> &
  Pick<AudioProfilesRow, "bpm" | "features">;

const recordings = db.prepare<[string], Recording>(`
  SELECT ids.value AS track_id, s.bpm, s.features
  FROM json_each(?) ids CROSS JOIN audio_profiles s ON s.file_id = (
    SELECT min(f.id) FROM library_media_files f CROSS JOIN audio_profiles a ON a.file_id=f.id
    WHERE f.track_id=ids.value AND f.available=1 AND a.bpm>0 AND a.features IS NOT NULL
  )`);

export function readProfiles(ids: number[]) {
  const profiles = new Map<number, Profile>();
  for (const { track_id, bpm, features: data } of recordings.all(JSON.stringify(ids))) {
    if (!data || !bpm) continue;
    const features = readFeatures(data);
    if (features) profiles.set(track_id, { bpm, features });
  }
  return profiles;
}
