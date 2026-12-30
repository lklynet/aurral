import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, test, vi } from "vite-plus/test";
import {
  cleanupIsolatedState,
  listeningAddress,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { listen } from "../helpers/honoApp.ts";
import { DESKTOP_ORIGIN } from "../../lib/desktop.ts";
import type { AppEnv } from "../../backend/middleware/requestUser.ts";

const [
  state,
  { app },
  { dbOps, userOps },
  { createSession },
  { getDownloadClient },
  youtube,
  libraryStore,
  { noCache },
  { corsHeaders, securityHeaders },
] = await setupIsolatedBackend(
  "security-headers-responses",
  () => import("../../backend/app.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/config/session-helpers.ts"),
  () => import("../../backend/services/download/downloadClientSettings.ts"),
  () => import("../../backend/services/apiClients/youtube.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/middleware/cacheHeaders.ts"),
  () => import("../../backend/middleware/security.ts"),
);

dbOps.updateSettings({ onboardingComplete: true });

const server = await listen(app);
const baseUrl = `http://127.0.0.1:${listeningAddress(server).port}`;
const rawRouteServer = await listen(
  new Hono<AppEnv>()
    .use(corsHeaders)
    .use(securityHeaders)
    .get("/api/raw-206", noCache, () => {
      return new Response("hello", {
        status: 206,
        headers: { "Content-Type": "audio/mpeg", "Content-Range": "bytes 0-4/5" },
      });
    }),
);
const rawRouteBaseUrl = `http://127.0.0.1:${listeningAddress(rawRouteServer).port}`;
const realFetch = globalThis.fetch;

afterAll(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => rawRouteServer.close(() => resolve()));
  await cleanupIsolatedState(state);
});

function assertSecurityHeaders(
  headers: Headers,
  label: string,
  {
    expectDesktopOrigin = false,
    expectedCorp,
  }: { expectDesktopOrigin?: boolean; expectedCorp: string },
) {
  if (expectDesktopOrigin) {
    assert.equal(
      headers.get("access-control-allow-origin"),
      DESKTOP_ORIGIN,
      `${label}: missing ACAO`,
    );
    assert.match(
      headers.get("access-control-expose-headers") ?? "",
      /X-Aurral-Loudness/,
      `${label}: missing expose-headers`,
    );
  }
  assert.match(headers.get("vary") ?? "", /Origin/, `${label}: missing Vary: Origin`);
  assert.equal(headers.get("x-content-type-options"), "nosniff", `${label}: missing nosniff`);
  assert.ok(headers.get("content-security-policy"), `${label}: missing CSP`);
  assert.equal(
    headers.get("cross-origin-resource-policy"),
    expectedCorp,
    `${label}: unexpected CORP`,
  );
}

test("security/CORS middleware preserves all headers on a raw Response with desktop Origin", async () => {
  const res = await realFetch(`${rawRouteBaseUrl}/api/raw-206`, {
    headers: { Origin: DESKTOP_ORIGIN },
  });
  assert.equal(res.status, 206);
  assertSecurityHeaders(res.headers, "raw 206 with desktop Origin", {
    expectDesktopOrigin: true,
    expectedCorp: "same-origin",
  });
  assert.equal(res.headers.get("cache-control"), "no-cache, no-store, must-revalidate");
  assert.equal(await res.text(), "hello");
});

test("full app preserves security, CORS, and noCache headers across raw Response previews (200/206/416/HEAD/204) and RESPONSE_ALREADY_SENT", async () => {
  const audio = Buffer.alloc(64, 0x42);
  const client = getDownloadClient("ytdlp");
  vi.spyOn(client, "isEnabled").mockReturnValue(true);
  vi.spyOn(client, "isConfigured").mockReturnValue(true);
  vi.spyOn(client, "previewAudio").mockResolvedValue({
    info: { id: "secTest1234", ext: "mp3" },
    filesize: audio.length,
    httpHeaders: {},
    url: "https://audio.googlevideo.com/preview-sec",
  });
  vi.spyOn(youtube, "prefetchYoutubeSongSearch").mockResolvedValue([
    {
      id: "secTest1234",
      title: "I Caught Fire",
      artists: ["The Used"],
      album: "In Love and Death",
      durationSec: 205,
      cover: null,
    },
  ]);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes(".googlevideo.com")) {
      return new Response(new Uint8Array(audio), {
        status: 206,
        headers: { "Content-Range": `bytes 0-${audio.length - 1}/${audio.length}` },
      });
    }
    return realFetch(input, init);
  });

  const baseQuery = "artistName=The%20Used&trackName=I%20Caught%20Fire&durationMs=205000";
  const cases: Array<{
    label: string;
    url: string;
    method?: string;
    headers?: Record<string, string>;
    expectedStatus: number;
  }> = [
    {
      label: "204 prepare=resolve",
      url: `${baseUrl}/api/previews?${baseQuery}&prepare=resolve`,
      expectedStatus: 204,
    },
    {
      label: "204 prepare=buffer",
      url: `${baseUrl}/api/previews?${baseQuery}&prepare=buffer`,
      expectedStatus: 204,
    },
    {
      label: "200 GET full",
      url: `${baseUrl}/api/previews?${baseQuery}`,
      expectedStatus: 200,
    },
    {
      label: "206 GET range",
      url: `${baseUrl}/api/previews?${baseQuery}`,
      headers: { Range: "bytes=0-15" },
      expectedStatus: 206,
    },
    {
      label: "416 GET unsatisfiable range",
      url: `${baseUrl}/api/previews?${baseQuery}`,
      headers: { Range: "bytes=99999-" },
      expectedStatus: 416,
    },
    {
      label: "200 HEAD",
      url: `${baseUrl}/api/previews?${baseQuery}`,
      method: "HEAD",
      expectedStatus: 200,
    },
    {
      label: "206 HEAD range",
      url: `${baseUrl}/api/previews?${baseQuery}`,
      method: "HEAD",
      headers: { Range: "bytes=0-15" },
      expectedStatus: 206,
    },
  ];

  // Open install (no users -> applyAuth does not touch c.res).
  for (const item of cases) {
    const res = await realFetch(item.url, {
      method: item.method ?? "GET",
      headers: item.headers,
    });
    assert.equal(res.status, item.expectedStatus, `open ${item.label}: unexpected status`);
    assertSecurityHeaders(res.headers, `open ${item.label}`, {
      expectDesktopOrigin: false,
      expectedCorp: "same-origin",
    });
    assert.equal(
      res.headers.get("cache-control"),
      "no-cache, no-store, must-revalidate",
      `open ${item.label}: missing noCache header`,
    );
    await res.arrayBuffer();
  }

  // Signed-in desktop client (Origin: aurral://app) on raw Response preview + RESPONSE_ALREADY_SENT.
  const user = userOps.createUser("preview-user", "hash", "admin");
  assert.ok(user);
  const session = createSession(user.id, "127.0.0.1", "test");

  for (const item of cases) {
    const res = await realFetch(item.url, {
      method: item.method ?? "GET",
      headers: {
        Origin: DESKTOP_ORIGIN,
        Authorization: `Bearer ${session.token}`,
        ...item.headers,
      },
    });
    assert.equal(res.status, item.expectedStatus, `desktop ${item.label}: unexpected status`);
    assertSecurityHeaders(res.headers, `desktop ${item.label}`, {
      expectDesktopOrigin: true,
      expectedCorp: "cross-origin",
    });
    assert.equal(
      res.headers.get("cache-control"),
      "no-cache, no-store, must-revalidate",
      `desktop ${item.label}: missing noCache header`,
    );
    await res.arrayBuffer();
  }

  // RESPONSE_ALREADY_SENT path (sendViaNode) with desktop Origin.
  const audioDir = path.join(state.baseDir, "owned-preview");
  await fs.mkdir(audioDir, { recursive: true });
  const audioPath = path.join(audioDir, "owned.mp3");
  await fs.writeFile(audioPath, Buffer.alloc(128, 0x55));

  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "sec-owned-artist",
    name: "Owned Security Artist",
  });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: "sec-owned-album",
    artistId: artist.id,
    title: "Owned Security Album",
  });
  const track = libraryStore.upsertLibraryTrack({
    identityKey: "sec-owned-track",
    title: "Owned Track",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: album.id,
    trackId: track.id,
    trackNumber: 1,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "aurral",
    path: audioPath,
    available: true,
    size: 128,
    mtimeMs: Date.now(),
  });

  const sentRes = await realFetch(
    `${baseUrl}/api/previews?artistName=Owned%20Security%20Artist&trackName=Owned%20Track`,
    {
      headers: {
        Origin: DESKTOP_ORIGIN,
        Authorization: `Bearer ${session.token}`,
        Range: "bytes=0-31",
      },
    },
  );
  assert.equal(sentRes.status, 206);
  assertSecurityHeaders(sentRes.headers, "sendViaNode 206", {
    expectDesktopOrigin: true,
    expectedCorp: "cross-origin",
  });
  assert.equal(sentRes.headers.get("cache-control"), "no-cache, no-store, must-revalidate");
  assert.equal((await sentRes.arrayBuffer()).byteLength, 32);
});
