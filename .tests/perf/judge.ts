export type MetricKind = "time" | "size" | "memory";

const GATES: Partial<Record<MetricKind, { ratio: number; floor: number }>> = {
  size: { ratio: 1.05, floor: 5 * 1024 },
  memory: { ratio: 1.1, floor: 10 * 1024 * 1024 },
};

export const lowerQuartile = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 4)]!;

export function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export function judge(kind: MetricKind, base: number[][], head: number[][]) {
  const baseValue = lowerQuartile(base.flat());
  const headValue = lowerQuartile(head.flat());
  const gate = GATES[kind];
  const rounds = head.map((round, index) => ({
    before: lowerQuartile(base[index]!),
    after: lowerQuartile(round),
  }));
  const grew = (from: number, to: number, everyRound: boolean) =>
    gate !== undefined && to > from * gate.ratio && to - from > gate.floor && everyRound;
  let verdict: "bigger" | "smaller" | null = null;
  if (
    grew(
      baseValue,
      headValue,
      rounds.every(({ before, after }) => after > before),
    )
  )
    verdict = "bigger";
  if (
    grew(
      headValue,
      baseValue,
      rounds.every(({ before, after }) => before > after),
    )
  )
    verdict = "smaller";

  // Noisy timings are leads to investigate. Never include them in the gate.
  const significant = (baseline: number, change: number) => change >= 5 && change >= baseline * 0.2;
  let timing: "slower" | "faster" | null = null;
  if (kind === "time" && rounds.length > 1) {
    if (rounds.every(({ before, after }) => significant(before, after - before))) timing = "slower";
    if (rounds.every(({ before, after }) => significant(before, before - after))) timing = "faster";
  }
  return { baseValue, headValue, verdict, timing };
}
