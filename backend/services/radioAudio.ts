import { audioAnalysisEnabled } from "../config/constants.ts";
import { readProfiles } from "./audioProfiles/readProfiles.ts";
import { distance, normalize, type Profile } from "./soundGroups/profile.ts";

export function radioAudio(
  { trackIds, lastArtistId }: { trackIds: number[]; lastArtistId: number | undefined },
  candidates: number[],
) {
  if (!audioAnalysisEnabled || !trackIds.length || !candidates.length) return null;
  const recent = trackIds.slice(0, 5);
  const profiles = readProfiles([...recent, ...candidates]);
  if (!recent.some((id) => profiles.has(id))) return null;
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

export type RadioAudio = NonNullable<ReturnType<typeof radioAudio>>;
