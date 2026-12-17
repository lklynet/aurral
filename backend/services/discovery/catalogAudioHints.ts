import type { RecordingAudioHints } from "../providers/metadataMappers.ts";

const AUDIO_HINT_DIMS = [
  "danceable",
  "acoustic",
  "aggressive",
  "electronic",
  "happy",
  "party",
  "relaxed",
  "sad",
  "instrumental",
  "bright",
] as const;

const MAX_EUCLIDEAN = Math.sqrt(AUDIO_HINT_DIMS.length);
const MIN_CONFIDENCE = 0.25;
const ACOUSTIC_BLEND_WEIGHT = 0.45;

export function audioHintDistance(left: RecordingAudioHints, right: RecordingAudioHints): number {
  let sumSq = 0;
  for (const dim of AUDIO_HINT_DIMS) {
    const diff = left[dim] - right[dim];
    sumSq += diff * diff;
  }
  return Math.sqrt(sumSq) / MAX_EUCLIDEAN;
}

export function audioHintCentroid(
  hints: readonly RecordingAudioHints[],
): RecordingAudioHints | null {
  let totalWeight = 0;
  const sums = {
    energy: 0,
    valence: 0,
    danceable: 0,
    acoustic: 0,
    aggressive: 0,
    electronic: 0,
    happy: 0,
    party: 0,
    relaxed: 0,
    sad: 0,
    instrumental: 0,
    bright: 0,
  };
  for (const hint of hints) {
    if (hint.confidence < MIN_CONFIDENCE) continue;
    const weight = hint.confidence;
    totalWeight += weight;
    sums.energy += hint.energy * weight;
    sums.valence += hint.valence * weight;
    for (const dim of AUDIO_HINT_DIMS) {
      sums[dim] += hint[dim] * weight;
    }
  }
  if (totalWeight <= 0) return null;
  return {
    energy: Math.round(sums.energy / totalWeight),
    valence: Math.round(sums.valence / totalWeight),
    danceable: sums.danceable / totalWeight,
    acoustic: sums.acoustic / totalWeight,
    aggressive: sums.aggressive / totalWeight,
    electronic: sums.electronic / totalWeight,
    happy: sums.happy / totalWeight,
    party: sums.party / totalWeight,
    relaxed: sums.relaxed / totalWeight,
    sad: sums.sad / totalWeight,
    instrumental: sums.instrumental / totalWeight,
    bright: sums.bright / totalWeight,
    confidence: Math.min(1, totalWeight / hints.length),
  };
}

export function rerankByCatalogAudioHints<T extends { trackMbid?: string | null }>(
  candidates: readonly T[],
  seedMbids: readonly string[],
  hintsByMbid: ReadonlyMap<string, RecordingAudioHints>,
): T[] {
  if (candidates.length < 2 || hintsByMbid.size === 0) return [...candidates];
  const seedHints = seedMbids
    .map((id) => hintsByMbid.get(id.toLowerCase()))
    .filter((hint): hint is RecordingAudioHints => hint !== undefined);
  const centroid = audioHintCentroid(seedHints);
  if (!centroid) return [...candidates];

  return candidates
    .map((candidate, index) => {
      const rankScore = 1 / (1 + index / 8);
      const id = candidate.trackMbid?.toLowerCase();
      const hint = id ? hintsByMbid.get(id) : undefined;
      if (!hint || hint.confidence < MIN_CONFIDENCE) {
        return { candidate, index, score: rankScore };
      }
      const similarity = 1 - audioHintDistance(centroid, hint);
      const boost = (similarity - 0.5) * 2 * ACOUSTIC_BLEND_WEIGHT * hint.confidence;
      return { candidate, index, score: rankScore + boost };
    })
    .toSorted((left, right) => right.score - left.score || left.index - right.index)
    .map(({ candidate }) => candidate);
}
