import assert from "node:assert/strict";
import { afterAll, beforeEach, test } from "vite-plus/test";
import {
  cleanupIsolatedState,
  createMockHttpServer,
  resetDatabase,
  setupIsolatedBackend,
} from "./helpers/backendTestHarness.ts";

const artistMbid = "a74b1b7f-71a5-4011-9441-d0b5e4122711";
const albumMbid = "b1392450-e666-3926-a536-22c65f834433";
const recordingMbid = "c2345678-1234-4234-8234-1234567890ab";

const idReplies = new Map<
  string,
  { recordingId?: string | null; albumId?: string | null; artistId?: string | null }
>();
const requestedPaths: string[] = [];

const providerServer = await createMockHttpServer((request, response) => {
  const url = new URL(request.url || "/", "http://localhost");
  requestedPaths.push(`${url.pathname}${url.search}`);
  if (url.pathname === "/v1/ids") {
    const keys = (url.searchParams.get("keys") || "").split(",").filter(Boolean);
    const ids: Record<string, unknown> = {};
    for (const key of keys) {
      const hit = idReplies.get(key);
      if (hit) ids[key] = hit;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ids }));
    return;
  }
  if (url.pathname === `/v1/artist/${artistMbid}`) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ id: artistMbid, name: "Radiohead", albums: [] }));
    return;
  }
  if (url.pathname === `/v1/album/${albumMbid}`) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        id: albumMbid,
        title: "OK Computer",
        artistId: artistMbid,
        artists: [{ id: artistMbid, name: "Radiohead" }],
        releases: [
          {
            id: "d1392450-e666-3926-a536-22c65f834433",
            status: "Official",
            tracks: [
              {
                id: "e1392450-e666-3926-a536-22c65f834433",
                recordingId: recordingMbid,
                title: "Let Down",
                trackPosition: 5,
                mediumNumber: 1,
                durationMs: 299000,
              },
            ],
          },
        ],
      }),
    );
    return;
  }
  response.writeHead(404);
  response.end();
});
process.env.METADATA_BASE_URL = providerServer.url;

const [state, { db }, { resolveStreamingLink }, { clearMetadataProviderCaches }] =
  await setupIsolatedBackend(
    "streaming-links-ids",
    () => import("../backend/config/db-sqlite.ts"),
    () => import("../backend/services/streamingLinks.ts"),
    () => import("../backend/services/providers/metadataProvider.ts"),
  );

const originalFetch = globalThis.fetch;

beforeEach(() => {
  resetDatabase(db);
  clearMetadataProviderCaches();
  idReplies.clear();
  requestedPaths.length = 0;
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await providerServer.close();
  await cleanupIsolatedState(state);
});

test("resolves Spotify album, Bandcamp artist, and YouTube track links via v1/ids without scraping", async () => {
  idReplies.set("spotify-album:6dVIqQ8qmQ5GBnJ9shOYGE", {
    albumId: albumMbid,
    artistId: artistMbid,
  });
  idReplies.set("bandcamp-artist:radiohead", {
    artistId: artistMbid,
  });
  idReplies.set("youtube-track:dQw4w9WgXcQ", {
    recordingId: recordingMbid,
    albumId: albumMbid,
    artistId: artistMbid,
  });

  const externalCalls: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(providerServer.url)) {
      externalCalls.push(url);
      throw new Error(`Unexpected external fetch: ${url}`);
    }
    return originalFetch(input, init);
  };

  const album = await resolveStreamingLink("https://open.spotify.com/album/6dVIqQ8qmQ5GBnJ9shOYGE");
  assert.deepEqual(album, {
    kind: "album",
    artist: { name: "Radiohead", mbid: artistMbid },
    album: { title: "OK Computer", mbid: albumMbid },
    track: null,
    source: "spotify",
  });

  const artist = await resolveStreamingLink("https://radiohead.bandcamp.com/");
  assert.deepEqual(artist, {
    kind: "artist",
    artist: { name: "Radiohead", mbid: artistMbid },
    album: null,
    track: null,
    source: "bandcamp",
  });

  const track = await resolveStreamingLink("https://music.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.deepEqual(track, {
    kind: "track",
    artist: { name: "Radiohead", mbid: artistMbid },
    album: { title: "OK Computer", mbid: albumMbid },
    track: { title: "Let Down", mbid: recordingMbid },
    source: "youtubeMusic",
  });

  assert.deepEqual(externalCalls, []);
});

test("falls back to Bandcamp HTML metadata when v1/ids has no match", async () => {
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(providerServer.url)) return originalFetch(input, init);
    if (url === "https://indieband.bandcamp.com/album/first-record") {
      return new Response(`<meta property="og:title" content="First Record, by Indie Band">`, {
        headers: { "content-type": "text/html" },
      });
    }
    return new Response("not found", { status: 404 });
  };

  const result = await resolveStreamingLink("https://indieband.bandcamp.com/album/first-record");
  assert.equal(result.kind, "album");
  assert.equal(result.artist.name, "Indie Band");
  assert.equal(result.album?.title, "First Record");
  assert.equal(result.source, "bandcamp");
});
