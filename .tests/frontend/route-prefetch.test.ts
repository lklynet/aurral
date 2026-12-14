import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";

async function setup(
  t: import("vite-plus/test").TestContext,
  respond: (url: URL) => { status?: number; body: unknown },
) {
  vi.resetModules();
  const previousFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "http://aurral.test");
    requests.push(url.pathname + url.search);
    const { status = 200, body } = respond(url);
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  const { prefetchRoute } = await import("../../frontend/src/navigation/routePrefetch.ts");
  const { queryClient } = await import("../../frontend/src/queryClient.ts");
  const queryOptions = await import("../../frontend/src/queryOptions.ts");
  t.onTestFinished(async () => {
    queryClient.clear();
    globalThis.fetch = previousFetch;
    vi.unstubAllGlobals();
  });
  return { requests, prefetchRoute, queryClient, queryOptions };
}

const apiRequests = (requests: string[], fragment: string) =>
  requests.filter((path) => path.includes(fragment));

test("hovering a playlist link fetches it once and the page reuses the result", async (t) => {
  const playlist = { id: "42", name: "Prefetched", tracks: [] };
  const { requests, prefetchRoute, queryClient, queryOptions } = await setup(t, () => ({
    body: playlist,
  }));

  await Promise.all([
    prefetchRoute("/discover/playlists/deezer/42", { userId: 1 }),
    prefetchRoute("/discover/playlists/deezer/42", { userId: 1 }),
  ]);
  assert.equal(apiRequests(requests, "/discover/playlists/deezer/42").length, 1);

  await prefetchRoute("/discover/playlists/deezer/42", { userId: 1 });
  const pageData = await queryClient.fetchQuery(
    queryOptions.browsePlaylistQueryOptions(1, "deezer", "42"),
  );
  assert.deepEqual(pageData, playlist);
  assert.equal(apiRequests(requests, "/discover/playlists/deezer/42").length, 1);
});

test("opening a synced Discover link fetches only this listener's saved tracks", async (t) => {
  const importSource = { provider: "deezer-playlist", externalId: "42", syncEnabled: true };
  const { requests, prefetchRoute } = await setup(t, (url) => ({
    body: url.pathname.endsWith("/playlists/status")
      ? {
          staticPlaylists: [
            { id: "mine", ownerUserId: 1, importSource },
            { id: "theirs", ownerUserId: 2, importSource },
            { id: "copy", ownerUserId: 1, importSource: { ...importSource, syncEnabled: false } },
          ],
        }
      : [],
  }));
  await prefetchRoute("/discover/playlists/deezer/42", { userId: 1, canAccessPlaylists: true });
  assert.equal(apiRequests(requests, "/discover/playlists/").length, 0);
  assert.deepEqual(apiRequests(requests, "/playlists/jobs/"), ["/api/playlists/jobs/mine"]);
});

test("a failed prefetch is not retried on the next hover", async (t) => {
  const { requests, prefetchRoute, queryClient, queryOptions } = await setup(t, () => ({
    status: 503,
    body: { error: "unavailable" },
  }));

  await prefetchRoute("/discover/playlists/deezer/42", { userId: 1 });
  await prefetchRoute("/discover/playlists/deezer/42", { userId: 1 });
  assert.equal(apiRequests(requests, "/discover/playlists/deezer/42").length, 1);

  await assert.rejects(
    queryClient.fetchQuery(queryOptions.browsePlaylistQueryOptions(1, "deezer", "42")),
  );
  assert.equal(apiRequests(requests, "/discover/playlists/deezer/42").length, 2);
});

test("no prefetch runs while the tab is hidden or for links outside the app", async (t) => {
  const { requests, prefetchRoute } = await setup(t, () => ({ body: {} }));
  vi.stubGlobal("document", { visibilityState: "hidden" });
  await prefetchRoute("/discover/playlists/deezer/7", { userId: 1 });
  vi.unstubAllGlobals();
  await prefetchRoute("https://example.com/discover/playlists/deezer/7");
  await prefetchRoute("//example.com/discover/playlists/deezer/7");
  assert.deepEqual([...requests], []);
});

test("a library album prefetch matches the page query whatever its list state", async (t) => {
  const { requests, prefetchRoute, queryClient } = await setup(t, (url) => ({
    body: url.pathname.includes("/library")
      ? { tracks: [{ id: 1, title: "Track" }], total: 1 }
      : {},
  }));
  const { libraryViewQueryOptions } = await import("../../frontend/src/utils/libraryViewQuery.ts");

  await prefetchRoute("/album/7");
  const prefetched = requests.length;
  assert.ok(prefetched > 0);

  const pageOptions = libraryViewQueryOptions({
    preview: false,
    section: "albums",
    albumId: "7",
    pageIndex: 3,
    query: "",
    genre: "rock",
    sort: "newest",
    direction: "desc",
  });
  const view = await queryClient.fetchQuery(pageOptions);
  assert.equal(view.library?.tracks.length, 1);
  assert.equal(requests.length, prefetched);
});

test("an album linked by MBID prefetches its library view and no metadata", async (t) => {
  const mbid = "98c84b94-3445-4dcc-ad01-9e5e3e1271e2";
  const { requests, prefetchRoute, queryClient } = await setup(t, (url) => ({
    body: url.pathname.includes("/library") ? { tracks: [], total: 0 } : { id: mbid },
  }));
  const { libraryViewQueryOptions } = await import("../../frontend/src/utils/libraryViewQuery.ts");

  await prefetchRoute(`/album/${mbid}`);
  assert.deepEqual(apiRequests(requests, "/artists/"), []);
  const prefetched = requests.length;

  await queryClient.fetchQuery(libraryViewQueryOptions({ preview: false, albumId: mbid }));
  assert.equal(requests.length, prefetched);
});

test("a route counts as ready only after its page code has loaded", async (t) => {
  const { prefetchRoute } = await setup(t, () => ({ body: {} }));
  const { isRouteModuleLoaded } = await import("../../frontend/src/navigation/routePrefetch.ts");

  assert.equal(isRouteModuleLoaded("/discover/trending"), false);
  await prefetchRoute("/discover/trending");
  assert.equal(isRouteModuleLoaded("/discover/trending"), true);
  assert.equal(isRouteModuleLoaded("/search"), false);
  assert.equal(isRouteModuleLoaded("https://example.com/discover/trending"), false);
});

test("an artist page gets its playable total even with compact albums and no play history", async (t) => {
  const { prefetchRoute, queryClient } = await setup(t, (url) => {
    const kind = url.searchParams.get("kind");
    if (kind === "albums") return { body: { kind, albums: [{ id: 7, trackIds: [] }], total: 1 } };
    if (url.searchParams.get("sort") === "plays") return { body: { kind, tracks: [], total: 0 } };
    return { body: { kind, tracks: [{ id: 8 }], total: 101 } };
  });
  const { libraryViewQueryOptions } = await import("../../frontend/src/utils/libraryViewQuery.ts");

  await prefetchRoute("/library/artist/5");
  const view = await queryClient.fetchQuery(libraryViewQueryOptions({ artistId: "5" }));
  assert.deepEqual(view.artistTracks, { total: 101, trackIds: [8], mostPlayed: false });
});

test("an artist's library tracks prefetch filters by artist and matches the page query", async (t) => {
  const { requests, prefetchRoute, queryClient } = await setup(t, () => ({
    body: { kind: "tracks", tracks: [], total: 0 },
  }));
  const { libraryListParams, libraryViewQueryOptions } =
    await import("../../frontend/src/utils/libraryViewQuery.ts");

  await prefetchRoute("/library/tracks?artist=5");
  const prefetched = requests.length;
  assert.ok(apiRequests(requests, "artistId=5").length > 0);

  const { sort, direction, pageIndex, artist } = libraryListParams(
    "tracks",
    new URLSearchParams("artist=5"),
  );
  await queryClient.fetchQuery(
    libraryViewQueryOptions({ section: "tracks", pageIndex, sort, direction, artist }),
  );
  assert.equal(requests.length, prefetched);
});

test("opening all Discover picks after Home fetches the extended shelf once", async (t) => {
  const { requests, prefetchRoute, queryClient, queryOptions } = await setup(t, (url) => ({
    body: {
      forYou: url.searchParams.get("category") === "for-you" ? ["first", "more"] : ["first"],
      categories: [],
    },
  }));
  const home = queryOptions.exploreQueryOptions(7);
  const all = queryOptions.exploreQueryOptions(7, "for-you");
  assert.deepEqual((await queryClient.fetchQuery(home))?.forYou, ["first"]);
  await prefetchRoute("/discover/playlists", { userId: 7 });
  assert.equal(requests.length, 1);
  assert.deepEqual((await queryClient.fetchQuery(all))?.forYou, ["first", "more"]);
  await queryClient.fetchQuery(all);
  assert.equal(apiRequests(requests, "/discover/playlists").length, 2);
});
