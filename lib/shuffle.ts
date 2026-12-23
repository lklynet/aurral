export function shuffle<T extends {} | null>(
  items: readonly T[],
  pick = (bound: number) => Math.floor(Math.random() * bound),
) {
  const out = [...items];
  for (let index = out.length - 1; index > 0; index -= 1) {
    const swap = pick(index + 1);
    const value = out[index];
    const other = out[swap];
    if (value === undefined || other === undefined) continue;
    out[index] = other;
    out[swap] = value;
  }
  return out;
}

export function seededRandom(seed: string) {
  let state = 2166136261;
  for (const char of seed) state = Math.imul(state ^ char.charCodeAt(0), 16777619);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}
