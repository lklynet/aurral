import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";

test("clearing library pages preserves the mounted view during favorite updates", async () => {
  vi.resetModules();

  const { queryClient, queryKeys } = await import("../../frontend/src/queryClient.ts");
  const { clearLibraryPageCache } =
    await import("../../frontend/src/utils/api/endpoints/library.ts");
  const viewKey = queryKeys.libraryView({ albumId: "7" });
  const pageKey = queryKeys.libraryPage({ kind: "tracks", albumId: "7" });
  const view = {
    pageResults: [{ total: 1 }],
    library: { albums: [{ id: 7 }], artists: [], tracks: [] },
    favoriteIds: new Set(),
  };
  queryClient.setQueryData(viewKey, view);
  queryClient.setQueryData(pageKey, { items: [{ id: 8 }] });

  clearLibraryPageCache();

  assert.strictEqual(queryClient.getQueryData(viewKey), view);
  assert.equal(queryClient.getQueryData(pageKey), undefined);

  const favoriteIds = new Set(["album:7"]);
  queryClient.setQueryData<typeof view>(viewKey, (current) => ({
    ...(current || view),
    favoriteIds,
  }));
  const updatedView = queryClient.getQueryData<typeof view>(viewKey);
  assert.deepEqual(updatedView?.pageResults, view.pageResults);
  assert.strictEqual(updatedView?.favoriteIds, favoriteIds);
  queryClient.clear();
});

test("a saved Library view opens only for the person who loaded it", async () => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  const home = { artists: [], albums: [{ id: 7, title: "Private album" }] };
  vi.stubGlobal("fetch", async () => Response.json(home));
  try {
    vi.resetModules();
    const { queryClient } = await import("../../frontend/src/queryClient.ts");
    const { libraryViewQueryOptions } =
      await import("../../frontend/src/utils/libraryViewQuery.ts");
    await queryClient.fetchQuery(libraryViewQueryOptions({ section: "home", userId: 1 }));

    const savedFor = (userId?: number) =>
      libraryViewQueryOptions({ section: "home", userId }).initialData;
    assert.ok(savedFor(1));
    assert.equal(savedFor(2), undefined);
    assert.equal(savedFor(), undefined);
    assert.deepEqual(
      libraryViewQueryOptions({ section: "home", userId: 1 }).queryKey,
      libraryViewQueryOptions({ section: "home" }).queryKey,
    );
    queryClient.clear();
  } finally {
    vi.unstubAllGlobals();
  }
});
