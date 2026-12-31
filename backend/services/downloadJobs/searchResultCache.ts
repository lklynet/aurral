import createCache from "../apiClients/simpleCache.ts";

// Tracks from one album search for the same "Artist Album" query, so one
// provider search answers all of them for a while.
const SEARCH_RESULT_TTL_SECONDS = 15 * 60;

export const searchQueryKey = (query: string | undefined) =>
  String(query || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");

export function createSearchResultCache<Item>() {
  const results = createCache<Item[]>(SEARCH_RESULT_TTL_SECONDS, 200);
  const running = new Map<string, Promise<Item[]>>();
  const get = (query: string | undefined) => results.get(searchQueryKey(query));
  const set = (query: string | undefined, items: Item[]) =>
    results.set(searchQueryKey(query), items);
  return {
    get,
    set,
    // Tracks that ask for the same query at once wait for one search. A failed one isn't kept.
    async load(query: string, search: () => Promise<Item[]>) {
      const key = searchQueryKey(query);
      const cached = get(query);
      if (cached) return cached;
      const current = running.get(key);
      if (current) return current;
      const started = search();
      running.set(key, started);
      try {
        const items = await started;
        set(query, items);
        return items;
      } finally {
        running.delete(key);
      }
    },
    clear: results.flushAll,
  };
}
