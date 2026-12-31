import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import * as v from "valibot";
import { createTrackedJob, isStepFrom, trackedJob, usenetCandidate } from "./fixtures.ts";

import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  createMockHttpServer,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";
import { brainzmashGroup, serveGroups } from "../helpers/releaseFixture.ts";
import { OTHER_VERSION_LABELS, SAME_VERSION_LABELS } from "../track-matching/version-labels.ts";
import { requireFixture } from "../playlists/fixtures.ts";

const [
  isolatedState,
  { prowlarrClient },
  { http },
  { downloadTracker },
  { albumOf, processSourcePipelinePayload, resolveTrack },
  { usenetSource, tidarrSource },
  { nzbgetClient },
  { SabnzbdClient, sabnzbdClient },
  { TidarrClient },
  { getEnabledDownloadSources },
  { getDownloadClient },
  { logger },
  { newznabQueryText, rankUsenetReleases, selectRankedUsenetCandidates },
  { dbOps },
  { db },
] = await setupIsolatedBackend(
  "usenet-integration",
  () => import("../../backend/services/prowlarrClient.ts"),
  () => import("../../lib/http.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/download/sourcePipeline.ts"),
  () => import("../../backend/services/usenetSource.ts"),
  () => import("../../backend/services/nzbgetClient.ts"),
  () => import("../../backend/services/sabnzbdClient.ts"),
  () => import("../../backend/services/tidarrClient.ts"),
  () => import("../../backend/services/downloadSourceService.ts"),
  () => import("../../backend/services/download/downloadClientSettings.ts"),
  () => import("../../backend/services/logger.ts"),
  () => import("../../backend/services/downloadJobs/usenetReleaseSearch.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/config/db-sqlite.ts"),
);

beforeEach(() => {
  resetDatabase(db);
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

test("Prowlarr client lists enabled Usenet indexers and searches audio releases", async () => {
  const requests: (string | undefined)[] = [];
  const server = await createMockHttpServer((req, res) => {
    requests.push(req.url);
    assert.equal(req.headers["x-api-key"], "prowlarr-key");
    const url = new URL(req.url || "/", "http://mock");
    if (url.pathname === "/api/v1/system/status") {
      sendJson(res, 200, { appName: "Prowlarr", version: "2.0.0" });
      return;
    }
    if (url.pathname === "/api/v1/indexer") {
      sendJson(res, 200, [
        {
          id: 1,
          name: "Music One",
          enable: true,
          protocol: "usenet",
          supportsSearch: true,
          priority: 5,
          fields: [{ name: "baseUrl", value: "https://nzb.example" }, { name: "apiPath" }],
          capabilities: { categories: [{ id: 3010 }] },
        },
        {
          id: 2,
          name: "Disabled In Aurral",
          enable: true,
          protocol: "usenet",
          supportsSearch: true,
          priority: 10,
          capabilities: { categories: [{ id: 3000 }] },
        },
        {
          id: 5,
          name: "Tidarr",
          enable: true,
          protocol: "usenet",
          supportsSearch: true,
          priority: 1,
          fields: [
            { name: "baseUrl", value: "http://tidarr:8484" },
            { name: "apiPath", value: "/api/lidarr" },
          ],
          capabilities: { categories: [{ id: 3000 }] },
        },
        {
          id: 3,
          name: "Torrent",
          enable: true,
          protocol: "torrent",
          supportsSearch: true,
          priority: 1,
          capabilities: { categories: [{ id: 3000 }] },
        },
        {
          id: 4,
          name: "Music Two",
          enable: true,
          protocol: "usenet",
          supportsSearch: true,
          priority: 6,
          capabilities: { categories: [{ id: 3010 }] },
        },
      ]);
      return;
    }
    if (url.pathname === "/api/v1/search") {
      assert.equal(url.searchParams.get("type"), "search");
      assert.deepEqual(url.searchParams.getAll("indexerIds"), ["1", "4"]);
      assert.deepEqual(url.searchParams.getAll("categories"), ["3000"]);
      sendJson(res, 200, [
        {
          id: 99,
          guid: "release-guid",
          title: "Artist - Album (2024) FLAC",
          indexerId: 1,
          indexer: "Music One",
          protocol: "usenet",
          size: 123456789,
          downloadUrl: "/api/v1/indexer/1/download?link=abc",
          categories: [{ id: 3010 }],
          publishDate: "2024-01-01T00:00:00Z",
        },
      ]);
      return;
    }
    sendJson(res, 404, {});
  });

  try {
    dbOps.updateSettings({
      integrations: {
        prowlarr: {
          enabled: true,
          url: server.url,
          apiKey: "prowlarr-key",
          categories: [3000],
          maxResults: 50,
          indexers: {
            2: { enabled: false, priority: 10 },
          },
        },
      },
    });

    const status = await prowlarrClient.testConnection({ force: true });
    assert.equal(status.ok, true);
    assert.equal(status.usenetIndexerCount, 3);
    assert.equal(status.enabledUsenetIndexerCount, 2);
    assert.deepEqual(
      status.indexers?.filter((entry) => entry.protocol === "torrent").map((entry) => entry.id),
      [3],
    );

    const indexers = await prowlarrClient.getEnabledUsenetIndexers();
    assert.deepEqual(
      indexers.map((entry) => entry.id),
      [1, 4],
    );

    const releases = await prowlarrClient.search("Artist Album");
    assert.equal(releases.length, 1);
    assert.equal(releases[0]?.guid, "release-guid");
    assert.equal(releases[0]?.downloadUrl, `${server.url}/api/v1/indexer/1/download?link=abc`);
    assert.ok(requests.some((entry) => entry?.startsWith("/api/v1/search")));
  } finally {
    await server.close();
  }
});

function useProwlarr(url: string) {
  dbOps.updateSettings({
    integrations: { prowlarr: { enabled: true, url, apiKey: "prowlarr-key" } },
  });
}

test("Prowlarr searches wait longer than other Prowlarr calls", async (t) => {
  t.onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const timeouts = new Map<string, number | undefined>();
  const originalRequest = http.request.bind(http);
  vi.spyOn(http, "request").mockImplementation((url, options) => {
    timeouts.set(new URL(url).pathname, options?.timeoutMs);
    return originalRequest(url, options);
  });
  const server = await createMockHttpServer((req, res) => {
    const url = new URL(req.url || "/", "http://mock");
    if (url.pathname === "/api/v1/system/status") {
      return sendJson(res, 200, { appName: "Prowlarr", version: "2.0.0" });
    }
    if (url.pathname === "/api/v1/indexer") {
      return sendJson(res, 200, [
        {
          id: 1,
          name: "Torrents",
          enable: true,
          protocol: "torrent",
          supportsSearch: true,
          capabilities: { categories: [{ id: 3000 }] },
        },
      ]);
    }
    if (url.pathname === "/api/v1/search") return sendJson(res, 200, []);
    sendJson(res, 404, {});
  });
  try {
    useProwlarr(server.url);
    await prowlarrClient.testConnection({ force: true });
    await prowlarrClient.search("Artist Album", { protocol: "torrent" });
    assert.equal(timeouts.get("/api/v1/system/status"), 45000);
    assert.equal(timeouts.get("/api/v1/indexer"), 45000);
    assert.equal(timeouts.get("/api/v1/search"), 120_000);
  } finally {
    await server.close();
  }
});

test("Prowlarr search skips a release Aurral can't read and keeps the rest", async () => {
  const server = await createMockHttpServer((req, res) => {
    const url = new URL(req.url || "/", "http://mock");
    if (url.pathname === "/api/v1/indexer") {
      sendJson(res, 200, [{ id: 1, name: "Music", enable: true, protocol: "usenet" }]);
      return;
    }
    sendJson(res, 200, [
      {
        guid: "bad",
        title: "Artist - Album MP3",
        size: "big",
        protocol: "usenet",
        downloadUrl: "/1",
      },
      {
        guid: "good",
        title: "Artist - Album FLAC",
        size: 1,
        protocol: "usenet",
        downloadUrl: "/2",
      },
    ]);
  });
  try {
    useProwlarr(server.url);
    const releases = await prowlarrClient.search("Artist Album");
    assert.deepEqual(
      releases.map((release) => release.guid),
      ["good"],
    );
  } finally {
    await server.close();
  }
});

test("Prowlarr connection test fails when something else answers at its address", async () => {
  const server = await createMockHttpServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<html>Sign in</html>");
  });
  try {
    useProwlarr(server.url);
    const status = await prowlarrClient.testConnection({ force: true });
    assert.equal(status.connected, false);
    assert.match(status.message, /Prowlarr sent \/api\/v1\/system\/status data Aurral can't read/);
  } finally {
    await server.close();
  }
});

type UsenetPayload = Parameters<typeof processSourcePipelinePayload>[0];
type UsenetResult = UsenetPayload & {
  error?: string;
  message?: string;
  details?: Record<string, number>;
};
type ProwlarrRelease = Awaited<ReturnType<typeof prowlarrClient.search>>[number];

function releaseFixture(release: Partial<ProwlarrRelease>): ProwlarrRelease {
  return {
    guid: null,
    title: "",
    size: 0,
    files: null,
    grabs: null,
    indexerId: null,
    indexer: null,
    publishDate: null,
    downloadUrl: "",
    protocol: "usenet",
    categories: [3010],
    ...release,
  };
}

const musicIndexer = {
  id: 1,
  musicSearch: true,
  name: "Music",
  protocol: "usenet",
  enabledInProwlarr: true,
  enabled: true,
  supportsSearch: true,
  priority: 1,
  categories: [3010],
} satisfies Awaited<ReturnType<typeof prowlarrClient.getEnabledUsenetIndexers>>[number];

async function runPipeline(payload: UsenetPayload): Promise<UsenetResult> {
  let failure: UsenetResult | undefined;
  const source = payload.source === "tidarr" ? tidarrSource : usenetSource;
  const result = await processSourcePipelinePayload(payload, source, {
    failOrTryNextSource: async (_payload, _job, message, details) => {
      failure = { ...payload, phase: "failed", error: message, message, details };
      return null;
    },
  });
  if (failure) return failure;
  assert.ok(isStepFrom(result, payload.source));
  assert.equal(result.jobId, payload.jobId);
  return result;
}

const releaseData = v.object({ guid: v.string() });
const guids = (step: UsenetResult) =>
  (step.candidates ?? []).map(({ raw }) => v.parse(releaseData, raw.data).guid);

async function searchUntilDone(payload: UsenetPayload) {
  let result: UsenetResult = payload;
  while (result.phase === "search") result = await runPipeline(result);
  return result;
}

test("Usenet sends Prowlarr a music search where supported, then cleaned text", async () => {
  const requests: { query: string | null; type: string | null; indexerIds: string[] }[] = [];
  const server = await createMockHttpServer((req, res) => {
    const url = new URL(req.url || "/", "http://mock");
    if (url.pathname === "/api/v1/indexer") {
      sendJson(res, 200, [
        {
          id: 1,
          name: "Music Search",
          enable: true,
          protocol: "usenet",
          supportsSearch: true,
          priority: 5,
          capabilities: { categories: [{ id: 3010 }], musicSearchParams: ["q", "artist", "album"] },
        },
        {
          id: 2,
          name: "Text Only",
          enable: true,
          protocol: "usenet",
          supportsSearch: true,
          priority: 6,
          capabilities: { categories: [{ id: 3010 }], musicSearchParams: ["q"] },
        },
      ]);
      return;
    }
    if (url.pathname === "/api/v1/search") {
      requests.push({
        query: url.searchParams.get("query"),
        type: url.searchParams.get("type"),
        indexerIds: url.searchParams.getAll("indexerIds"),
      });
      const release = {
        guid: "normal-isnt",
        title: "Puscifer - Normal Isnt FLAC",
        protocol: "usenet",
        downloadUrl: "/1",
      };
      const spelledOut = {
        guid: "gruesse",
        title: "Kraeftig - Gruesse aus Uebersee FLAC",
        protocol: "usenet",
        downloadUrl: "/2",
      };
      const query = url.searchParams.get("query");
      if (query === "Puscifer Normal Isnt") sendJson(res, 200, [release]);
      else if (query === "Kraeftig Gruesse aus Uebersee") sendJson(res, 200, [spelledOut]);
      else sendJson(res, 200, []);
      return;
    }
    sendJson(res, 404, {});
  });

  try {
    dbOps.updateSettings({
      integrations: {
        prowlarr: { enabled: true, url: server.url, apiKey: "prowlarr-key", categories: [3000] },
      },
    });
    const jobId = createTrackedJob(
      downloadTracker,
      {
        artistName: "AC/DC",
        trackName: "Hells Bells",
        albumName: "Back in Black (Remastered)",
        releaseYear: "1980",
        durationMs: 312000,
      },
      "usenet-search-plan",
    );

    const result = await searchUntilDone({ phase: "search", source: "usenet", jobId });

    assert.deepEqual(requests, [
      { query: "{artist:AC DC}{album:Back in Black}", type: "music", indexerIds: ["1"] },
      { query: "AC DC Back in Black", type: "search", indexerIds: ["1", "2"] },
      { query: "AC DC Hells Bells", type: "search", indexerIds: ["1", "2"] },
    ]);
    assert.equal(result.message, "No matching album in the search results");

    requests.length = 0;
    const pusciferId = createTrackedJob(
      downloadTracker,
      { artistName: "Puscifer", albumName: "Normal Isn’t", trackName: "Self Evident" },
      "usenet-apostrophes",
    );
    const puscifer = trackedJob(downloadTracker, pusciferId);
    const candidates = await searchUntilDone({
      phase: "search",
      source: "usenet",
      jobId: pusciferId,
      albumGrab: true,
    });
    assert.deepEqual(
      requests.map(({ query }) => query),
      ["{artist:Puscifer}{album:Normal Isnt}", "Puscifer Normal Isnt"],
    );
    assert.deepEqual(guids(candidates), ["normal-isnt"]);
    await usenetSource.albums.manualSearch(albumOf(null, puscifer), resolveTrack({}, puscifer));
    assert.equal(requests.at(-1)?.query, "Puscifer Normal Isnt");

    requests.length = 0;
    const hanumanId = createTrackedJob(
      downloadTracker,
      { artistName: "Shreya Ghoshal", albumName: "हनुमान चालीसा", trackName: "हनुमान चालीसा" },
      "usenet-combining-marks",
    );
    await searchUntilDone({ phase: "search", source: "usenet", jobId: hanumanId, albumGrab: true });
    assert.deepEqual(
      requests.map(({ query }) => query),
      ["{artist:Shreya Ghoshal}{album:हनुमान चालीसा}", "Shreya Ghoshal हनुमान चालीसा"],
    );

    requests.length = 0;
    const umlautId = createTrackedJob(
      downloadTracker,
      { artistName: "Kräftig", albumName: "Grüße aus Übersee", trackName: "Morgenröte" },
      "usenet-umlauts",
    );
    const umlautCandidates = await searchUntilDone({
      phase: "search",
      source: "usenet",
      jobId: umlautId,
      albumGrab: true,
    });
    assert.deepEqual(
      requests.map(({ query }) => query),
      [
        "{artist:Kraftig}{album:Grusse aus Ubersee}",
        "Kraftig Grusse aus Ubersee",
        "{artist:Kraeftig}{album:Gruesse aus Uebersee}",
        "Kraeftig Gruesse aus Uebersee",
      ],
    );
    assert.deepEqual(guids(umlautCandidates), ["gruesse"]);
    assert.equal(newznabQueryText("मंगल गीत"), "मंगल गीत");
    assert.equal(newznabQueryText("Björk"), "Bjork");
  } finally {
    await server.close();
  }
});

test("NZBGet client uses JSON-RPC append signature and exposes completed paths", async () => {
  const calls: { method: string; params: [string, string, ...unknown[]] }[] = [];
  const server = await createMockHttpServer((req, res) => {
    if (req.url !== "/jsonrpc") {
      sendJson(res, 404, {});
      return;
    }
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const payload: { method: string; id: number; params: [string, string, ...unknown[]] } =
        JSON.parse(body);
      calls.push(payload);
      let result: unknown = null;
      if (payload.method === "version") result = "24.3";
      if (payload.method === "status") {
        result = { DownloadPaused: false, DownloadRateLo: 0 };
      }
      if (payload.method === "config") {
        result = [{ Name: "DestDir", Value: "/downloads/complete" }];
      }
      if (payload.method === "append") result = 42;
      if (payload.method === "listgroups") {
        result = [
          { NZBID: 42, Status: "DOWNLOADING", FileSizeMB: 400, RemainingSizeMB: 300 },
          { NZBID: 43, Status: "QUEUED" },
        ];
      }
      if (payload.method === "history") {
        result = [{ NZBID: 42, Status: "SUCCESS/ALL", FinalDir: "/done" }];
      }
      sendJson(res, 200, { jsonrpc: "2.0", id: payload.id, result });
    });
  });

  try {
    dbOps.updateSettings({
      integrations: {
        nzbget: {
          enabled: true,
          url: server.url,
          username: "user",
          password: "pass",
          category: "aurral",
          priority: 15,
          completedPath: "/configured/done",
        },
      },
    });

    const status = await nzbgetClient.testConnection({ force: true });
    assert.equal(status.ok, true);
    assert.equal(status.downloadPath, "/configured/done");

    const appended = await nzbgetClient.appendNzb({
      name: "Artist - Album",
      content: Buffer.from("<nzb></nzb>"),
    });
    assert.equal(appended.nzbId, 42);
    const appendCall = calls.find((call) => call.method === "append");
    assert.ok(appendCall);
    assert.equal(appendCall.params.length, 11);
    assert.equal(appendCall.params[0], "Artist - Album.nzb");
    assert.equal(Buffer.from(appendCall.params[1], "base64").toString(), "<nzb></nzb>");
    assert.equal(appendCall.params[2], "aurral");
    assert.equal(appendCall.params[3], 0);
    assert.equal(appendCall.params[8], "FORCE");

    assert.deepEqual(await nzbgetClient.getQueueItem(42), {
      NZBID: 42,
      Status: "DOWNLOADING",
      FileSizeMB: 400,
      RemainingSizeMB: 300,
    });
    assert.deepEqual(
      await nzbgetClient.queued(),
      new Map([
        ["42", 25],
        ["43", null],
      ]),
    );
    assert.deepEqual(await nzbgetClient.getHistoryItem(42), {
      NZBID: 42,
      Status: "SUCCESS/ALL",
      FinalDir: "/done",
    });
  } finally {
    await server.close();
  }
});

test("Aurral fetches a release's NZB itself and refuses an indexer error page", async () => {
  const server = await createMockHttpServer((req, res) => {
    if (req.url === "/1/download?apikey=key&link=good") {
      res.writeHead(200, { "Content-Type": "application/x-nzb" });
      res.end(
        '<?xml version="1.0"?><!DOCTYPE nzb><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"></nzb>',
      );
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<html><body>Daily download limit reached</body></html>");
  });
  try {
    const nzb = await prowlarrClient.downloadNzb(`${server.url}/1/download?apikey=key&link=good`);
    assert.match(nzb.toString(), /<nzb xmlns/);
    await assert.rejects(
      prowlarrClient.downloadNzb(`${server.url}/1/download?apikey=key&link=limit`),
      /did not return an NZB file/,
    );
  } finally {
    await server.close();
  }
});

test("SABnzbd client uploads the NZB file", async () => {
  const requests: { method: string | undefined; url: URL; body: string }[] = [];
  const server = await createMockHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({
        method: req.method,
        url: new URL(req.url || "/", "http://mock"),
        body: Buffer.concat(chunks).toString(),
      });
      sendJson(res, 200, { status: true, nzo_ids: ["SABnzbd_nzo_1"] });
    });
  });
  try {
    const client = new SabnzbdClient({
      enabled: true,
      url: server.url,
      apiKey: "sab-key",
      category: "music",
    });
    const appended = await client.appendNzb({
      name: "Artist - Album",
      content: Buffer.from("<nzb>release</nzb>"),
    });
    assert.equal(appended.nzbId, "SABnzbd_nzo_1");
    const [request] = requests;
    assert.ok(request);
    assert.equal(request.method, "POST");
    assert.equal(request.url.searchParams.get("mode"), "addfile");
    assert.equal(request.url.searchParams.get("nzbname"), "Artist - Album.nzb");
    assert.equal(request.url.searchParams.get("priority"), "-100");
    assert.match(request.body, /filename="Artist - Album\.nzb"/);
    assert.match(request.body, /<nzb>release<\/nzb>/);
  } finally {
    await server.close();
  }
});

test("SABnzbd client reads the completed download folder", async () => {
  const client = new SabnzbdClient({ category: "aurral" });
  client.api = async (_mode, params) =>
    params?.section === "categories"
      ? { config: { categories: [{ name: "aurral", dir: "music" }] } }
      : { config: { misc: { complete_dir: "/downloads/complete" } } };

  assert.deepEqual(await client.getDownloadDirectories(), {
    completedPath: "",
    categoryDestDir: "music",
    destDir: "/downloads/complete",
    interDir: "",
    mainDir: "",
  });
});

test("SABnzbd client lists its queue with each download's percent done", async () => {
  const client = new SabnzbdClient();
  client.api = async () => ({
    queue: {
      slots: [
        { nzo_id: "SABnzbd_nzo_1", percentage: "42" },
        { nzo_id: "SABnzbd_nzo_2", percentage: 7 },
        { nzo_id: "SABnzbd_nzo_3" },
      ],
    },
  });

  assert.deepEqual(
    await client.queued(),
    new Map([
      ["SABnzbd_nzo_1", 42],
      ["SABnzbd_nzo_2", 7],
      ["SABnzbd_nzo_3", null],
    ]),
  );
});

test("SABnzbd client removes queued and historical jobs", async () => {
  const calls: {
    mode: string;
    params: Record<string, string | number | null | undefined> | undefined;
  }[] = [];
  const client = new SabnzbdClient();
  client.api = async (mode, params) => {
    calls.push({ mode, params });
    return { status: true };
  };

  assert.equal(await client.deleteQueueItem("SABnzbd_nzo_queue"), true);
  assert.equal(await client.deleteHistoryItem("SABnzbd_nzo_history"), true);
  assert.deepEqual(calls, [
    {
      mode: "queue",
      params: { name: "delete", value: "SABnzbd_nzo_queue", del_files: 1 },
    },
    {
      mode: "history",
      params: { name: "delete", value: "SABnzbd_nzo_history", del_files: 1 },
    },
  ]);
});

test("SABnzbd client does not claim a failed queue or history deletion succeeded", async () => {
  const client = new SabnzbdClient();
  client.api = async () => ({ status: false });

  assert.equal(await client.deleteQueueItem("SABnzbd_nzo_queue"), false);
  assert.equal(await client.deleteHistoryItem("SABnzbd_nzo_history"), false);
});

const TIDARR_QUALITIES = [
  ["hires_lossless", "FLAC 24bit", "3040"],
  ["lossless", "FLAC", "3040"],
  ["high", "AAC-320", "3010"],
  ["low", "MP3-96", "3050"],
] as const;

// Tidarr 1.2.9 lists each album once per quality, as its /api/lidarr search writes it.
function tidarrFeed(albums: { id: string; artist: string; title: string; tracks: number }[]) {
  const items = albums.flatMap((album) =>
    TIDARR_QUALITIES.map(
      ([quality, name, category]) => `    <item>
      <title>${album.artist} - ${album.title} (2020)  ${name} [WEB]-Tidarr (${album.tracks} tracks)</title>
      <guid isPermaLink="false">${album.id}-${quality}</guid>
      <link>http://tidarr/album/${album.id}</link>
      <category>Audio &gt; Lossless</category>
      <enclosure url="http://tidarr/api/lidarr/download/${album.id}/${quality}" length="1000" type="application/x-nzb"/>
      <newznab:attr name="artist" value="${album.artist}"/>
      <newznab:attr name="album" value="${album.title}"/>
      <newznab:attr name="size" value="${album.tracks * 40 * 1024 * 1024}"/>
      <newznab:attr name="category" value="${category}"/>
      <newznab:attr name="year" value="2020"/>
      <newznab:attr name="tracks" value="${album.tracks}"/>
      <newznab:attr name="type" value="ALBUM"/>
    </item>`,
    ),
  );
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:newznab="http://www.newzbin.com/DTD/2010/feeds/attributes/">
  <channel>
    <title>Tidarr</title>
    <newznab:response offset="0" total="${albums.length}"/>
${items.join("\n")}
  </channel>
</rss>`;
}

async function fakeTidarr(
  albums: Parameters<typeof tidarrFeed>[0],
  { noToken = false, finds }: { noToken?: boolean; finds?: (query: string) => boolean } = {},
) {
  const searches: (string | null)[] = [];
  const server = await createMockHttpServer((req, res) => {
    const url = new URL(req.url || "/", "http://mock");
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      if (url.searchParams.get("apikey") !== "tidarr-key") return sendJson(res, 403, {});
      if (url.pathname === "/api/settings") return sendJson(res, 200, { noToken });
      if (url.pathname === "/api/lidarr") {
        searches.push(url.searchParams.get("q"));
        res.writeHead(200, { "Content-Type": "application/xml" });
        return res.end(tidarrFeed(!finds || finds(url.searchParams.get("q") || "") ? albums : []));
      }
      const download = /^\/api\/lidarr\/download\/(\d+)\/(\w+)$/.exec(url.pathname);
      if (download) {
        res.writeHead(200, { "Content-Type": "application/x-nzb" });
        return res.end(
          `<nzb><head><meta type="title">Tidarr Album ${download[1]}|${download[2]}</meta></head></nzb>`,
        );
      }
      if (url.pathname !== "/api/sabnzbd/api") return sendJson(res, 404, {});
      const mode = url.searchParams.get("mode");
      if (mode === "version") return sendJson(res, 200, { version: "3.0.0" });
      if (mode === "get_config") {
        return sendJson(res, 200, {
          config: {
            categories: [{ name: "music", dir: "/downloads" }],
            misc: { complete_dir: "/downloads", download_dir: "/downloads", api_key: "" },
          },
        });
      }
      if (mode === "addfile") {
        const album = /Tidarr Album (\d+)\|/.exec(Buffer.concat(chunks).toString())?.[1];
        return sendJson(res, 200, { status: true, nzo_ids: [`tidarr_nzo_${album}`] });
      }
      sendJson(res, 400, { error: "Invalid mode" });
    });
  });
  return { ...server, searches };
}

const useTidarr = (url: string) =>
  dbOps.updateSettings({
    integrations: { tidarr: { enabled: true, url, apiKey: "tidarr-key" } },
  });

test("Tidarr searches Tidal, hands over its NZB, and warns when it is not signed in", async () => {
  const server = await fakeTidarr(
    [{ id: "123", artist: "Daft Punk", title: "Discovery", tracks: 14 }],
    { noToken: true },
  );
  try {
    const client = new TidarrClient({ enabled: true, url: server.url, apiKey: "tidarr-key" });
    const status = await client.testConnection({ force: true });
    assert.equal(status.ok, true, status.message);
    assert.equal(status.downloadPath, "/downloads");
    assert.equal("warning" in status && status.warning, true);
    assert.match(status.message, /not signed in to Tidal/);

    const releases = await client.search("Daft Punk Discovery");
    assert.deepEqual(
      releases.map((release) => [release.guid, release.tracks, release.categories]),
      TIDARR_QUALITIES.map(([quality, , category]) => [`123-${quality}`, 14, [Number(category)]]),
    );
    assert.equal(
      releases[0]?.title,
      "Daft Punk - Discovery (2020)  FLAC 24bit [WEB]-Tidarr (14 tracks)",
    );

    const appended = await client.appendNzb({
      name: releases[1]?.title,
      content: await client.fetchNzb(releases[1]?.guid),
    });
    assert.equal(appended.nzbId, "tidarr_nzo_123");
  } finally {
    await server.close();
  }
});

test("an indexer's download client takes its releases, and other indexers keep the automatic one", async () => {
  const configure = (nzbgetEnabled: boolean) =>
    dbOps.updateSettings({
      integrations: {
        prowlarr: {
          enabled: true,
          url: "http://prowlarr.local",
          apiKey: "prowlarr-key",
          indexers: { "2": { enabled: true, priority: 25, downloadClient: "nzbget" } },
        },
        sabnzbd: { enabled: true, url: "http://sabnzbd.local", apiKey: "sab-key" },
        nzbget: { enabled: nzbgetEnabled, url: "http://nzbget.local" },
      },
    });
  configure(true);
  const nzbRequests = vi
    .spyOn(prowlarrClient, "downloadNzb")
    .mockImplementation(async () => Buffer.from("<nzb/>"));
  vi.spyOn(sabnzbdClient, "appendNzb").mockImplementation(async () => ({
    nzbId: "SABnzbd_nzo_1",
    nzbName: "release.nzb",
  }));
  vi.spyOn(nzbgetClient, "appendNzb").mockImplementation(async () => ({
    nzbId: 123,
    nzbName: "release.nzb",
  }));
  let downloads = 0;
  const download = (indexerId: number) => {
    const attempt = ++downloads;
    return runPipeline({
      phase: "download",
      source: "usenet",
      jobId: createTrackedJob(
        downloadTracker,
        { artistName: "Daft Punk", trackName: "One More Time" },
        `indexer-client-${attempt}`,
      ),
      candidateIndex: 0,
      candidates: [
        usenetCandidate({
          guid: `release-${attempt}`,
          title: "Daft Punk - Discovery FLAC",
          downloadUrl: `http://prowlarr.local/${indexerId}/download`,
          indexerId,
        }),
      ],
    });
  };

  assert.equal((await download(1)).pendingId, "sabnzbd:SABnzbd_nzo_1");
  assert.equal((await download(2)).pendingId, "nzbget:123");

  configure(false);
  const nzbsFetched = nzbRequests.mock.calls.length;
  assert.equal((await download(2)).error, "download failed: NZBGet is not set up");
  assert.equal(nzbRequests.mock.calls.length, nzbsFetched);
});

test("download source selection orders enabled sources by priority", () => {
  dbOps.updateSettings({
    integrations: {
      slskd: {
        enabled: true,
        url: "http://slskd.local",
        apiKey: "slskd-key",
        priority: 30,
      },
      prowlarr: {
        enabled: true,
        url: "http://prowlarr.local",
        apiKey: "prowlarr-key",
      },
      nzbget: {
        enabled: true,
        url: "http://nzbget.local",
        priority: 5,
      },
      ytdlp: {
        enabled: false,
      },
    },
  });

  assert.deepEqual(
    getEnabledDownloadSources().map((source) => source.id),
    ["usenet", "slskd"],
  );

  dbOps.updateSettings({
    integrations: {
      prowlarr: { enabled: true, url: "http://prowlarr.local", apiKey: "prowlarr-key" },
      tidarr: { enabled: true, url: "http://tidarr.local", apiKey: "tidarr-key", priority: 7 },
      ytdlp: { enabled: false },
    },
  });
  assert.deepEqual(
    getEnabledDownloadSources().map((source) => [source.id, source.priority]),
    [["tidarr", 7]],
  );
});

test("Usenet matcher prefers matching audio releases and keeps fallback candidates", () => {
  const context = {
    artistName: "Example Artist",
    trackName: "Signal Fire",
    albumName: "Bright Static",
    releaseYear: "2024",
    albumTrackCount: 10,
  };
  const ranked = rankUsenetReleases(
    [
      {
        title: "Example Artist - Bright Static (2024) FLAC",
        protocol: "usenet",
        downloadUrl: "https://indexer/download/1",
        indexerId: 1,
        indexer: "Music",
        categories: [3010],
        size: 450 * 1024 * 1024,
      },
      {
        title: "Unrelated Video Collection",
        protocol: "usenet",
        downloadUrl: "https://indexer/download/2",
        indexerId: 2,
        categories: [2000],
        size: 500 * 1024 * 1024,
      },
    ],
    context,
  );

  assert.equal(ranked[0]?.raw.release.title, "Example Artist - Bright Static (2024) FLAC");
  assert.equal(ranked[0]?.releaseAdmissible, true);
  const selected = selectRankedUsenetCandidates(ranked, 2);
  assert.equal(selected.length, 2);

  // Format-score rows: a glued WEBFLAC token must score like WEB-FLAC. The
  // 16-bit title scores 0 on main, so it pins the glued-token fix itself.
  const formatScoreOf = (title: string) =>
    rankUsenetReleases(
      [
        {
          title,
          protocol: "usenet",
          downloadUrl: "https://indexer/download/1",
          indexerId: 1,
          indexer: "Music",
          categories: [3010],
          size: 450 * 1024 * 1024,
        },
      ],
      context,
    )[0]?.scores.format;
  const formatRows: Array<[string, number]> = [
    ["Example Artist-Bright Static-WEBFLAC-2024-GRP", 12],
    ["Example Artist-Bright Static-WEB-FLAC-2024-GRP", 12],
    ["Example Artist-Bright Static-16BIT-WEBFLAC-2024-GRP", 12],
    ["Example Artist-Bright Static-24BIT-WEBFLAC-2024-GRP", 12],
    ["Example Artist-Bright Static-24BIT-WEB-FLAC-2024-GRP", 12],
    ["Example Artist-Bright Static-WEB-2024-GRP", 0],
    ["Example Artist-Bright Static-WEBDL-2024-GRP", 0],
  ];
  for (const [title, expected] of formatRows) {
    assert.equal(formatScoreOf(title), expected, title);
  }
});

test("release ranking leaves video-only Prowlarr categories and clear video titles out", () => {
  const context = {
    artistName: "Example Artist",
    trackName: "Signal Fire",
    albumName: "Bright Static",
  };
  const rankedRelease = (categories: number[], title = "Example Artist - Signal Fire") =>
    rankUsenetReleases(
      [
        {
          title,
          protocol: "torrent",
          downloadUrl: "https://indexer/download/1",
          indexerId: 1,
          categories,
          size: 100 * 1024 * 1024,
        },
      ],
      context,
      { protocol: "torrent" },
    )[0];

  for (const categories of [[3020], [2000], [5000], [3020, 5000]]) {
    assert.equal(rankedRelease(categories)?.releaseAdmissible, false, categories.join("+"));
  }
  for (const categories of [[3000, 3020], [3010], []]) {
    assert.equal(rankedRelease(categories)?.releaseAdmissible, true, categories.join("+"));
  }

  for (const title of [
    "Example Artist-Signal Fire-DDC-1080p-x264-2021-GROUP",
    "Example Artist - Signal Fire (The Late Show 2021-04-29) 1080p HDTV",
    "Example Artist - Signal Fire 2160p HEVC WEB-DL",
    "Example Artist-Signal Fire-DE-WEB-2160p-AV1-2025-GROUP",
    "Example Artist-Signal Fire-DE-WEB-2160p-VP9-2025-GROUP",
  ]) {
    assert.equal(rankedRelease([], title)?.releaseAdmissible, false, title);
  }
  for (const title of [
    "Example Artist - Signal Fire 1080p FLAC",
    "Example Artist - Signal Fire 1080p x264 (FLAC)",
    "Example Artist - Signal Fire 2160p AV1 FLAC",
    "Example Artist - Signal Fire 2160p VP9 MP3",
    "Example Artist - Signal Fire 1080p MP3",
    "Example Artist - Signal Fire 1080p",
    "Example Artist - Signal Fire x264",
    "Example Artist - Signal Fire AV1",
    "Example Artist - Signal Fire VP9",
    "Example Artist-Bright Static-WEBDL-2024-GRP",
  ]) {
    assert.equal(rankedRelease([], title)?.releaseAdmissible, true, title);
  }
});

for (const albumGrab of [false, true]) {
  test(`Usenet continues past ${albumGrab ? "track-only album-grab" : "denied"} results`, async () => {
    vi.spyOn(prowlarrClient, "getEnabledUsenetIndexers").mockImplementation(async () => [
      musicIndexer,
    ]);
    const artist = albumGrab ? "The Bend" : "The Band";
    const jobId = createTrackedJob(
      downloadTracker,
      { artistName: artist, trackName: "First", albumName: "Album", durationMs: 180000 },
      "usenet-exclusions",
    );
    assert.ok(jobId != null);
    if (!albumGrab) {
      for (const id of ["first-1", "first-2"])
        downloadTracker.recordDeniedSource(jobId, "usenet", `album:${id}`);
    }
    const originalDenials = structuredClone(trackedJob(downloadTracker, jobId).deniedRemoteSources);
    const original = prowlarrClient.search;
    let searches = 0;
    prowlarrClient.search = async () => {
      const first = ++searches === 1;
      return [1, 2].map((index) =>
        releaseFixture({
          guid: `${first ? "first" : "allowed"}-${index}`,
          title: `${artist} - ${first ? "First" : "Album"} FLAC`,
          protocol: "usenet",
          downloadUrl: `https://release.invalid/${first}/${index}`,
          indexerId: index,
          size: 100000000,
        }),
      );
    };
    try {
      const result = await searchUntilDone({ phase: "search", source: "usenet", jobId, albumGrab });
      assert.equal(result.phase, "download");
      assert.deepEqual(guids(result), ["allowed-1", "allowed-2"]);
      assert.deepEqual(trackedJob(downloadTracker, jobId).deniedRemoteSources, originalDenials);
    } finally {
      prowlarrClient.search = original;
    }
  });
}

test("release ranking leaves out posts of one helper file from a release", () => {
  const ranked = rankUsenetReleases(
    [
      "Fragment Band - Town Songs [2001] FLAC",
      "Fragment Band - Town Songs [2001] .sfv",
      "Fragment Band - Town Songs [2001] .vol000+001",
      "Fragment Band - Town Songs [2001] back.jpg",
      "Fragment Band - Town Songs 01 of 10 .nfo",
      '[002/111] - "Fragment Band - Town Songs.part001.rar" yEnc',
    ].map((title) => ({ title, downloadUrl: "http://nzb", guid: title, protocol: "usenet" })),
    { artistName: "Fragment Band", albumName: "Town Songs" },
  );
  assert.deepEqual(
    ranked.filter((entry) => entry.releaseAdmissible).map((entry) => entry.raw.file),
    ["Fragment Band - Town Songs [2001] FLAC"],
  );

  const [grouped] = rankUsenetReleases(
    [
      {
        title: "Fragment Band - Town Songs [2001].sfv",
        downloadUrl: "http://nzb",
        protocol: "usenet",
        files: 24,
      },
    ],
    { artistName: "Fragment Band", albumName: "Town Songs" },
  );
  assert.equal(grouped?.releaseAdmissible, true);
});

test("Tidarr tries each album once, at its best allowed quality", async () => {
  const albumName = "I'm Still Here";
  const server = await fakeTidarr([
    { id: "123", artist: "Tidal Band", title: albumName, tracks: 10 },
    { id: "456", artist: "Tidal Band", title: albumName, tracks: 10 },
  ]);
  try {
    useTidarr(server.url);
    for (const [denied, expected] of [
      [null, ["123-hires_lossless", "456-hires_lossless"]],
      ["album:tidarr:123", ["456-hires_lossless"]],
    ] as const) {
      const jobId = createTrackedJob(
        downloadTracker,
        { artistName: "Tidal Band", trackName: "First", albumName, durationMs: 180000 },
        "tidarr-qualities",
      );
      assert.ok(jobId != null);
      if (denied) downloadTracker.recordDeniedSource(jobId, "tidarr", denied);
      const result = await searchUntilDone({ phase: "search", source: "tidarr", jobId });
      assert.deepEqual(guids(result).sort(), expected);
    }
    assert.equal(server.searches[0], "Tidal Band I'm Still Here");
  } finally {
    await server.close();
  }
});

test("Tidarr finds an album that Tidal abbreviates from Volume to Vol.", async () => {
  // Tidal's search returns nothing for "Volume 2" when the album is listed as "Vol. 2".
  const server = await fakeTidarr(
    [{ id: "123", artist: "Tidal Strings", title: "Mountain Tracks, Vol. 2", tracks: 10 }],
    { finds: (query) => !/volume/i.test(query) },
  );
  try {
    useTidarr(server.url);
    const jobId = createTrackedJob(
      downloadTracker,
      {
        artistName: "Tidal Strings",
        trackName: "First",
        albumName: "Mountain Tracks Volume 2",
        durationMs: 180000,
      },
      "tidarr-volume",
    );
    assert.ok(jobId != null);
    const result = await searchUntilDone({ phase: "search", source: "tidarr", jobId });
    assert.deepEqual(guids(result), ["123-hires_lossless"]);
  } finally {
    await server.close();
  }
});

test("Tidarr takes a copy labelled live for an album the catalogue lists as live", async (t) => {
  const server = await fakeTidarr([
    { id: "123", artist: "Live Strings", title: "Mountain Sets (Live)", tracks: 1 },
  ]);
  try {
    useTidarr(server.url);
    const jobId = createTrackedJob(
      downloadTracker,
      {
        artistName: "Live Strings",
        trackName: "First",
        trackNumber: 1,
        albumName: "Mountain Sets",
        albumMbid: "tidarr-live-album",
        releaseMbid: "tidarr-live-release",
        requestGroupId: "tidarr-live-album",
        durationMs: 180000,
      },
      "library",
    );
    assert.ok(jobId != null);
    await serveGroups(t, [
      brainzmashGroup({
        id: "tidarr-live-album",
        title: "Mountain Sets",
        artist: "Live Strings",
        secondaryTypes: ["Live"],
        releases: [{ id: "tidarr-live-release", tracks: [{ title: "First", durationMs: 180000 }] }],
      }),
    ]);
    for (const albumGrab of [false, true]) {
      const result = await searchUntilDone({
        phase: "search",
        source: "tidarr",
        jobId,
        ...(albumGrab && { albumGrab, releaseMbid: "tidarr-live-release" }),
      });
      assert.deepEqual(guids(result), ["123-hires_lossless"], `album grab: ${albumGrab}`);
    }
  } finally {
    await server.close();
  }
});

test("a Tidarr album grab skips albums whose track count differs from the release", async (t) => {
  const server = await fakeTidarr([
    { id: "123", artist: "Tidal Duo", title: "Album", tracks: 3 },
    { id: "456", artist: "Tidal Duo", title: "Album", tracks: 2 },
  ]);
  try {
    useTidarr(server.url);
    const ids = ["First", "Second"].map((trackName, index) =>
      createTrackedJob(
        downloadTracker,
        {
          artistName: "Tidal Duo",
          trackName,
          trackNumber: index + 1,
          durationMs: 180000,
          albumName: "Album",
          albumMbid: "tidarr-album",
          requestGroupId: "tidarr-album",
        },
        "library",
      ),
    );
    await serveGroups(t, [
      brainzmashGroup({
        id: "tidarr-album",
        title: "Album",
        artist: "Tidal Duo",
        releases: [
          {
            id: "tidarr-album-release",
            tracks: ["First", "Second"].map((title) => ({ title, durationMs: 180000 })),
          },
        ],
      }),
    ]);
    const result = await searchUntilDone({
      phase: "search",
      source: "tidarr",
      jobId: requireFixture(ids[0]),
      albumGrab: true,
      releaseMbid: "tidarr-album-release",
    });
    assert.deepEqual(guids(result), ["456-hires_lossless"]);
  } finally {
    await server.close();
  }
});

test("a Usenet track search tries the requested album before a single of the track within a quality tier", async () => {
  vi.spyOn(prowlarrClient, "getEnabledUsenetIndexers").mockImplementation(async () => []);
  for (const [name, albumFormat, expected] of [
    ["Order", "FLAC", ["album", "single"]],
    ["Quality", "MP3", ["single", "album"]],
  ] as const) {
    const releases = [
      ["single", `${name} Band - A Song (2020) FLAC`],
      ["album", `${name} Band - Zebra Album ${albumFormat}`],
    ].map(([guid, title], index) =>
      releaseFixture({
        guid,
        title,
        protocol: "usenet",
        downloadUrl: `https://nzb.invalid/${name}/${guid}`,
        indexerId: index + 1,
        size: 100 * 1024 * 1024,
        categories: [3010],
      }),
    );
    const search = vi.spyOn(prowlarrClient, "search").mockImplementation(async () => releases);
    const jobId = createTrackedJob(
      downloadTracker,
      {
        artistName: `${name} Band`,
        trackName: "A Song",
        albumName: "Zebra Album",
        releaseYear: "2020",
        durationMs: 180000,
      },
      "usenet-order",
    );
    const result = await searchUntilDone({ phase: "search", source: "usenet", jobId });
    assert.deepEqual(guids(result), expected);
    search.mockRestore();
  }
});

test("a Usenet search runs every query in one step, and says why it found nothing", async () => {
  vi.spyOn(prowlarrClient, "getEnabledUsenetIndexers").mockImplementation(async () => []);
  for (const [name, results, error] of [
    ["Empty", async () => [], "No matching album in the search results"],
    [
      "Down",
      async () => {
        throw new Error("indexer down");
      },
      "album search failed: Prowlarr search failed: indexer down",
    ],
  ] as const) {
    const search = vi.spyOn(prowlarrClient, "search").mockImplementation(results);
    const jobId = createTrackedJob(
      downloadTracker,
      {
        artistName: `${name} Artist`,
        trackName: `${name} Song`,
        albumName: `${name} Album`,
        durationMs: 180000,
      },
      "usenet-steps",
    );
    const result = await runPipeline({ phase: "search", source: "usenet", jobId });
    assert.equal(result.error, error);
    assert.deepEqual(
      search.mock.calls.map(([query]) => query),
      [`${name} Artist ${name} Album`, `${name} Artist ${name} Song`],
    );
    search.mockRestore();
  }
});

test("a Usenet compilation grab searches as VA and by its title, never by a track artist", async (t) => {
  vi.spyOn(prowlarrClient, "getEnabledUsenetIndexers").mockImplementation(async () => [
    musicIndexer,
  ]);
  const search = vi.spyOn(prowlarrClient, "search").mockImplementation(async () => []);
  const albumName =
    "Guardians of the Galaxy: Awesome Mix, Vol. 1: Original Motion Picture Soundtrack";
  const ids = [
    ["Blue Swede", "Hooked on a Feeling"],
    ["Raspberries", "Go All the Way"],
  ].map(([artistName, trackName], index) =>
    createTrackedJob(
      downloadTracker,
      {
        artistName,
        trackName,
        trackNumber: index + 1,
        durationMs: 180000,
        albumName,
        albumMbid: "usenet-compilation",
        requestGroupId: "usenet-compilation",
      },
      "library",
    ),
  );
  const credits = [
    ["Blue Swede", "Hooked on a Feeling"],
    ["Raspberries", "Go All the Way"],
  ] as const;
  await serveGroups(t, [
    brainzmashGroup({
      id: "usenet-compilation",
      title: albumName,
      artist: "Various Artists",
      artistId: "89ad4ac3-39f7-470e-963a-56509c546377",
      trackArtists: credits.map(([name]) => ({ id: `${name}-artist`, name })),
      releases: [
        {
          id: "usenet-compilation-release",
          tracks: credits.map(([artistName, title]) => ({
            title,
            artistId: `${artistName}-artist`,
            durationMs: 180000,
          })),
        },
      ],
    }),
  ]);
  await searchUntilDone({
    phase: "search",
    source: "usenet",
    jobId: requireFixture(ids[0]),
    albumGrab: true,
    releaseMbid: "usenet-compilation-release",
  });
  assert.deepEqual(
    search.mock.calls.map((call) => call[0]),
    ["VA Guardians of the Galaxy Awesome Mix Vol 1", "Guardians of the Galaxy Awesome Mix Vol 1"],
  );
});

function admitted(titles: string[], context: Parameters<typeof rankUsenetReleases>[1]) {
  const releases = titles.map((title, index) => ({
    title,
    guid: `guid-${index}`,
    downloadUrl: `https://nzb.invalid/${index}`,
    protocol: "usenet",
    size: 300 * 1024 * 1024,
    categories: [3010],
  }));
  return rankUsenetReleases(releases, context)
    .filter((entry) => entry.releaseAdmissible)
    .map((entry) => [entry.raw.release.title, entry.resolvedAlbumName ? "album" : "track"]);
}

test("Usenet release titles match by their words, not by overall similarity", () => {
  const normalIsnt = admitted(
    [
      "Puscifer.Normal.Isn.t.FLAC",
      "Puscifer - Normal Isnt Acoustic FLAC",
      "Other Artist - Normal Isnt FLAC",
      "Puscifer - Normal Isnt FLAC",
      "Puscifer - Normal Isn’t FLAC",
    ],
    { artistName: "Puscifer", albumName: "Normal Isn't", trackName: "It Isnt Over" },
  );
  assert.deepEqual(normalIsnt.map(([title]) => title).sort(), [
    "Puscifer - Normal Isnt FLAC",
    "Puscifer - Normal Isn’t FLAC",
    "Puscifer.Normal.Isn.t.FLAC",
  ]);

  for (const [artistName, albumName, release] of [
    ["Rock N Roll", "Rocknroll", "Rock'n'Roll - Rocknroll"],
    ["Rock'n'Roll", "Live Isn't Easy", "Rock.N.Roll - Live Isnt Easy"],
    ["A'Coustic", "Normal Isn't", "Acoustic - Normal Isnt"],
  ] as const) {
    assert.deepEqual(admitted([release, `${release} Acoustic`], { artistName, albumName }), [
      [release, "album"],
    ]);
  }

  const gruesse = admitted(
    [
      "Kraeftig - Gruesse aus Uebersee FLAC",
      "Kräftig - Grüße aus Übersee FLAC",
      "Kraftig - Grusse aus Ubersee FLAC",
      "Kraeftig - Gruesst aus Uebersee FLAC",
      "Kraeftig - Gruesse aus Uebersee Acoustic FLAC",
    ],
    { artistName: "Kra\u0308ftig", albumName: "Grüße aus Übersee" },
  );
  assert.deepEqual(gruesse.map(([title]) => title).sort(), [
    "Kraeftig - Gruesse aus Uebersee FLAC",
    "Kraftig - Grusse aus Ubersee FLAC",
    "Kräftig - Grüße aus Übersee FLAC",
  ]);
  for (const [albumName, release] of [
    ["Isn't Grüße", "Kraeftig - Isnt Gruesse FLAC"],
    ["Schön's", "Kraeftig - Schoens FLAC"],
    ["Schön's", "Kraeftig.Schoen.s.FLAC"],
    ["Kraeftig", "Kraeftig - Kraeftig FLAC"],
    ["Kraeftig Isn't", "Kraeftig - Kraeftig Isnt FLAC"],
  ] as const) {
    assert.deepEqual(admitted([release], { artistName: "Kräftig", albumName }), [
      [release, "album"],
    ]);
  }
  assert.deepEqual(
    admitted(["Kraftig - Gruesse aus Ubersee FLAC"], {
      artistName: "Kräftig",
      albumName: "Grüße aus Übersee",
    }),
    [["Kraftig - Gruesse aus Ubersee FLAC", "album"]],
  );
  assert.deepEqual(
    admitted(["Kraeftig - Gruesse (2020) FLAC"], {
      artistName: "Various Artists",
      compilation: true,
      artistAliases: ["Kräftig"],
      albumName: "Sommerlieder",
      trackName: "Grüße",
    }),
    [["Kraeftig - Gruesse (2020) FLAC", "track"]],
  );

  const lemonade = admitted(
    [
      "Beyoncé feat. Kendrick Lamar - Lemonade (2016) MP3",
      "Beyonce - LEMONADE (2016)-NoGroup",
      "Lemonade Mouth - Original Soundtrack (2011)",
    ],
    { artistName: "Beyoncé", albumName: "Lemonade", trackName: "Formation" },
  );
  assert.deepEqual(lemonade.map(([title]) => title).sort(), [
    "Beyonce - LEMONADE (2016)-NoGroup",
    "Beyoncé feat. Kendrick Lamar - Lemonade (2016) MP3",
  ]);

  const soundtrack = admitted(
    [
      "VA-Guardians Of The Galaxy Awesome Mix Vol.1-OST-CD-FLAC-2014-CHS",
      "Guardians Of The Galaxy Awesome Mix Vol. 1-OST-2014-iTS",
      "Blue Swede - Hooked on a Feeling (1974)",
    ],
    {
      artistName: "Blue Swede",
      compilation: true,
      trackName: "Hooked on a Feeling",
      albumName: "Guardians of the Galaxy: Awesome Mix, Vol. 1: Original Motion Picture Soundtrack",
    },
  );
  assert.deepEqual(
    soundtrack.map(([, kind]) => kind),
    ["album", "album"],
  );

  const selfTitled = admitted(
    ["Portishead - Discography 1994-2008 FLAC", "Portishead - Portishead (1997) FLAC"],
    { artistName: "Portishead", albumName: "Portishead", trackName: "Humming" },
  );
  assert.deepEqual(
    selfTitled.map(([title]) => title),
    ["Portishead - Portishead (1997) FLAC"],
  );

  const otherAlbumByName = admitted(
    [
      "A New Found Glory-From The Screen To Your Stereo-16BIT-WEB-FLAC-2000-VEXED",
      "New Found Glory-New Found Glory-CD-FLAC-2000-FATHEAD",
    ],
    {
      artistName: "New Found Glory",
      artistAliases: ["A New Found Glory"],
      albumName: "New Found Glory",
      trackName: "Better Off Dead",
    },
  );
  assert.deepEqual(
    otherAlbumByName.map(([title]) => title),
    ["New Found Glory-New Found Glory-CD-FLAC-2000-FATHEAD"],
  );

  const sceneGroup = admitted(
    [
      "Julien Baker-Little Oblivions-OLE1632CD-CD-FLAC-2021-HOUND",
      "Julien Baker-Hound-WEB-FLAC-2026-ENRiCH",
    ],
    { artistName: "Julien Baker", albumName: "Hound", trackName: "Hound" },
  );
  assert.deepEqual(
    sceneGroup.map(([title]) => title),
    ["Julien Baker-Hound-WEB-FLAC-2026-ENRiCH"],
  );

  const namedInAlbum = admitted(["Queen II (1974) FLAC"], {
    artistName: "Queen",
    albumName: "Queen II",
    trackName: "White Queen",
  });
  assert.equal(namedInAlbum.length, 1);

  const bookends = admitted(
    ["Simon and Garfunkel - Bookends (1968) FLAC", "Simon & Garfunkel - Bookends (1968) MP3"],
    { artistName: "Simon & Garfunkel", albumName: "Bookends", trackName: "America" },
  );
  assert.equal(bookends.length, 2);
});

test("a Usenet single in another version is not offered for the original track", () => {
  const releases = admitted(
    [
      "Daft Punk Pharrell Williams Nile Rodgers-Get Lucky Daft Punk Remix -24BIT-WEBFLAC-2013-STASIAUDIO",
      "Daft Punk Pharrell Williams Nile Rodgers-Get Lucky Radio Edit -24BIT-WEBFLAC-2013-STASIAUDIO",
      "Daft Punk - Get Lucky (feat. Pharrell Williams) [2013] FLAC",
      "Daft Punk - Random Access Memories (2013) FLAC",
      "Daft Punk - Random Access Memories (Acoustic) (2013) FLAC",
      "Daft Punk - Random Access Memories Instrumentals (2013) FLAC",
      "Daft Punk - Random Access Memories (Remixes) WEB FLAC",
    ],
    { artistName: "Daft Punk", albumName: "Random Access Memories", trackName: "Get Lucky" },
  );
  assert.deepEqual(releases.map(([title, kind]) => `${kind}: ${title}`).sort(), [
    "album: Daft Punk - Random Access Memories (2013) FLAC",
    "track: Daft Punk - Get Lucky (feat. Pharrell Williams) [2013] FLAC",
  ]);

  const titleTrack = admitted(
    [
      "Michael Jackson - Thriller (Radio Edit) [Single] FLAC",
      "Michael Jackson - Thriller (1982) FLAC",
    ],
    { artistName: "Michael Jackson", albumName: "Thriller", trackName: "Thriller" },
  );
  assert.deepEqual(
    titleTrack.map(([title]) => title),
    ["Michael Jackson - Thriller (1982) FLAC"],
  );

  const oceanAvenue = [
    "Yellowcard - Ocean Avenue Acoustic (2013) FLAC",
    "Yellowcard - Ocean Avenue (2003) FLAC",
  ];
  const yellowcard = { artistName: "Yellowcard", trackName: "Way Away" };
  assert.deepEqual(admitted(oceanAvenue, { ...yellowcard, albumName: "Ocean Avenue" }), [
    ["Yellowcard - Ocean Avenue (2003) FLAC", "album"],
  ]);
  assert.deepEqual(admitted(oceanAvenue, { ...yellowcard, albumName: "Ocean Avenue Acoustic" }), [
    ["Yellowcard - Ocean Avenue Acoustic (2013) FLAC", "album"],
  ]);

  const alive = ["KISS - Alive! (Live) (1975) FLAC"];
  const kiss = { artistName: "KISS", albumName: "Alive!", trackName: "Deuce" };
  assert.deepEqual(admitted(alive, { ...kiss, secondaryTypes: ["Live"] }), [[alive[0], "album"]]);
  assert.deepEqual(admitted(alive, { ...kiss, secondaryTypes: [] }), []);

  assert.deepEqual(
    admitted(["Faith No More - Angel Dust (Deluxe Edition) FLAC"], {
      artistName: "Faith No More",
      albumName: "Angel Dust (Deluxe Edition)",
      trackName: "Easy (Live in Munich)",
    }),
    [["Faith No More - Angel Dust (Deluxe Edition) FLAC", "album"]],
  );

  const scene = admitted(
    [
      "Daft_Punk-Random_Access_Memories-WEB-2013-GRP",
      "Daft_Punk-Random_Access_Memories_Instrumentals-WEB-2013-GRP",
      "Daft_Punk-Random_Access_Memories_Remixes-WEB-2013-GRP",
      "Daft_Punk-Random_Access_Memories_(The_Remixes)-WEB-2013-GRP",
      "Daft_Punk-Random_Access_Memories_Live-WEB-2013-GRP",
      "Daft.Punk-Random.Access.Memories.Live.2013.FLAC-GRP",
    ],
    { artistName: "Daft Punk", albumName: "Random Access Memories", trackName: "Get Lucky" },
  );
  assert.deepEqual(scene, [["Daft_Punk-Random_Access_Memories-WEB-2013-GRP", "album"]]);
});

test("a Usenet release named for another version is not offered however its title notes it, for any track", () => {
  for (const trackName of ["First Song", "Album"]) {
    const context = { artistName: "The Band", albumName: "Album", trackName };
    assert.deepEqual(
      admitted(
        OTHER_VERSION_LABELS.map(([title]) => title),
        context,
      ),
      [],
      trackName,
    );
    assert.deepEqual(
      admitted(SAME_VERSION_LABELS, context)
        .map(([title]) => title)
        .toSorted(),
      SAME_VERSION_LABELS.toSorted(),
      trackName,
    );
  }
  assert.deepEqual(
    admitted(
      [
        "Live - Throwing Copper (1994) FLAC",
        "Live - Throwing Copper (Live at Woodstock 1999) FLAC",
      ],
      { artistName: "Lïve", albumName: "Throwing Copper", trackName: "Selling the Drama" },
    ),
    [["Live - Throwing Copper (1994) FLAC", "album"]],
  );
  assert.deepEqual(
    admitted(["Wings - Live and Let Die (1973) FLAC"], {
      artistName: "Wings",
      albumName: "Red Rose Speedway",
      trackName: "Live and Let Die",
    }),
    [["Wings - Live and Let Die (1973) FLAC", "track"]],
  );
  assert.deepEqual(
    admitted(
      ["The Band - Song (Live at Wembley) FLAC", "The Band - Album (Live at Wembley) FLAC"],
      { artistName: "The Band", albumName: "Album", trackName: "Song (Live at Wembley)" },
    ),
    [["The Band - Song (Live at Wembley) FLAC", "track"]],
  );

  const liveDisc = ["The Band - Album (Deluxe Edition) (Bonus Live Disc) FLAC"];
  const deluxe = { artistName: "The Band", albumName: "Album", trackName: "First Song" };
  const tracks = (...discs: string[][]) =>
    discs.flatMap((titles, disc) => titles.map((title) => ({ title, discNumber: disc + 1 })));
  assert.deepEqual(
    admitted(liveDisc, {
      ...deluxe,
      releaseTracks: tracks(
        ["First Song", "Second Song", "Third Song"],
        ["First Song (Live at Wembley)"],
      ),
    }),
    [[liveDisc[0], "album"]],
  );
  assert.deepEqual(
    admitted(liveDisc, { ...deluxe, releaseTracks: tracks(["First Song", "Second Song"]) }),
    [],
  );
  assert.deepEqual(
    admitted(["The Band - Album (Live at Wembley) FLAC", "The Band - Album [Live] FLAC"], {
      ...deluxe,
      releaseTracks: tracks([
        "First Song",
        "Second Song",
        "Third Song",
        "First Song (Live at the Troubadour)",
      ]),
    }),
    [],
  );
});

test("a compilation track takes a single by its own artist from Usenet", () => {
  const context = {
    artistName: "Various Artists",
    artistAliases: ["Blue Swede"],
    trackName: "Hooked on a Feeling",
    albumName: "Guardians of the Galaxy: Awesome Mix, Vol. 1",
  };
  assert.deepEqual(
    admitted(
      ["Blue Swede - Hooked on a Feeling (1974)", "Redbone - Come and Get Your Love (1974)"],
      context,
    ),
    [["Blue Swede - Hooked on a Feeling (1974)", "track"]],
  );
});

async function runUntilSettled(payload: UsenetPayload) {
  let result: UsenetResult = payload;
  while (["search", "download", "poll"].includes(result.phase)) result = await runPipeline(result);
  return result;
}

function trackReleases(artistName: string, downloadUrl: (indexerId: number) => string) {
  return [1, 2, 3, 4, 5].map((indexerId) =>
    releaseFixture({
      guid: `${artistName}-${indexerId}`,
      title: `${artistName} - Atomic MP3`,
      protocol: "usenet",
      downloadUrl: downloadUrl(indexerId),
      indexerId,
      indexer: `Indexer ${indexerId}`,
      size: 9 * 1024 * 1024,
      categories: [3010],
    }),
  );
}

test("an indexer that answers HTTP 429 gets no NZB request from any job until its Retry-After passes", async (t: import("vite-plus/test").TestContext) => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2000-01-01T12:00:00Z") });
  const requests: (string | undefined)[] = [];
  const server = await createMockHttpServer((req, res) => {
    requests.push(req.url);
    if (req.url?.startsWith("/1/")) {
      res.writeHead(429, {
        ...(!req.url?.includes("Three") && { "Retry-After": "600" }),
        "Content-Type": "text/xml",
      });
      res.end(
        '<error code="429" description="User configurable Indexer Grab Limit of 5 in last 24 hour(s) reached."/>',
      );
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<html><body>Not an NZB</body></html>");
  });
  t.onTestFinished(() => server.close());
  vi.spyOn(prowlarrClient, "getEnabledUsenetIndexers").mockImplementation(async () => []);
  vi.spyOn(prowlarrClient, "search").mockImplementation(async (query: string) => {
    const artistName = query.split(" ").slice(0, 2).join(" ");
    return trackReleases(
      artistName,
      (indexerId) => `${server.url}/${indexerId}/${artistName.replace(" ", "-")}`,
    ).filter(
      (release) =>
        release.indexerId !== null && release.indexerId <= (artistName === "Limited Two" ? 1 : 2),
    );
  });
  const run = (artistName: string) =>
    runUntilSettled({
      phase: "search",
      source: "usenet",
      jobId: createTrackedJob(
        downloadTracker,
        { artistName, trackName: "Atomic", durationMs: 230000 },
        "usenet-rate-limit",
      ),
    });

  const first = await run("Limited One");
  const second = await run("Limited Two");
  assert.deepEqual(requests, ["/1/Limited-One", "/2/Limited-One"]);
  assert.equal(first.error, "download failed: The indexer did not return an NZB file");
  assert.equal(
    second.error,
    "download failed: Indexer 1 has reached its NZB limit. Aurral will ask it again in 10 minutes.",
  );

  vi.advanceTimersByTime(601 * 1000);
  await run("Limited Three");
  assert.deepEqual(requests.slice(2), ["/1/Limited-Three", "/2/Limited-Three"]);

  vi.advanceTimersByTime(30 * 60 * 1000);
  await run("Limited Four");
  assert.deepEqual(requests.slice(4), ["/2/Limited-Four"]);
});

test("a track spends its two NZB grabs on indexers that answer, not on ones that are limited", async (t: import("vite-plus/test").TestContext) => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2000-01-02T12:00:00Z") });
  const requests: (string | undefined)[] = [];
  const server = await createMockHttpServer((req, res) => {
    requests.push(req.url);
    const retryAfter = new Map([
      ["1", "600"],
      ["2", "0"],
    ]).get(requireFixture((req.url || "/").split("/")[1]));
    if (retryAfter) {
      res.writeHead(429, { "Retry-After": retryAfter, "Content-Type": "text/xml" });
      res.end('<error code="429" description="Grab limit reached"/>');
      return;
    }
    res.writeHead(200, { "Content-Type": "application/x-nzb" });
    res.end('<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"></nzb>');
  });
  t.onTestFinished(() => server.close());
  vi.spyOn(prowlarrClient, "getEnabledUsenetIndexers").mockImplementation(async () => []);
  vi.spyOn(prowlarrClient, "search").mockImplementation(async (query: string) => {
    const artistName = query.split(" ").slice(0, 2).join(" ");
    return trackReleases(
      artistName,
      (indexerId) => `${server.url}/${indexerId}/${artistName.replace(" ", "-")}`,
    );
  });
  const appended = vi
    .spyOn(nzbgetClient, "appendNzb")
    .mockImplementation(async () => ({ nzbId: requests.length, nzbName: "Atomic" }));
  vi.spyOn(nzbgetClient, "getHistoryItem").mockImplementation(async (nzbId) => ({
    NZBID: Number(nzbId),
    Status: "FAILURE/HEALTH",
  }));
  vi.spyOn(nzbgetClient, "deleteQueueItem").mockImplementation(async () => true);
  vi.spyOn(nzbgetClient, "deleteHistoryItem").mockImplementation(async () => true);
  const run = (artistName: string) =>
    runUntilSettled({
      phase: "search",
      source: "usenet",
      jobId: createTrackedJob(
        downloadTracker,
        { artistName, trackName: "Atomic", durationMs: 230000 },
        "usenet-grab-slots",
      ),
    });

  const first = await run("Grab One");
  assert.deepEqual(requests, ["/1/Grab-One", "/2/Grab-One", "/3/Grab-One", "/4/Grab-One"]);
  assert.equal(first.error, "download failed: Usenet download failed: FAILURE/HEALTH");

  await run("Grab Two");
  assert.deepEqual(requests.slice(4), ["/2/Grab-Two", "/3/Grab-Two", "/4/Grab-Two"]);
  assert.equal(appended.mock.calls.length, 4);
});

test("a broken NZB and a Newznab error do not use up a track's downloads", async (t: import("vite-plus/test").TestContext) => {
  const requests: (string | undefined)[] = [];
  const server = await createMockHttpServer((req, res) => {
    requests.push(req.url);
    res.writeHead(200, { "Content-Type": "application/x-nzb" });
    res.end(
      ["1", "2"].includes(requireFixture((req.url || "/").split("/")[1]))
        ? '<?xml version="1.0"?><error code="300" description="No such item"/>'
        : '<?xml version="1.0"?><nz',
    );
  });
  t.onTestFinished(() => server.close());
  vi.spyOn(prowlarrClient, "getEnabledUsenetIndexers").mockImplementation(async () => []);
  vi.spyOn(prowlarrClient, "search").mockImplementation(async () =>
    trackReleases("Broken Grab", (indexerId) => `${server.url}/${indexerId}/broken`),
  );
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "Broken Grab", trackName: "Atomic", durationMs: 230000 },
    "usenet-broken-nzb",
  );

  const result = await runUntilSettled({ phase: "search", source: "usenet", jobId });

  assert.deepEqual(requests, ["/1/broken", "/2/broken", "/3/broken", "/4/broken", "/5/broken"]);
  assert.equal(result.error, "download failed: The indexer did not return an NZB file");
});

test("Usenet and Tidarr name the downloads their client's queue lists, listing each client once", async () => {
  const sabnzbd = vi.spyOn(sabnzbdClient, "queued").mockResolvedValue(
    new Map([
      ["SABnzbd_nzo_1", 42],
      ["7", 0],
    ]),
  );
  const nzbget = vi.spyOn(nzbgetClient, "queued").mockResolvedValue(
    new Map([
      ["7", 10],
      ["9", null],
    ]),
  );
  const tidarr = vi
    .spyOn(getDownloadClient("tidarr"), "queued")
    .mockResolvedValue(new Map([["album-2", 80]]));
  const ids = [
    "sabnzbd:SABnzbd_nzo_1",
    "sabnzbd:SABnzbd_nzo_2",
    "sabnzbd:9",
    "nzbget:7",
    "nzbget:8",
    "nzbget:9",
    "unknown:7",
    "SABnzbd_nzo_1",
  ];

  assert.deepEqual(
    await usenetSource.inFlight(ids),
    new Map([
      ["sabnzbd:SABnzbd_nzo_1", 42],
      ["nzbget:7", 10],
      ["nzbget:9", null],
    ]),
  );
  assert.deepEqual(
    await tidarrSource.inFlight(["tidarr:album-2", "tidarr:album-3"]),
    new Map([["tidarr:album-2", 80]]),
  );
  assert.equal(sabnzbd.mock.calls.length, 1);
  assert.equal(nzbget.mock.calls.length, 1);
  assert.equal(tidarr.mock.calls.length, 1);
});

test("a Usenet client that can't be listed names none of its downloads and leaves the others", async () => {
  vi.spyOn(sabnzbdClient, "queued").mockRejectedValue(new Error("SABnzbd is down"));
  vi.spyOn(nzbgetClient, "queued").mockResolvedValue(new Map([["7", null]]));
  const warned = vi.spyOn(logger, "warn");

  assert.deepEqual(
    await usenetSource.inFlight(["sabnzbd:SABnzbd_nzo_1", "nzbget:7", "nzbget:8"]),
    new Map([["nzbget:7", null]]),
  );
  assert.deepEqual(warned.mock.calls, []);
});

const LIGHTHOUSE = {
  artistName: "Erika Beispiel",
  trackName: "Nordwind",
  albumName: "Der Leuchtturm",
};

function manualSearchOf(
  source: typeof usenetSource,
  fields: Record<string, unknown>,
  track: { artistName?: string } = {},
) {
  const job = trackedJob(downloadTracker, createTrackedJob(downloadTracker, fields, "manual"));
  return (input?: string) =>
    source.albums.manualSearch(albumOf(null, job), { ...resolveTrack({}, job), ...track }, input);
}

test("manual Usenet search sends typed text as is, and artist and album without it", async () => {
  vi.spyOn(prowlarrClient, "getEnabledUsenetIndexers").mockResolvedValue([musicIndexer]);
  const search = vi.spyOn(prowlarrClient, "search").mockResolvedValue([]);
  const queries = () => search.mock.calls.map(([query, options]) => [query, options]);

  await manualSearchOf(usenetSource, LIGHTHOUSE)();
  await manualSearchOf(usenetSource, LIGHTHOUSE)("VA Der Leuchtturm (Live) Übersee");
  await manualSearchOf(usenetSource, { ...LIGHTHOUSE, albumName: null })();
  await assert.rejects(manualSearchOf(usenetSource, LIGHTHOUSE, { artistName: "" })(), {
    message: "Type a search text for this track",
  });

  assert.deepEqual(queries(), [
    ["Erika Beispiel Der Leuchtturm", { limit: 100 }],
    ["VA Der Leuchtturm (Live) Übersee", { limit: 100 }],
    ["Erika Beispiel Nordwind", { limit: 100 }],
  ]);
  search.mockRestore();
});

test("manual Tidarr search sends typed text as is, and artist and album without it", async () => {
  const search = vi.spyOn(getDownloadClient("tidarr"), "search").mockResolvedValue([]);

  await manualSearchOf(tidarrSource, LIGHTHOUSE)();
  await manualSearchOf(tidarrSource, LIGHTHOUSE)("Der Leuchtturm");

  assert.deepEqual(
    search.mock.calls.map(([query]) => query),
    ["Erika Beispiel Der Leuchtturm", "Der Leuchtturm"],
  );
  search.mockRestore();
});
