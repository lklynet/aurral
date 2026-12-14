import type { RepeatPlan } from "../../lib/smartRepeat.ts";
import calculateNearestNeighbors from "./infiniteJukebox/calculateNearestNeighbors.ts";
import remixTrack from "./infiniteJukebox/remixTrack.ts";
import type { Analysis } from "./infiniteJukebox/types.ts";

export function jukeboxPlan(analysis: Analysis, bpm: number): Required<RepeatPlan> | null {
  const track = remixTrack(analysis);
  const { lastBranchPoint } = calculateNearestNeighbors(track);
  const beats = track.analysis.beats;
  const last = beats[lastBranchPoint];
  if (!last || lastBranchPoint === 0) return null;
  const jumps = beats.flatMap((beat) =>
    beat.neighbors.map(({ dest, distance }) => ({
      exit: beat.start,
      enter: dest.start,
      score: 1 - distance / 100,
    })),
  );
  return { beats: beats.map((b) => b.start), lastBranch: last.start, jumps, overlap: 240 / bpm };
}
