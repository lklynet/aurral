import type { Jump, RepeatPlan } from "../../../../lib/smartRepeat.ts";

export function nextJump(
  plan: RepeatPlan,
  position: number,
  previous?: Jump,
  random = Math.random,
) {
  const available = plan.jumps.filter((j) => j.exit - position >= (previous ? 24 : 6));
  if (!available.length) return;
  const fresh = available.filter((j) => !previous || Math.abs(j.enter - previous.enter) > 8);
  const choices = fresh.length ? fresh : available;
  const end = choices[choices.length - 1];
  if (!end) return;
  const nearEnd = choices.filter((j) => j.exit >= end.exit - 40);
  const ranked = nearEnd.sort((a, b) => b.score - a.score);
  const best = ranked[0];
  if (!best) return;
  const pool = ranked.filter((j) => j.score >= best.score - 0.045).slice(0, 8);
  return pool[Math.floor(random() * pool.length)];
}
