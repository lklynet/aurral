import { audioAnalysisEnabled } from "../config/constants.ts";
import { db } from "../config/db-sqlite.ts";
import type { LibraryTracksRow } from "../db/rows.ts";
import { addLibrarySample } from "./soundGroups/neighbors.ts";
import { readProfiles } from "./audioProfiles/readProfiles.ts";
import { closeDistance, distance, normalize, type Profile } from "./soundGroups/profile.ts";

const rediscover = db.prepare<[string, number, number], Pick<LibraryTracksRow, "id">>(`
  SELECT t.id FROM json_each(?) ids CROSS JOIN library_tracks t ON t.id=ids.value
  WHERE (SELECT count(*)=3 AND max(played_at)<? FROM (
    SELECT played_at FROM taste_plays
    WHERE user_id=? AND artist=t.artist_name COLLATE NOCASE AND title=t.title COLLATE NOCASE
    ORDER BY played_at DESC LIMIT 3
  ))`);

export function radioAudio(
  { trackIds, lastArtistId }: { trackIds: number[]; lastArtistId: number | undefined },
  candidates: number[],
  listener: { userId: number | null; now: number },
  random?: () => number,
) {
  if (!audioAnalysisEnabled || !trackIds.length) return null;
  const recent = trackIds.slice(0, 5);
  const profiles = readProfiles([...recent, ...candidates]);
  if (!recent.some((id) => profiles.has(id))) return null;
  if (random) addLibrarySample(profiles, random);
  return scoreAudio(recent, profiles, lastArtistId, listener);
}

function scoreAudio(
  seeds: number[],
  profiles: Map<number, Profile>,
  lastArtistId: number | undefined,
  { userId, now }: { userId: number | null; now: number },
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
  const close = [...distances]
    .filter(([, gap]) => gap <= closeDistance)
    .sort((a, b) => a[1] - b[1])
    .map(([id]) => id);
  const oldFavorites = new Set(
    userId && close.length
      ? rediscover
          .all(JSON.stringify(close.slice(0, 64)), now - 30 * 86400000, userId)
          .map((row) => row.id)
      : [],
  );
  return {
    lastArtistId,
    close,
    weight(track: number) {
      const gap = center - (distances.get(track) ?? center);
      return (
        Math.max(0.53, Math.min(1.87, Math.exp(1.7 * gap))) * (oldFavorites.has(track) ? 1.5 : 1)
      );
    },
    cost(track: number, previous: number | undefined) {
      const a = profiles.get(track);
      const b = profiles.get(previous ?? seeds[0] ?? 0);
      const adjacent = a && b ? distance(a, b) : center;
      return 0.6 * adjacent + 0.4 * (distances.get(track) ?? center);
    },
  };
}

export type RadioAudio = NonNullable<ReturnType<typeof radioAudio>>;
