export function reorderInPlace<T>(items: T[], keyOf: (item: T) => string, order: string[]) {
  const rank = new Map(order.map((key, index) => [key, index]));
  const moved = items
    .filter((item) => rank.has(keyOf(item)))
    .sort((left, right) => (rank.get(keyOf(left)) ?? 0) - (rank.get(keyOf(right)) ?? 0));
  let next = 0;
  return items.map((item) => {
    if (!rank.has(keyOf(item))) return item;
    const replacement = moved[next];
    next += 1;
    return replacement ?? item;
  });
}
