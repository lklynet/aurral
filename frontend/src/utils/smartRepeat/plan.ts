import type { RepeatPlan } from "../../../../lib/smartRepeat.ts";

export type Beat = {
  which: number;
  start: number;
  neighbors: Beat[];
};

const randomBranchChanceDelta = 0.018;
const maxRandomBranchChance = 0.5;
const minRandomBranchChance = 0.18;

export class InfiniteBeats {
  private chance = minRandomBranchChance;
  private readonly random: () => number;
  readonly beats: Beat[];
  readonly lastBranchPoint: number | undefined;

  constructor(plan: RepeatPlan, random = Math.random) {
    this.random = random;
    const times =
      plan.beats ??
      [...new Set(plan.jumps.flatMap((j) => [j.exit, j.enter]))].sort((a, b) => a - b);
    this.beats = times.map((start, which) => ({ start, which, neighbors: [] }));
    const byTime = new Map(this.beats.map((beat) => [beat.start, beat]));
    for (const { exit, enter } of plan.jumps) {
      const dest = byTime.get(enter);
      if (dest) byTime.get(exit)?.neighbors.push(dest);
    }
    this.lastBranchPoint = plan.lastBranch ?? plan.jumps.at(-1)?.exit;
  }

  getNextBeat(curBeat?: Beat) {
    if (!curBeat) return this.beats[0];
    const seed = this.beats[curBeat.which + 1];
    if (!seed?.neighbors.length || !this.shouldRandomBranch(seed)) return seed;
    const next = seed.neighbors.shift();
    if (!next) return seed;
    seed.neighbors.push(next);
    return next;
  }

  private shouldRandomBranch(beat: Beat) {
    if (beat.start === this.lastBranchPoint) return true;
    this.chance = Math.min(maxRandomBranchChance, this.chance + randomBranchChanceDelta);
    const shouldBranch = this.random() < this.chance;
    if (shouldBranch) this.chance = minRandomBranchChance;
    return shouldBranch;
  }
}
