import { minPlaySeconds, type Jump, type RepeatPlan } from "../../../../lib/smartRepeat.ts";

export function createJumpSelector(plan: RepeatPlan, random = Math.random) {
  const branches = Map.groupBy(plan.jumps, (jump) => jump.exit);
  const last = plan.jumps.at(-1)?.exit;

  return (position: number, previous?: Jump) => {
    const earliest = Math.max(position + 6, previous ? previous.enter + minPlaySeconds : 0);
    let chance = 0.18;
    for (const [exit, neighbors] of branches) {
      if (exit < earliest) continue;
      const index = neighbors.findIndex((j) => !previous || Math.abs(j.enter - previous.enter) > 8);
      if (index < 0 && exit !== last) continue;
      chance = Math.min(0.5, chance + 0.018);
      if (exit !== last && random() >= chance) continue;
      const [next] = neighbors.splice(Math.max(0, index), 1);
      if (next) neighbors.push(next);
      return next;
    }
  };
}
