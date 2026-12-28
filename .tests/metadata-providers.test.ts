import "./helpers/unpacedMetadata.ts";
import { requireFixture } from "./playlists/fixtures.ts";
import { asAppError } from "../lib/errors.ts";
import { test, afterAll, vi } from "vite-plus/test";
import { execFile } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  createMockHttpServer,
} from "./helpers/backendTestHarness.ts";
import { defaultData, DEFAULT_METADATA_BASE_URL } from "../backend/config/constants.ts";

const [
  isolatedState,
  { dbOps },
  metadataProvider,
  { db },
  { http, HttpError },
  { readAppSettings, saveAppSettings },
  { runInRequestContext },
  { resolveDeezerAlbumToMbid },
] = await setupIsolatedBackend(
  "metadata-providers",
  () => import("../backend/db/helpers/index.ts"),
  () => import("../backend/services/providers/metadataProvider.ts"),
  () => import("../backend/config/db-sqlite.ts"),
  () => import("../lib/http.ts"),
  () => import("../backend/services/appSettings.ts"),
  () => import("../backend/services/requestContext.ts"),
  () => import("../backend/services/apiClients/crossProvider.ts"),
);

const {
  clearMetadataProviderCaches,
  getAlbumByMbid,
  getArtistByMbid,
  getCachedArtistByMbid,
  getCachedArtistsByMbid,
  listArtistAlbums,
  searchAlbums,
  searchArtists,
} = metadataProvider;

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

const OFFLINE_CHILD_ARGS = ["--import", new URL("./setup-env.ts", import.meta.url).href];

async function withMetadataServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  run: (url: string) => Promise<void>,
) {
  const previousSettings = dbOps.getSettings();
  const server = await createMockHttpServer(handler);
  try {
    dbOps.updateSettings({
      ...previousSettings,
      integrations: {
        ...previousSettings.integrations,
        metadata: { ...previousSettings.integrations?.metadata, baseUrl: server.url },
      },
    });
    clearMetadataProviderCaches();
    await run(server.url);
  } finally {
    clearMetadataProviderCaches();
    dbOps.updateSettings(previousSettings);
    await server.close();
  }
}

test("default settings and unset backend config use data.aurral.org metadata", async () => {
  assert.equal(defaultData.settings.integrations.metadata.baseUrl, "");
  assert.equal(metadataProvider.getMetadataBaseUrl(), DEFAULT_METADATA_BASE_URL);

  const saveBaseUrl = (baseUrl: string) =>
    saveAppSettings({ integrations: { metadata: { baseUrl } } });
  assert.equal((await saveBaseUrl("https://metadata.example/")).error, undefined);
  assert.equal(metadataProvider.getMetadataBaseUrl(), "https://metadata.example");
  assert.equal((await saveBaseUrl("")).error, undefined);

  assert.equal(metadataProvider.getMetadataBaseUrl(), DEFAULT_METADATA_BASE_URL);
  assert.equal(readAppSettings().integrations.metadata?.baseUrl, "");

  vi.stubEnv("METADATA_BASE_URL", "http://data.local:5003");
  assert.equal(metadataProvider.getMetadataBaseUrl(), "http://data.local:5003");
  vi.unstubAllEnvs();
});

test("stale album metadata is served while one refresh runs in the background", async () => {
  let requests = 0;
  const refreshRequested = Promise.withResolvers<void>();
  const refreshReleased = Promise.withResolvers<void>();
  const originalNow = Date.now;
  let now = 1_000_000;

  await withMetadataServer(
    (_request, response) => {
      response.setHeader("content-type", "application/json");
      requests += 1;
      if (requests === 1) {
        response.end(JSON.stringify({ id: "album-1", title: "Album v1" }));
        return;
      }
      refreshRequested.resolve();
      void refreshReleased.promise.then(() =>
        response.end(JSON.stringify({ id: "album-1", title: "Album v2" })),
      );
    },
    async () => {
      try {
        Date.now = () => now;
        const first = await getAlbumByMbid("album-1");
        assert.equal(first.title, "Album v1");
        assert.equal(requests, 1);

        now += 7 * 24 * 60 * 60 * 1000 + 1_000;
        const staleReads = Promise.all([getAlbumByMbid("album-1"), getAlbumByMbid("album-1")]);
        await refreshRequested.promise;
        const [stale, staleAgain] = await staleReads;
        assert.equal(stale.title, "Album v1");
        assert.equal(staleAgain.title, "Album v1");

        const joinedRefresh = getAlbumByMbid("album-1", { forceRefresh: true });
        refreshReleased.resolve();
        assert.equal((await joinedRefresh).title, "Album v2");
        const refreshed = await getAlbumByMbid("album-1");
        assert.equal(requests, 2);
        assert.equal(refreshed.title, "Album v2");
      } finally {
        Date.now = originalNow;
      }
    },
  );
});

test("an incomplete BrainzMash album uses one cached MusicBrainz release browse", async () => {
  const albumMbid = "3281d649-f172-4c96-8c44-7c71eb050f1d";
  const omittedReleasesAlbumMbid = "11111111-1111-4111-8111-111111111111";
  const completeAlbumMbid = "082c6aff-a7cc-36e0-a960-35a578ecd937";
  let brainzmashRequests = 0;
  let musicbrainzRequests = 0;
  const providerGet = http.get.bind(http);
  const get = vi.spyOn(http, "get").mockImplementation(async (url, options) => {
    if (!url.startsWith("https://musicbrainz.org/")) return providerGet(url, options);
    musicbrainzRequests += 1;
    assert.equal(new URL(url).pathname, "/ws/2/release");
    assert.ok(
      [albumMbid, omittedReleasesAlbumMbid].includes(
        String(options?.query?.["release-group"] || ""),
      ),
    );
    return {
      status: 200,
      statusText: "OK",
      headers: {},
      data: {
        releases: [
          {
            id: "3de8a297-70aa-422e-a7d7-4251a3939e22",
            title: "How to Count to Five",
            status: "Official",
            date: "2024-03-01",
            country: "XW",
            media: [
              {
                position: 1,
                format: "Digital Media",
                "track-count": 1,
                tracks: [
                  {
                    id: "release-track-1",
                    title: "One",
                    position: 1,
                    length: 123000,
                    recording: { id: "recording-1", title: "One" },
                  },
                ],
              },
            ],
          },
        ],
      },
    };
  });

  try {
    await withMetadataServer(
      (request, response) => {
        brainzmashRequests += 1;
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify(
            request.url === `/v1/album/${completeAlbumMbid}`
              ? {
                  id: completeAlbumMbid,
                  title: "Complete Album",
                  releases: [{ id: "complete-release", tracks: [] }],
                }
              : request.url === `/v1/album/${omittedReleasesAlbumMbid}`
                ? { id: omittedReleasesAlbumMbid, title: "Album Without Releases" }
                : { id: albumMbid, title: "How to Count to Five", releases: [] },
          ),
        );
      },
      async (url) => {
        const startedAt = Date.now();
        const metadataOnly = await getAlbumByMbid(albumMbid);
        const first = await getAlbumByMbid(albumMbid, { withFallbackReleases: true });
        const second = await getAlbumByMbid(albumMbid, { withFallbackReleases: true });
        const omitted = await getAlbumByMbid(omittedReleasesAlbumMbid, {
          withFallbackReleases: true,
        });
        const complete = await getAlbumByMbid(completeAlbumMbid);

        assert.deepEqual(metadataOnly.releases, []);
        assert.equal(first.releases[0]?.tracks[0]?.recordingId, "recording-1");
        assert.equal(second.releases[0]?.tracks[0]?.title, "One");
        assert.equal(omitted.releases[0]?.tracks[0]?.recordingId, "recording-1");
        assert.equal(complete.releases[0]?.id, "complete-release");
        assert.equal(brainzmashRequests, 3);
        assert.equal(musicbrainzRequests, 2);
        const stored = db
          .prepare<[string], { fresh_until: number }>(
            "SELECT fresh_until FROM metadata_response_cache WHERE cache_key = ?",
          )
          .get(`${url}/v1/album/${albumMbid}:{}`);
        assert.ok(stored);
        assert.ok(stored.fresh_until >= startedAt + 60 * 60 * 1000);
        assert.ok(stored.fresh_until < startedAt + 61 * 60 * 1000);
      },
    );
  } finally {
    get.mockRestore();
  }
});

test("BrainzMash data Aurral can't read is never served, from the provider or the cache", async () => {
  let requests = 0;
  await withMetadataServer(
    (_request, response) => {
      requests += 1;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ id: "album-x", title: requests === 1 ? 5 : "Album" }));
    },
    async (url) => {
      const year = Date.now() + 365 * 24 * 60 * 60 * 1000;
      await dbOps.setMetadataResponseAsync(`${url}/v1/album/album-x:{}`, {
        value: { id: 7 },
        freshUntil: year,
        staleUntil: year,
      });

      await assert.rejects(
        () => getAlbumByMbid("album-x"),
        /Metadata sent \/v1\/album\/album-x data Aurral can't read/,
      );
      assert.equal((await getAlbumByMbid("album-x")).title, "Album");
      assert.equal(requests, 2);
    },
  );
});

test("cached artist lookups read only what Aurral already stored", async () => {
  let requests = 0;
  await withMetadataServer(
    (_request, response) => {
      requests += 1;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ id: "artist-x", artistname: "Artist" }));
    },
    async (url) => {
      assert.equal(await getCachedArtistByMbid("artist-x"), null);

      const past = Date.now() - 1000;
      const later = Date.now() + 60_000;
      await dbOps.setMetadataResponseAsync(`${url}/v1/artist/artist-x:{}`, {
        value: { id: "artist-x", name: "Artist", overview: "A biography." },
        freshUntil: past,
        staleUntil: later,
      });
      assert.equal((await getCachedArtistByMbid("artist-x"))?.overview, "A biography.");

      dbOps.clearMetadataResponses();
      const readStored = dbOps.getMetadataResponsesAsync;
      const evictDuringRead = vi
        .spyOn(dbOps, "getMetadataResponsesAsync")
        .mockImplementation(async (cacheKeys) => {
          clearMetadataProviderCaches();
          return readStored(cacheKeys);
        });
      try {
        const artists = await getCachedArtistsByMbid(["artist-x"]);
        assert.equal(artists.get("artist-x")?.overview, "A biography.");
      } finally {
        evictDuringRead.mockRestore();
      }
      assert.equal(requests, 0);
    },
  );
});

test("entity metadata is shared with other processes until the cache is cleared", async () => {
  let requests = 0;
  await withMetadataServer(
    (_request, response) => {
      requests += 1;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ id: "persisted-album", title: "Persisted Album" }));
    },
    async () => {
      assert.equal((await getAlbumByMbid("persisted-album")).title, "Persisted Album");
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          ...OFFLINE_CHILD_ARGS,
          "--input-type=module",
          "-e",
          `
        const { getAlbumByMbid } = await import("./backend/services/providers/metadataProvider.ts");
        const album = await getAlbumByMbid("persisted-album");
        console.log(JSON.stringify({ title: album.title }));
        process.exit(0);
      `,
        ],
        { cwd: process.cwd(), env: { ...process.env }, timeout: 10000 },
      );
      assert.equal(
        JSON.parse(requireFixture(stdout.trim().split("\n").at(-1))).title,
        "Persisted Album",
      );
      assert.equal(requests, 1);

      clearMetadataProviderCaches();
      await getAlbumByMbid("persisted-album");
      assert.equal(requests, 2);
    },
  );
});

test("metadata past its stale window is removed from storage", async () => {
  await withMetadataServer(
    (request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url?.startsWith("/v1/search/artist")) {
        response.end(JSON.stringify({ artists: [] }));
        return;
      }
      response.end(
        JSON.stringify({ id: requireFixture(request.url).split("/").at(-1), title: "Album" }),
      );
    },
    async () => {
      await promisify(execFile)(
        process.execPath,
        [
          ...OFFLINE_CHILD_ARGS,
          "--input-type=module",
          "-e",
          `
        const day = 24 * 60 * 60 * 1000;
        const realNow = Date.now;
        let elapsed = 0;
        Date.now = () => realNow() - 40 * day + elapsed;
        const { getAlbumByMbid, searchArtists } = await import("./backend/services/providers/metadataProvider.ts");
        await getAlbumByMbid("expiring-album");
        await searchArtists("expiring search", { limit: 10 });
        elapsed = 38 * day;
        await getAlbumByMbid("current-album");
        process.exit(0);
      `,
        ],
        { cwd: process.cwd(), env: { ...process.env }, timeout: 10000 },
      );

      const keys = db
        .prepare<
          unknown[],
          { cache_key: import("../backend/db/rows.ts").MetadataResponseCacheRow["cache_key"] }
        >("SELECT cache_key FROM metadata_response_cache")
        .all()
        .map((row) => row.cache_key);
      assert.equal(keys.length, 1);
      assert.match(requireFixture(keys[0]), /\/album\/current-album:/);
    },
  );
});

test("artist album refreshes can bypass the long-lived metadata cache", async () => {
  let requests = 0;
  const artistMbid = "11111111-1111-4111-8111-111111111111";
  const releaseMbid = "22222222-2222-4222-8222-222222222222";
  await withMetadataServer(
    (_request, response) => {
      requests += 1;
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          id: artistMbid,
          name: "Calendar Artist",
          albums: [
            {
              id: releaseMbid,
              title: requests === 1 ? "Cached Release" : "Current Release",
              type: "Album",
              releaseStatuses: ["Official"],
              firstReleaseDate: "2025-05-01",
              listeners: 1000,
            },
          ],
        }),
      );
    },
    async () => {
      const first = await listArtistAlbums(artistMbid);
      const cached = await listArtistAlbums(artistMbid);
      const refreshed = await listArtistAlbums(artistMbid, { forceRefresh: true });

      assert.equal(first[0]?.title, "Cached Release");
      assert.equal(first[0]?.firstReleaseDate, "2025-05-01");
      assert.equal(cached[0]?.title, "Cached Release");
      assert.equal(refreshed[0]?.title, "Current Release");
      assert.equal(requests, 2);
    },
  );
});

test("an artist's album list comes from one artist file without per-album hydration", async () => {
  const requested: string[] = [];
  await withMetadataServer(
    (request, response) => {
      requested.push(request.url || "");
      const id = requireFixture(request.url).split("/").at(-1);
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          id,
          name: "List Artist",
          albums: [
            {
              id: "out",
              title: "Out",
              type: "Album",
              firstReleaseDate: "2000-01-01",
              listeners: 4000,
              cover: "https://coverartarchive.org/release/r/1-1200.jpg",
            },
            {
              id: "soon",
              title: "Soon",
              type: "Album",
              firstReleaseDate: "2999-01-01",
              listeners: 0,
            },
          ],
        }),
      );
    },
    async () => {
      const albums = await listArtistAlbums("list-artist");
      assert.deepEqual(
        albums.map((album) => [album.id, album.firstReleaseDate, album.listeners]),
        [
          ["out", "2000-01-01", 4000],
          ["soon", "2999-01-01", 0],
        ],
      );
      assert.deepEqual(requested, ["/v1/artist/list-artist"]);
    },
  );
});

test("missing artist and album MBIDs fill gaps straight from MusicBrainz", async () => {
  const missingArtistMbid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const missingAlbumMbid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  let providerRequests = 0;
  const providerGet = http.get.bind(http);
  const mbPaths: string[] = [];
  const get = vi.spyOn(http, "get").mockImplementation(async (url, options) => {
    if (!url.startsWith("https://musicbrainz.org/")) return providerGet(url, options);
    const pathname = new URL(url).pathname;
    mbPaths.push(pathname);
    if (pathname === `/ws/2/artist/${missingArtistMbid}`) {
      return {
        status: 200,
        statusText: "OK",
        headers: {},
        data: {
          id: missingArtistMbid,
          name: "Brand New Artist",
          "sort-name": "Brand New Artist",
          type: "Group",
          genres: [{ name: "shoegaze", count: 5 }],
          aliases: [{ name: "BNA" }],
          relations: [{ type: "deezer", url: { resource: "https://www.deezer.com/artist/123" } }],
          "release-groups": [
            {
              id: missingAlbumMbid,
              title: "Debut LP",
              "primary-type": "Album",
              "first-release-date": "2026-11-21",
            },
          ],
        },
      };
    }
    if (pathname === `/ws/2/release-group/${missingAlbumMbid}`) {
      return {
        status: 200,
        statusText: "OK",
        headers: {},
        data: {
          id: missingAlbumMbid,
          title: "Debut LP",
          "primary-type": "Album",
          "first-release-date": "2026-11-21",
          "artist-credit": [
            {
              name: "Brand New Artist",
              artist: { id: missingArtistMbid, name: "Brand New Artist" },
            },
          ],
        },
      };
    }
    return { status: 200, statusText: "OK", headers: {}, data: { releases: [] } };
  });

  try {
    await withMetadataServer(
      (_request, response) => {
        providerRequests += 1;
        response.statusCode = 404;
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ error: "Not found" }));
      },
      async () => {
        const artist = await getArtistByMbid(missingArtistMbid);
        assert.equal(artist.name, "Brand New Artist");
        assert.deepEqual(artist.genres, ["Shoegaze"]);
        assert.equal(artist.albums[0]?.id, missingAlbumMbid);

        const album = await getAlbumByMbid(missingAlbumMbid);
        assert.equal(album.title, "Debut LP");
        assert.equal(album.artistId, missingArtistMbid);

        assert.equal((await getArtistByMbid(missingArtistMbid)).name, "Brand New Artist");
        assert.equal((await getAlbumByMbid(missingAlbumMbid)).title, "Debut LP");
        assert.equal(providerRequests, 2);
        assert.deepEqual(mbPaths, [
          `/ws/2/artist/${missingArtistMbid}`,
          `/ws/2/release-group/${missingAlbumMbid}`,
        ]);
      },
    );
  } finally {
    get.mockRestore();
  }
});

test("missing entity metadata is negatively cached for repeated lookups", async () => {
  let requests = 0;
  await withMetadataServer(
    (_request, response) => {
      requests += 1;
      response.statusCode = 404;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ error: "Album not found" }));
    },
    async () => {
      await assert.rejects(
        () => getAlbumByMbid("missing-album"),
        (error) => asAppError(error)?.response?.status === 404,
      );
      await assert.rejects(
        () => getAlbumByMbid("missing-album"),
        (error) => asAppError(error)?.response?.status === 404,
      );
      assert.equal(requests, 1);
    },
  );
});

test("forced refreshes serve stale album metadata when the provider fails", async () => {
  let requests = 0;
  await withMetadataServer(
    (_request, response) => {
      requests += 1;
      if (requests === 1) {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ id: "stale-album", title: "Last Good Album" }));
        return;
      }
      response.statusCode = 504;
      response.end("timed out");
    },
    async () => {
      assert.equal((await getAlbumByMbid("stale-album")).title, "Last Good Album");
      assert.equal(
        (await getAlbumByMbid("stale-album", { forceRefresh: true })).title,
        "Last Good Album",
      );
      assert.equal(requests, 3);
    },
  );
});

test("search metadata coalesces concurrent misses and shares fresh cache entries", async () => {
  let requests = 0;
  const requestStarted = Promise.withResolvers<void>();
  const responseReleased = Promise.withResolvers<void>();
  await withMetadataServer(
    (_request, response) => {
      response.setHeader("content-type", "application/json");
      const requestNumber = ++requests;
      requestStarted.resolve();
      void responseReleased.promise.then(() => {
        response.end(
          JSON.stringify({ artists: [{ id: `artist-${requestNumber}`, name: "Artist" }] }),
        );
      });
    },
    async () => {
      const firstRequest = searchArtists("artist", { limit: 10 });
      await requestStarted.promise;
      const secondRequest = searchArtists("artist", { limit: 10 });
      responseReleased.resolve();
      const [first, second] = await Promise.all([firstRequest, secondRequest]);
      assert.equal(first.items[0]?.id, "artist-1");
      assert.equal(second.items[0]?.id, "artist-1");
      assert.equal(requests, 1);
    },
  );
});

test("search pages come out of one full answer", async () => {
  const limits: string[] = [];
  const rows = Array.from({ length: 30 }, (_value, index) => ({
    id: `id-${index}`,
    name: `Name ${index}`,
    title: `Name ${index}`,
  }));
  await withMetadataServer(
    (request, response) => {
      const url = new URL(request.url || "/", "http://provider.test");
      limits.push(`${url.pathname} ${url.searchParams.get("limit")}`);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ artists: rows, albums: rows }));
    },
    async () => {
      await runInRequestContext(async () => {
        for (const search of [
          (offset: number) => searchArtists("name", { limit: 24, offset }),
          (offset: number) => searchAlbums("name", { limit: 24, offset, sort: "titleAsc" }),
        ]) {
          const first = await search(0);
          const second = await search(24);
          assert.deepEqual([first.count, first.items.length, second.items.length], [30, 24, 6]);
        }
      });
      assert.deepEqual(limits, ["/v1/search/artist 50", "/v1/search/album 50"]);
    },
  );
});

test("album search shows no results when its MusicBrainz fallback is down", async () => {
  const providerGet = http.get.bind(http);
  vi.spyOn(http, "get").mockImplementation(async (url, options) => {
    if (url.startsWith("https://musicbrainz.org/")) throw new Error("MusicBrainz unavailable");
    return providerGet(url, options);
  });
  await withMetadataServer(
    (_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ albums: [] }));
    },
    async () => {
      const result = await runInRequestContext(() => searchAlbums("Missing Album"));
      assert.deepEqual(result.items, []);
    },
  );
});

test("an album search AurralBrainz answers empty asks MusicBrainz once, unless MusicBrainz failed", async () => {
  const providerGet = http.get.bind(http);
  let asked = 0;
  vi.spyOn(http, "get").mockImplementation(async (url, options) => {
    if (!url.startsWith("https://musicbrainz.org/")) return providerGet(url, options);
    asked += 1;
    if (asked === 1) throw new Error("MusicBrainz unavailable");
    return {
      status: 200,
      statusText: "OK",
      headers: {},
      data: { "release-groups": [{ id: "fallback-album", title: "Missing Album" }] },
    };
  });
  await withMetadataServer(
    (_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ albums: [] }));
    },
    async () => {
      const titles = [];
      for (let search = 0; search < 3; search += 1) {
        const result = await runInRequestContext(() => searchAlbums("Missing Album"));
        titles.push(result.items.map((item) => item.title));
      }
      assert.deepEqual(titles, [[], ["Missing Album"], ["Missing Album"]]);
      assert.equal(asked, 2);
    },
  );
});

test("an ID lookup asks for 100 keys at a time, and a Deezer album resolves by its ID alone", async () => {
  const linked = { recordingId: null, albumId: "linked-album", artistId: "linked-artist" };
  const asked: string[][] = [];
  await withMetadataServer(
    (request, response) => {
      const keys = new URL(request.url ?? "", "http://metadata").searchParams
        .get("keys")!
        .split(",");
      asked.push(keys);
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          ids: Object.fromEntries(
            keys.filter((key) => key.startsWith("deezer-album:")).map((key) => [key, linked]),
          ),
        }),
      );
    },
    async () => {
      const isrcs = Array.from({ length: 150 }, (_, index) => `isrc:GBAYE06${10000 + index}`);
      const found = await metadataProvider.lookupIds([...isrcs, "deezer-album:1", ...isrcs]);
      assert.deepEqual(
        asked.map((keys) => keys.length),
        [100, 51],
      );
      assert.deepEqual(
        [...found],
        [
          [
            "deezer-album:1",
            { trackMbid: null, albumMbid: "linked-album", artistMbid: "linked-artist" },
          ],
        ],
      );

      dbOps.setDeezerMbidCache("dz:302127", "old-provider-guess");
      dbOps.setDeezerMbidCache("aa:linked artist\0linked album", "old-title-guess");
      assert.equal(
        await resolveDeezerAlbumToMbid("Linked Artist", "Linked Album", 302127),
        "linked-album",
      );
      assert.equal(await resolveDeezerAlbumToMbid("", "", 302127), "linked-album");
      assert.deepEqual(asked.slice(2), [["deezer-album:302127"]]);
      assert.equal(dbOps.getDeezerMbidCache("dz:302127"), "linked-album");
    },
  );
});

test("a failed ID batch keeps the IDs from completed batches", async (t) => {
  const asked: number[] = [];
  const lookup = vi.spyOn(http, "get").mockImplementation(async (url, options) => {
    assert.equal(new URL(url).pathname, "/v1/ids");
    const keys = String(options?.query?.keys).split(",");
    asked.push(keys.length);
    if (keys.length < 100) {
      throw new HttpError(
        "ID lookup refused",
        { method: "GET", url },
        { response: { status: 403, statusText: "Forbidden", headers: {}, data: {} } },
      );
    }
    return {
      status: 200,
      statusText: "OK",
      headers: {},
      data: { ids: { "deezer-album:2": { albumId: "linked-album" } } },
    };
  });
  t.onTestFinished(() => {
    lookup.mockRestore();
    clearMetadataProviderCaches();
  });
  const isrcs = Array.from({ length: 100 }, (_, index) => `isrc:USCAE06${10000 + index}`);
  const partial = await metadataProvider.lookupIds([...isrcs, "deezer-album:2"]);
  assert.equal(partial.get("deezer-album:2")?.albumMbid, "linked-album");
  assert.deepEqual(asked, [100, 1]);
});

test("an album that leaves out an artist takes it when the artist's album list names the album", async () => {
  const albumId = "11111111-2222-4222-8222-333333333333";
  const lead = { id: "lead-artist", name: "Lead Artist" };
  const guest = {
    id: "guest-artist",
    name: "Guest Artist",
    albums: [{ id: albumId, title: "Joint Album", type: "Album" }],
  };
  const stranger = { id: "stranger-artist", name: "Stranger Artist", albums: [] };
  const requested: string[] = [];
  await withMetadataServer(
    (request, response) => {
      const pathname = new URL(request.url ?? "/", "http://metadata").pathname;
      requested.push(pathname);
      response.setHeader("content-type", "application/json");
      if (pathname === `/v1/album/${albumId}`) {
        response.end(
          JSON.stringify({
            id: albumId,
            title: "Joint Album",
            artistId: lead.id,
            artists: [lead],
            releases: [],
          }),
        );
        return;
      }
      if (pathname === `/v1/artist/${guest.id}`) {
        response.end(JSON.stringify(guest));
        return;
      }
      if (pathname === `/v1/artist/${stranger.id}`) {
        response.end(JSON.stringify(stranger));
        return;
      }
      response.writeHead(404);
      response.end(JSON.stringify({ error: "not found" }));
    },
    async () => {
      const listed = await getAlbumByMbid(albumId, { artistMbid: guest.id });
      assert.equal(listed.artistId, lead.id);
      assert.deepEqual(
        listed.artists.map((artist) => artist.id),
        [lead.id, guest.id],
      );

      const unlisted = await getAlbumByMbid(albumId, { artistMbid: stranger.id });
      assert.deepEqual(
        unlisted.artists.map((artist) => artist.id),
        [lead.id],
      );

      const alreadyCredited = await getAlbumByMbid(albumId, { artistMbid: lead.id });
      assert.deepEqual(
        alreadyCredited.artists.map((artist) => artist.id),
        [lead.id],
      );
      assert.equal(requested.includes(`/v1/artist/${lead.id}`), false);
    },
  );
});
