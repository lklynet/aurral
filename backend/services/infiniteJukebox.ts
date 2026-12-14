import { minPlaySeconds, type Jump } from "../../lib/smartRepeat.ts";

export type Beat = {
  time: number;
  duration: number;
  timbre: number[];
  pitches: number[];
  loudStart: number;
  loudMax: number;
};

type Edge = { from: number; to: number; distance: number };

const maxDistance = 80;

function distance(a: number[], b: number[]) {
  let sum = 0;
  for (const [i, value] of a.entries()) sum += (value - (b[i] ?? 0)) ** 2;
  return Math.sqrt(sum);
}

function segmentDistance(a: Beat, b: Beat) {
  return (
    distance(a.timbre, b.timbre) +
    10 * distance(a.pitches, b.pitches) +
    Math.abs(a.loudStart - b.loudStart) +
    Math.abs(a.loudMax - b.loudMax) +
    100 * Math.abs(a.duration - b.duration)
  );
}

function nearest(beats: Beat[], from: number) {
  const source = beats[from];
  if (!source || source.time < 6 || source.loudMax < -50) return [];
  const edges: Edge[] = [];
  for (let to = 2 + ((from - 2) % 4); to + 2 < beats.length; to += 4) {
    const dest = beats[to];
    if (!dest || dest.time < 6 || dest.loudMax < -50) continue;
    if (Math.abs(source.time - dest.time) < minPlaySeconds) continue;
    const match = compareOverlap(beats, from, to);
    if (match < maxDistance) edges.push({ from, to, distance: match });
  }
  return edges.sort((a, b) => a.distance - b.distance).slice(0, 4);
}

function compareOverlap(beats: Beat[], from: number, to: number) {
  let sum = 0;
  let drift = 0;
  for (let k = -2; k < 2; k++) {
    const a = beats[from + k];
    const b = beats[to + k];
    if (!a || !b) return Infinity;
    drift += a.duration - b.duration;
    if (k === -1 || k === 1) {
      if (Math.abs(drift) > 0.03) return Infinity;
      drift = 0;
    }
    sum += segmentDistance(a, b);
  }
  return sum / 4;
}

function thresholdFor(neighbors: Edge[][]) {
  for (let threshold = 10; threshold < maxDistance; threshold += 5) {
    const count = neighbors.filter(([first]) => first && first.distance <= threshold).length;
    if (count >= neighbors.length / 6) return threshold;
  }
  return maxDistance;
}

function longestBackward(edges: Edge[], limit: number) {
  let best: Edge | undefined;
  let longest = 0;
  for (const edge of edges) {
    const length = edge.from - edge.to;
    if (length > longest && edge.distance < limit) {
      best = edge;
      longest = length;
    }
  }
  return best;
}

function lastBranch(neighbors: Edge[][]) {
  // Walking forward is always possible. Collapse the earliest reachable beat
  // in each suffix, then follow its already resolved backward jumps.
  const earliest = new Int32Array(neighbors.length);
  for (let i = neighbors.length - 1; i >= 0; i--) {
    let first = Math.min(i, earliest[i + 1] ?? i);
    for (const edge of neighbors[i] ?? []) first = Math.min(first, edge.to);
    earliest[i] = first;
  }
  let last = 0;
  let longest = 0;
  for (const [i, edges] of neighbors.entries()) {
    const first = earliest[i] ?? i;
    earliest[i] = earliest[first] ?? first;
    const reach = i - (earliest[i] ?? i);
    if (edges.some((edge) => edge.to < i) && reach >= longest) {
      last = i;
      longest = Math.min(neighbors.length / 2, reach);
    }
  }
  return last;
}

function buildGraph(beats: Beat[]) {
  const candidates = beats.map((_, i) => nearest(beats, i));
  const threshold = thresholdFor(candidates);
  const neighbors = candidates.map((edges) => edges.filter((e) => e.distance <= threshold));
  const longest = longestBackward(neighbors.flat(), maxDistance);
  const span = longest ? longest.from - longest.to : 0;
  const bridge = longestBackward(candidates.flat(), span < beats.length / 2 ? 65 : 55);
  if (bridge && bridge.distance > threshold) neighbors[bridge.from]?.push(bridge);

  return neighbors;
}

export function jukeboxJumps(beats: Beat[]): Jump[] {
  const neighbors = buildGraph(beats);
  const last = lastBranch(neighbors);
  const end = beats[last];
  if (!end) return [];
  const jumps: Jump[] = [];
  for (const { from, to, distance } of neighbors.slice(0, last + 1).flat()) {
    const source = beats[from];
    const dest = beats[to];
    const start = beats[from - 2];
    const finish = beats[from + 2];
    if (!source || !dest || !start || !finish || end.time - dest.time < minPlaySeconds) continue;
    jumps.push({
      exit: source.time,
      enter: dest.time,
      score: Math.round((1 - distance / 100) * 1000) / 1000,
      overlap: Math.round((finish.time - start.time) * 1000) / 1000,
    });
  }
  return jumps;
}
