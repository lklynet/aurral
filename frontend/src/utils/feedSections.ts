const MIN_SHELF_ITEMS = 3;
const SHELF_ITEMS = 8;

export type FeedGroup<T> = { label: string; items: T[] };

export function splitFeed<T>(items: readonly T[], groupOf: (item: T) => string) {
  const [lead, ...rest] = items;
  const shelf = rest.length >= MIN_SHELF_ITEMS ? rest.slice(0, SHELF_ITEMS) : [];
  const groups: FeedGroup<T>[] = [];
  for (const item of rest.slice(shelf.length)) {
    const label = groupOf(item);
    const last = groups.at(-1);
    if (last?.label === label) last.items.push(item);
    else groups.push({ label, items: [item] });
  }
  return { lead, shelf, groups };
}
