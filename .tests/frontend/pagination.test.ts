import { test, vi } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  pageSizeParams,
  paginationPages,
  paginationRange,
} from "../../frontend/src/utils/pagination.ts";

test("the bar shows the ends and the pages beside the current one", () => {
  assert.deepEqual(paginationPages(2, 30), [1, 2, 3, "gap", 30]);
  assert.deepEqual(paginationPages(1, 30), [1, 2, 3, "gap", 30]);
  assert.deepEqual(paginationPages(15, 30), [1, "gap", 14, 15, 16, "gap", 30]);
  assert.deepEqual(paginationPages(30, 30), [1, "gap", 28, 29, 30]);
  assert.deepEqual(paginationPages(29, 30), [1, "gap", 28, 29, 30]);
});

test("a gap never hides a single page, and short lists show every page", () => {
  assert.deepEqual(paginationPages(4, 30), [1, 2, 3, 4, 5, "gap", 30]);
  assert.deepEqual(paginationPages(3, 5), [1, 2, 3, 4, 5]);
  assert.deepEqual(paginationPages(1, 2), [1, 2]);
  assert.deepEqual(paginationPages(1, 1), [1]);
  assert.deepEqual(paginationPages(9, 4), [1, 2, 3, 4]);
});

test("the range names the items a page shows", () => {
  assert.equal(paginationRange(2, 72, 2117), "73–144 of 2,117");
  assert.equal(paginationRange(30, 72, 2117), "2,089–2,117 of 2,117");
  assert.equal(paginationRange(1, 100, 0), "0 of 0");
});

test("a new page size keeps the first item of the current page in view", () => {
  // Items 201–300 at 100 a page; at 25 a page item 201 is on page 9.
  assert.deepEqual(pageSizeParams(3, 100, 25, 100), { size: 25, page: 9 });
  // Back to the default size drops both from the address.
  assert.deepEqual(pageSizeParams(2, 25, 100, 100), { size: null, page: null });
  assert.deepEqual(pageSizeParams(5, 25, 50, 100), { size: 50, page: 3 });
  assert.deepEqual(pageSizeParams(3, 48, 24, 24), { size: null, page: 5 });
});

test("the URL and query cache distinguish Library page sizes", async () => {
  const { libraryListParams, libraryViewQueryOptions } =
    await import("../../frontend/src/utils/libraryViewQuery.ts");
  const params = libraryListParams("albums", new URLSearchParams("page=3&size=25"));
  assert.equal(params.pageIndex, 3);
  assert.equal(params.pageSize, 25);
  assert.equal(libraryListParams("albums", new URLSearchParams("size=26")).pageSize, 100);
  assert.notDeepEqual(
    libraryViewQueryOptions({ section: "albums", ...params }).queryKey,
    libraryViewQueryOptions({ section: "albums", ...params, pageSize: 50 }).queryKey,
  );
});

test("a Library list keeps the user's last sort and view unless the address names them", async () => {
  const { libraryListParams, libraryViewMode } =
    await import("../../frontend/src/utils/libraryViewQuery.ts");
  const sortOf = (search: string, remembered: string | null) => {
    const { sort, direction } = libraryListParams(
      "albums",
      new URLSearchParams(search),
      remembered,
    );
    return `${sort}:${direction}`;
  };
  // Returning through the sidebar: the address is bare, so the saved sort applies.
  assert.equal(sortOf("", "newest:desc"), "newest:desc");
  assert.equal(sortOf("page=2", "plays:asc"), "plays:asc");
  // A link or toolbar change that names the sort wins, and its direction stands alone.
  assert.equal(sortOf("sort=plays", "newest:desc"), "plays:asc");
  assert.equal(sortOf("dir=desc", "plays:asc"), "plays:desc");
  // Nothing saved, or a sort this section doesn't offer, falls back to the default.
  assert.equal(sortOf("", null), "newest:asc");
  assert.equal(sortOf("", "name:asc"), "name:asc");
  assert.equal(sortOf("", "favorited:desc"), "newest:desc");

  const viewOf = (search: string, remembered: string | null) =>
    libraryViewMode(new URLSearchParams(search), remembered);
  assert.equal(viewOf("", "list"), "list");
  assert.equal(viewOf("view=list", "grid"), "list");
  assert.equal(viewOf("", "grid"), "grid");
  assert.equal(viewOf("", null), "grid");
});

test("Favorites remembers order and layout across filters without overriding links or other users", async () => {
  const { favoriteListParams, rememberLibraryChoice } =
    await import("../../frontend/src/utils/libraryViewQuery.ts");
  const store = new Map<string, string>();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
    },
  });
  try {
    const favorites = (search: string, userId = 1) =>
      favoriteListParams(new URLSearchParams(search), userId);
    rememberLibraryChoice(1, "dir", "favorites", "desc");
    rememberLibraryChoice(1, "view", "favorites", "grid");
    assert.deepEqual(favorites("type=albums"), { direction: "desc", grid: true });
    assert.deepEqual(favorites("dir=asc"), { direction: "asc", grid: true });
    assert.deepEqual(favorites("view=list"), { direction: "desc", grid: false });
    assert.deepEqual(favorites("", 2), { direction: "asc", grid: false });
  } finally {
    vi.unstubAllGlobals();
  }
});
