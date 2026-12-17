export type Profile = { bpm: number; features: number[] };

export function profileNormalizer(profiles: Profile[]) {
  const means: number[] = [];
  const scales: number[] = [];
  const dimensions = profiles[0]?.features.length ?? 0;
  for (let i = 0; i < dimensions; i++) {
    let sum = 0;
    let squares = 0;
    for (const { features } of profiles) {
      const value = features[i] ?? 0;
      sum += value;
      squares += value * value;
    }
    const mean = sum / profiles.length;
    const scale = Math.sqrt(Math.max(1e-8, squares / profiles.length - mean * mean));
    means.push(mean);
    scales.push(scale);
  }
  return ({ features }: Profile) => {
    for (let i = 0; i < dimensions; i++) {
      const z = ((features[i] ?? 0) - (means[i] ?? 0)) / (scales[i] ?? 1);
      features[i] = Math.max(-3, Math.min(3, z));
    }
  };
}

export function normalize(profiles: Profile[]) {
  profiles.forEach(profileNormalizer(profiles));
}

export function tempoCost(gap: number) {
  return Math.min(gap, 0.07 + Math.abs(1 - gap));
}

export function featureDistance(a: number[], b: number[], tempo: number, limit: number) {
  const cutoff = (limit - tempo) * a.length;
  let total = 0;
  for (let k = 0; k < a.length; k++) {
    total += Math.abs((a[k] ?? 0) - (b[k] ?? 0));
    if (total >= cutoff) return Infinity;
  }
  return total / a.length + tempo;
}

export function distance(a: Profile, b: Profile) {
  return featureDistance(
    a.features,
    b.features,
    tempoCost(Math.abs(Math.log2(a.bpm / b.bpm))),
    Infinity,
  );
}

export const closeDistance = 0.65;

export function nearestDistance(seeds: Profile[], songs: Profile[]) {
  const nearest = seeds
    .map((seed) => Math.min(...songs.map((song) => distance(seed, song))))
    .sort((a, b) => a - b)
    .slice(0, 3);
  return nearest.length ? nearest.reduce((sum, gap) => sum + gap, 0) / nearest.length : Infinity;
}
