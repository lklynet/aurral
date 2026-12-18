import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  createMockHttpServer,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";
import { requireFixture } from "../playlists/fixtures.ts";

const [
  isolatedState,
  { isSearchComplete, isSearchInProgress, slskdClient },
  { recordSlskdTransferOutcome, getSlskdCleanupTargets },
  { dbOps },
  { db },
] = await setupIsolatedBackend(
  "slskd-client",
  () => import("../../backend/services/slskdClient.ts"),
  () => import("../../backend/services/slskdTransferHistory.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/config/db-sqlite.ts"),
);

beforeEach(() => {
  resetDatabase(db);
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("ambiguous creation failure cleans only its owned search and retains failed cleanup", async () => {
  const { SlskdClient } = await import("../../backend/services/slskdClient.ts");
  const deleted: (string | undefined)[] = [];
  const owned = new Set();
  const mock = await createMockHttpServer((request, response) => {
    request.resume();
    if (request.method === "DELETE") deleted.push(request.url);
    response.writeHead(502);
    response.end();
  });
  try {
    const client = new SlskdClient({ url: mock.url });
    await assert.rejects(
      client.createSearch("Artist First", {
        id: "uncertain-owned",
        onSearchCreated: (id) => owned.add(id),
        onSearchSettled: (id) => owned.delete(id),
      }),
      /502/,
    );
    assert.deepEqual(deleted, []);
    assert.deepEqual([...owned], ["uncertain-owned"]);
  } finally {
    await mock.close();
  }
});

test("cancellation during creation stops a search accepted before its response", async () => {
  const { SlskdClient } = await import("../../backend/services/slskdClient.ts");
  const controller = new AbortController();
  const owned = new Set();
  const deleted: (string | undefined)[] = [];
  let cancelled = false;
  const mock = await createMockHttpServer((request, response) => {
    request.resume();
    if (request.method === "POST") {
      controller.abort();
      return;
    }
    if (request.method === "GET") {
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          state: cancelled ? "Completed, Cancelled" : "InProgress",
          endedAt: cancelled ? "2026-11-05T12:00:00Z" : null,
        }),
      );
    } else if (request.method === "PUT") {
      cancelled = true;
      response.writeHead(200);
      response.end();
    } else {
      deleted.push(request.url);
      response.writeHead(204);
      response.end();
    }
  });
  try {
    const client = new SlskdClient({ url: mock.url });
    await assert.rejects(
      client.createSearch("Artist First", {
        id: "cancelled-create",
        signal: controller.signal,
        onSearchCreated: (id) => owned.add(id),
        onSearchSettled: (id) => owned.delete(id),
      }),
    );
    assert.deepEqual(deleted, ["/api/v0/searches/cancelled-create"]);
    assert.equal(owned.size, 0);
  } finally {
    await mock.close();
  }
});

test("slskd search state helpers recognize active and completed searches", () => {
  assert.equal(isSearchInProgress({ state: "Requested" }), true);
  assert.equal(isSearchInProgress({ state: "InProgress" }), true);
  assert.equal(isSearchInProgress({ state: "Queued" }), true);
  assert.equal(isSearchInProgress({ state: "InProgress, Completed" }), false);
  assert.equal(isSearchInProgress({ isComplete: true }), false);
  assert.equal(isSearchComplete({ state: "Completed" }), true);
  assert.equal(isSearchComplete({ state: "InProgress, Completed" }), true);
  assert.equal(isSearchComplete({ isComplete: true }), true);
  assert.equal(isSearchComplete({ state: "InProgress" }), false);
  assert.equal(isSearchComplete({ state: "Requested" }), false);
});

test("testConnection explains an unavailable Soulseek connection without leaking its enum state", async () => {
  const originalSettings = dbOps.getSettings();
  const mock = await createMockHttpServer((request, response) => {
    request.resume();
    if (request.method === "GET" && request.url === "/api/v0/application") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ server: { state: "None", isConnected: false } }));
      return;
    }
    if (request.method === "GET" && request.url === "/api/v0/options") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ directories: { downloads: "/mock-slskd-downloads" } }));
      return;
    }
    response.writeHead(404);
    response.end();
  });

  dbOps.updateSettings({
    ...originalSettings,
    integrations: {
      ...(originalSettings.integrations || {}),
      slskd: { url: mock.url, apiKey: "test-key" },
    },
  });

  try {
    const result = await slskdClient.testConnection({ force: true });
    assert.equal(
      result.message,
      "slskd is reachable, but it is not connected to Soulseek. Open slskd and connect to the Soulseek server.",
    );
  } finally {
    dbOps.updateSettings(originalSettings);
    await mock.close();
    assert.equal(slskdClient.getStatus().downloadPath, null);
  }
});

test("testConnection reports slskd as not connected while Soulseek is still logging in", async () => {
  const originalSettings = dbOps.getSettings();
  const mock = await createMockHttpServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify(
        request.url === "/api/v0/application"
          ? {
              server: {
                state: "Connected, LoggingIn",
                isConnected: true,
                isLoggedIn: false,
                isLoggingIn: true,
              },
            }
          : { directories: { downloads: "/mock-slskd-downloads" } },
      ),
    );
  });
  dbOps.updateSettings({
    ...originalSettings,
    integrations: { ...(originalSettings.integrations || {}), slskd: { url: mock.url } },
  });

  try {
    const result = await slskdClient.testConnection({ force: true });
    assert.equal(result.connected, false);
    assert.equal(result.warning, true);
    assert.equal(slskdClient.getStatus().connected, false);
  } finally {
    dbOps.updateSettings(originalSettings);
    await mock.close();
  }
});

test("testConnection does not let an older request replace the active cache", async () => {
  const originalSettings = dbOps.getSettings();
  let oldRequestCount = 0;
  let resolveOldRequests!: () => void;
  let releaseOldRequests!: () => void;
  const oldRequestsReady = new Promise<void>((resolve) => {
    resolveOldRequests = resolve;
  });
  const oldRequestsReleased = new Promise<void>((resolve) => {
    releaseOldRequests = resolve;
  });
  let oldResultPromise: ReturnType<typeof slskdClient.testConnection> | null = null;
  const mock = await createMockHttpServer(async (request, response) => {
    request.resume();
    const isOldRequest = request.headers["x-api-key"] === "old-key";
    if (isOldRequest) {
      oldRequestCount += 1;
      if (oldRequestCount === 2) resolveOldRequests();
      await oldRequestsReleased;
    }

    response.writeHead(200, { "content-type": "application/json" });
    if (request.url === "/api/v0/application") {
      response.end(
        JSON.stringify({
          server: isOldRequest
            ? { state: "None", isConnected: false }
            : { state: "Connected, LoggedIn", isConnected: true, isLoggedIn: true },
        }),
      );
      return;
    }
    if (request.url === "/api/v0/options") {
      response.end(
        JSON.stringify({
          directories: {
            downloads: isOldRequest ? "/old-downloads" : "/new-downloads",
          },
        }),
      );
      return;
    }
    response.writeHead(404);
    response.end();
  });

  try {
    dbOps.updateSettings({
      ...originalSettings,
      integrations: {
        ...(originalSettings.integrations || {}),
        slskd: { url: mock.url, apiKey: "old-key" },
      },
    });
    oldResultPromise = slskdClient.testConnection({ force: true });
    await oldRequestsReady;

    dbOps.updateSettings({
      ...originalSettings,
      integrations: {
        ...(originalSettings.integrations || {}),
        slskd: { url: mock.url, apiKey: "new-key" },
      },
    });
    const newResult = await slskdClient.testConnection({ force: true });
    assert.equal(newResult.connected, true);
    assert.equal(newResult.downloadPath, "/new-downloads");

    releaseOldRequests();
    await oldResultPromise;
    assert.deepEqual(slskdClient.getStatus(), {
      configured: true,
      connected: true,
      downloadPath: "/new-downloads",
      serverState: "Connected, LoggedIn",
    });
  } finally {
    releaseOldRequests();
    if (oldResultPromise) await oldResultPromise.catch(() => {});
    dbOps.updateSettings(originalSettings);
    await mock.close();
  }
});

test("flattenSearchResults reads files and lockedFiles payloads", () => {
  const results = slskdClient.flattenSearchResults({
    responses: [
      {
        username: "peerOne",
        files: [
          {
            filename: "Artist\\Album\\01 - Track.flac",
            size: 123,
          },
        ],
        lockedFiles: [
          {
            filename: "Artist\\Album\\02 - Bonus.flac",
            size: 456,
          },
        ],
        hasFreeUploadSlot: true,
        uploadSpeed: 250000,
      },
    ],
  });

  assert.equal(results.length, 2);
  assert.equal(results[0]?.user, "peerOne");
  assert.equal(results[0]?.file, "Artist\\Album\\01 - Track.flac");
  assert.equal(results[1]?.file, "Artist\\Album\\02 - Bonus.flac");
  assert.equal(results[0]?.slots, 1);
  assert.equal(results[0]?.speed, 250000);
  assert.equal(results[0]?.locked, false);
  assert.equal(results[1]?.locked, true);
});

test("waitForSearch treats a polling failure during cancellation as a cancelled search", async () => {
  const originalGetSearch = slskdClient.getSearch.bind(slskdClient);
  const originalDeleteSearch = slskdClient.deleteSearch.bind(slskdClient);
  let cancellationRequested = false;
  let rejectSearchRequest!: (error: Error) => void;
  let deletedId: string | null = null;
  let notifySearchRequestStarted!: () => void;
  const searchRequestStarted = new Promise<void>((resolve) => {
    notifySearchRequestStarted = resolve;
  });

  try {
    slskdClient.getSearch = async () => {
      notifySearchRequestStarted();
      return new Promise<Awaited<ReturnType<typeof slskdClient.getSearch>>>((resolve, reject) => {
        rejectSearchRequest = reject;
      });
    };
    slskdClient.deleteSearch = async (searchId) => {
      deletedId = searchId;
      return true;
    };

    const waiting = slskdClient.waitForSearch("search-cancel-in-flight", undefined, {
      shouldCancel: () => cancellationRequested,
    });
    await searchRequestStarted;
    cancellationRequested = true;
    rejectSearchRequest(new Error("slskd search status failed: HTTP 404"));

    assert.equal(await waiting, null);
    assert.equal(deletedId, "search-cancel-in-flight");
  } finally {
    slskdClient.getSearch = originalGetSearch;
    slskdClient.deleteSearch = originalDeleteSearch;
  }
});

test("waitForSearch cancels before polling when cancellation is already requested", async () => {
  const originalGetSearch = slskdClient.getSearch.bind(slskdClient);
  const originalDeleteSearch = slskdClient.deleteSearch.bind(slskdClient);
  let getSearchCalls = 0;
  let deletedId: string | null = null;

  try {
    slskdClient.getSearch = async () => {
      getSearchCalls += 1;
      return {};
    };
    slskdClient.deleteSearch = async (searchId) => {
      deletedId = searchId;
      return true;
    };

    assert.equal(
      await slskdClient.waitForSearch("search-already-cancelled", undefined, {
        shouldCancel: () => true,
      }),
      null,
    );
    assert.equal(getSearchCalls, 0);
    assert.equal(deletedId, "search-already-cancelled");
  } finally {
    slskdClient.getSearch = originalGetSearch;
    slskdClient.deleteSearch = originalDeleteSearch;
  }
});

test("waitForSearch preserves polling errors while stopping its owned search", async () => {
  const originalGetSearch = slskdClient.getSearch.bind(slskdClient);
  const originalDeleteSearch = slskdClient.deleteSearch.bind(slskdClient);
  const pollingError = new Error("slskd unavailable");
  let deleted = false;

  try {
    slskdClient.getSearch = async () => {
      throw pollingError;
    };
    slskdClient.deleteSearch = async () => {
      deleted = true;
      return true;
    };

    await assert.rejects(
      slskdClient.waitForSearch("search-failed", undefined, {
        shouldCancel: () => false,
      }),
      (error) => error === pollingError,
    );
    assert.equal(deleted, true);
  } finally {
    slskdClient.getSearch = originalGetSearch;
    slskdClient.deleteSearch = originalDeleteSearch;
  }
});

test("createSearch sends slskd search timeout in milliseconds", async () => {
  const originalSettings = dbOps.getSettings();
  let requestBody: { id: string; searchTimeout: number } | undefined;
  const mock = await createMockHttpServer(async (request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk.toString();
    });
    request.on("end", () => {
      if (request.method === "POST" && request.url === "/api/v0/searches") {
        requestBody = JSON.parse(body);
        response.writeHead(201, { "content-type": "application/json" });
        response.end(JSON.stringify({ id: requestBody?.id }));
        return;
      }
      response.writeHead(404);
      response.end();
    });
  });

  dbOps.updateSettings({
    ...originalSettings,
    integrations: {
      ...(originalSettings.integrations || {}),
      slskd: {
        url: mock.url,
        apiKey: "test-key",
      },
    },
  });

  try {
    await slskdClient.createSearch("Equipment Wet Mulch", {
      id: "00000000-0000-4000-8000-000000000003",
      searchTimeoutMs: 120000,
    });
    assert.ok(requestBody != null);
    assert.equal(requestBody.searchTimeout, 120000);
  } finally {
    dbOps.updateSettings(originalSettings);
    await mock.close();
  }
});

test("enqueueBatch rejects slskd all-failed enqueue responses", async () => {
  const originalSettings = dbOps.getSettings();
  const mock = await createMockHttpServer(async (request, response) => {
    request.resume();
    if (request.method === "POST" && request.url === "/api/v0/transfers/downloads/peer") {
      response.writeHead(201, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          enqueued: [],
          failed: ["Artist/Album/Locked.flac"],
        }),
      );
      return;
    }
    response.writeHead(404);
    response.end();
  });

  dbOps.updateSettings({
    ...originalSettings,
    integrations: {
      ...(originalSettings.integrations || {}),
      slskd: {
        url: mock.url,
        apiKey: "test-key",
      },
    },
  });

  try {
    await assert.rejects(
      () =>
        slskdClient.enqueueBatch({
          username: "peer",
          files: [{ filename: "Artist/Album/Locked.flac", size: 123 }],
        }),
      /Artist\/Album\/Locked\.flac/,
    );
  } finally {
    dbOps.updateSettings(originalSettings);
    await mock.close();
  }
});

test("enqueueBatch uses current slskd download endpoint", async () => {
  const originalSettings = dbOps.getSettings();
  const transferId = "00000000-0000-4000-8000-000000000002";
  const calls: { method: string | undefined; url: string | undefined; body: string }[] = [];
  const mock = await createMockHttpServer(async (request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk.toString();
    });
    request.on("end", () => {
      calls.push({ method: request.method, url: request.url, body });
      if (request.method === "POST" && request.url === "/api/v0/transfers/downloads/peer") {
        response.writeHead(201, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            enqueued: [
              {
                id: transferId,
                username: "peer",
                filename: "Artist/Album/Open.flac",
                state: "Queued, Locally",
              },
            ],
            failed: [],
          }),
        );
        return;
      }
      response.writeHead(404);
      response.end();
    });
  });

  dbOps.updateSettings({
    ...originalSettings,
    integrations: {
      ...(originalSettings.integrations || {}),
      slskd: {
        url: mock.url,
        apiKey: "test-key",
      },
    },
  });

  try {
    const result = await slskdClient.enqueueBatch({
      username: "peer",
      files: [{ filename: "Artist/Album/Open.flac", size: 123 }],
    });
    assert.equal(result.transferId, transferId);
    assert.deepEqual(
      calls.map((call) => call.url),
      ["/api/v0/transfers/downloads/peer"],
    );
    assert.deepEqual(JSON.parse(requireFixture(calls[0]).body), [
      { filename: "Artist/Album/Open.flac", size: 123 },
    ]);
  } finally {
    dbOps.updateSettings(originalSettings);
    await mock.close();
  }
});

test("listDownloads flattens every user's directories into one list of transfers", async () => {
  const originalSettings = dbOps.getSettings();
  const urls: (string | undefined)[] = [];
  const mock = await createMockHttpServer((request, response) => {
    urls.push(request.url);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify([
        {
          username: "peer-a",
          directories: [
            {
              directory: "Music\\Album One",
              fileCount: 2,
              files: [
                {
                  id: "a-1",
                  username: "peer-a",
                  state: "Completed, Succeeded",
                  bytesTransferred: 10,
                },
                { id: "a-2", username: "peer-a", state: "Queued, Remotely", bytesTransferred: 0 },
              ],
            },
            {
              directory: "Music\\Album Two",
              fileCount: 1,
              files: [{ id: "a-3", state: "InProgress" }],
            },
          ],
        },
        {
          username: "peer-b",
          directories: [
            { directory: "Other", fileCount: 1, files: [{ id: "b-1", state: "Requested" }] },
          ],
        },
        { username: "peer-c", directories: [] },
      ]),
    );
  });
  dbOps.updateSettings({
    ...originalSettings,
    integrations: {
      ...(originalSettings.integrations || {}),
      slskd: { url: mock.url, apiKey: "k" },
    },
  });

  try {
    const transfers = await slskdClient.listDownloads();
    assert.deepEqual(
      transfers.map(({ id, state }) => [id, state]),
      [
        ["a-1", "Completed, Succeeded"],
        ["a-2", "Queued, Remotely"],
        ["a-3", "InProgress"],
        ["b-1", "Requested"],
      ],
    );
    assert.equal(transfers[0]?.bytesTransferred, 10);
    assert.deepEqual(urls, ["/api/v0/transfers/downloads"]);
  } finally {
    dbOps.updateSettings(originalSettings);
    await mock.close();
  }
});

test("cleanupAfterRun removes Aurral-owned searches and transfers", async () => {
  const originalSettings = dbOps.getSettings();
  const calls: { method: string | undefined; url: string | undefined }[] = [];
  const mock = await createMockHttpServer((request, response) => {
    calls.push({ method: request.method, url: request.url });
    if (
      request.method === "GET" &&
      request.url === "/api/v0/searches/search-owned?includeResponses=false"
    ) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ state: "Completed", endedAt: "2026-11-05T12:00:00Z" }));
      return;
    }
    if (request.method === "PUT" && request.url === "/api/v0/searches/search-owned") {
      response.writeHead(200);
      response.end();
      return;
    }
    if (request.method === "DELETE" && request.url === "/api/v0/searches/search-owned") {
      response.writeHead(204);
      response.end();
      return;
    }
    if (
      request.method === "DELETE" &&
      request.url === "/api/v0/transfers/downloads/peer/transfer-owned?remove=true"
    ) {
      response.writeHead(204);
      response.end();
      return;
    }
    response.writeHead(404);
    response.end();
  });

  dbOps.updateSettings({
    ...originalSettings,
    integrations: {
      ...(originalSettings.integrations || {}),
      slskd: {
        url: mock.url,
        apiKey: "test-key",
      },
    },
  });

  try {
    recordSlskdTransferOutcome({
      job: {
        id: "job-owned",
        artistName: "Artist",
        trackName: "Track",
        albumName: "Album",
      },
      candidate: {
        raw: {
          user: "peer",
          file: "Artist/Album/Track.flac",
        },
      },
      status: "success",
      searchIds: ["search-owned"],
      transferId: "transfer-owned",
    });
    const result = await slskdClient.cleanupAfterRun();
    assert.ok("searchesRemoved" in result);
    assert.equal(result.searchesRemoved, 1);
    assert.equal(result.transfersRemoved, 1);
    assert.equal(result.downloadsRemoved, true);
    assert.deepEqual(result.cleanedSearchIds, ["search-owned"]);
    assert.deepEqual(
      calls.map((call) => `${call.method} ${call.url}`),
      [
        "PUT /api/v0/searches/search-owned",
        "GET /api/v0/searches/search-owned?includeResponses=false",
        "DELETE /api/v0/searches/search-owned",
        "DELETE /api/v0/transfers/downloads/peer/transfer-owned?remove=true",
      ],
    );
  } finally {
    dbOps.updateSettings(originalSettings);
    await mock.close();
  }
});

test("deleteSearch cancels a running search and deletes it only after slskd finalizes it", async () => {
  const calls: string[] = [];
  let pendingPolls = 1;
  const mock = await createMockHttpServer((request, response) => {
    request.resume();
    calls.push(`${request.method} ${request.url}`);
    response.setHeader("content-type", "application/json");
    if (request.method === "GET") {
      const finalized = calls.includes("PUT /api/v0/searches/running") && pendingPolls-- <= 0;
      response.end(
        JSON.stringify({
          state: "Completed, Cancelled",
          endedAt: finalized ? "2026-11-05T12:00:00Z" : null,
        }),
      );
      return;
    }
    response.writeHead(request.method === "DELETE" ? 204 : 200);
    response.end();
  });
  try {
    const { SlskdClient } = await import("../../backend/services/slskdClient.ts");
    assert.equal(await new SlskdClient({ url: mock.url }).deleteSearch("running"), true);
    assert.deepEqual(calls, [
      "PUT /api/v0/searches/running",
      "GET /api/v0/searches/running?includeResponses=false",
      "GET /api/v0/searches/running?includeResponses=false",
      "DELETE /api/v0/searches/running",
    ]);
  } finally {
    await mock.close();
  }
});

test("deleteSearch deletes a search slskd still lists as running well after cancelling it", async () => {
  const calls: string[] = [];
  let clockOffset = 0;
  const now = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => now() + clockOffset);
  const mock = await createMockHttpServer((request, response) => {
    request.resume();
    calls.push(`${request.method} ${request.url}`);
    response.setHeader("content-type", "application/json");
    if (request.method === "GET") {
      if (request.url?.includes("orphaned")) clockOffset = 10_000;
      response.end(JSON.stringify({ state: "InProgress", endedAt: null }));
      return;
    }
    response.writeHead(request.method === "DELETE" ? 204 : 200);
    response.end();
  });
  try {
    const { SlskdClient } = await import("../../backend/services/slskdClient.ts");
    const client = new SlskdClient({ url: mock.url });
    assert.equal(await client.deleteSearch("settling", { timeoutMs: 500 }), false);
    assert.ok(!calls.includes("DELETE /api/v0/searches/settling"));
    assert.equal(await client.deleteSearch("orphaned"), true);
    assert.equal(calls.at(-1), "DELETE /api/v0/searches/orphaned");
  } finally {
    vi.mocked(Date.now).mockRestore();
    await mock.close();
  }
});

test("cleanupAfterRun retains history targets when search finalization cannot be confirmed", async () => {
  const originalSettings = dbOps.getSettings();
  const mock = await createMockHttpServer((request, response) => {
    request.resume();
    response.writeHead(request.method === "GET" ? 200 : 502, {
      "content-type": "application/json",
    });
    response.end(JSON.stringify({ state: "Queued", endedAt: null }));
  });
  dbOps.updateSettings({
    ...originalSettings,
    integrations: { ...originalSettings.integrations, slskd: { url: mock.url } },
  });
  try {
    recordSlskdTransferOutcome({
      job: { id: "pending-cleanup", artistName: "Artist", trackName: "Track" },
      candidate: { raw: { user: "peer", file: "Track.flac" } },
      status: "success",
      searchIds: ["still-finalizing"],
    });
    const result = await slskdClient.cleanupAfterRun();
    assert.ok("searchesRemoved" in result);
    assert.equal(result.searchesRemoved, 0);
    assert.deepEqual(getSlskdCleanupTargets().searchIds, ["still-finalizing"]);
  } finally {
    dbOps.updateSettings(originalSettings);
    await mock.close();
  }
});

test("flattenSearchResults preserves the slskd-advertised length in seconds", () => {
  const results = slskdClient.flattenSearchResults({
    responses: [
      {
        username: "peerOne",
        files: [
          { filename: "Artist/Album/01 - Track.mp3", size: 8000000, length: 226 },
          { filename: "Artist/Album/02 - NoLength.mp3", size: 7000000 },
        ],
      },
    ],
  });

  assert.equal(results.length, 2);
  assert.equal(results[0]?.length, 226);
  assert.equal(requireFixture(results[1]).length, null);
});

test("flattenSearchResults does not fall back to length when size is absent", () => {
  const results = slskdClient.flattenSearchResults({
    responses: [
      {
        username: "peerOne",
        files: [{ filename: "Artist/Album/03 - Sizeless.mp3", length: 226 }],
      },
    ],
  });

  assert.equal(results.length, 1);
  assert.equal(results[0]?.size, 0);
  assert.equal(results[0]?.length, 226);
});

test("waitForSearch stops its owned active search when collection is sufficient", async () => {
  const snapshot = {
    state: "InProgress",
    responses: [{ username: "peer", files: [{ filename: "Artist/Album/First.flac" }] }],
  };
  const deleted: string[] = [];
  vi.spyOn(slskdClient, "getSearch").mockImplementation(async () => snapshot);
  vi.spyOn(slskdClient, "deleteSearch").mockImplementation(async (id) => {
    deleted.push(id);
    return true;
  });
  const result = await slskdClient.waitForSearch("owned-early-search", 1000, {
    earlyExitWhen: () => true,
  });
  assert.deepEqual(result, snapshot);
  assert.deepEqual(deleted, ["owned-early-search"]);
});

test("failed search deletion retains ownership and collected files", async () => {
  const snapshot = {
    state: "InProgress",
    responses: [{ username: "peer", files: [{ filename: "First.flac" }] }],
  };
  const settled: string[] = [];
  vi.spyOn(slskdClient, "getSearch").mockImplementation(async () => snapshot);
  vi.spyOn(slskdClient, "deleteSearch").mockImplementation(async () => false);
  const result = await slskdClient.waitForSearch("failed-delete", 1000, {
    earlyExitWhen: () => true,
    onSearchSettled: (id) => settled.push(id),
  });
  assert.equal(slskdClient.flattenSearchResults(result).length, 1);
  assert.deepEqual([...settled], []);
});

test("searchQuery passes its operation deadline through creation and collection", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1000 });
  let postedBody: { id: string; searchTimeout: number } | undefined;
  let searchId;
  const server = await createMockHttpServer((req, res) => {
    if (req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        postedBody = JSON.parse(body);
        searchId = postedBody?.id;
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end("{}");
      });
    } else {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          state: "Completed",
          endedAt: "2026-01-01T00:00:00Z",
          responses: [{ username: "peer", files: [{ filename: "First.flac" }] }],
        }),
      );
    }
  });
  const { SlskdClient } = await import("../../backend/services/slskdClient.ts");
  const client = new SlskdClient({ enabled: true, url: server.url });
  const registered: string[] = [];
  const settled: string[] = [];
  try {
    const result = await client.searchQuery("First", {
      timeoutMs: 120000,
      onSearchCreated: (id) => registered.push(id),
      onSearchSettled: (id) => settled.push(id),
    });
    assert.equal(result.length, 1);
    assert.ok(postedBody != null);
    assert.equal(postedBody.searchTimeout, 15000);
    assert.ok(searchId);
    assert.ok(registered.includes(searchId));
    assert.deepEqual(settled, [searchId]);
  } finally {
    await server.close();
  }
});

test("completed search cleanup failure retains ownership", async () => {
  const { SlskdClient } = await import("../../backend/services/slskdClient.ts");
  const client = new SlskdClient({
    enabled: true,
    url: "http://service.invalid",
  });
  vi.spyOn(client, "getSearch").mockImplementation(async () => ({
    state: "Completed",
    responses: [],
  }));
  vi.spyOn(client, "deleteSearch").mockImplementation(async () => false);
  let settled = false;
  await client.waitForSearch("completed-retained", 1000, {
    onSearchSettled: () => {
      settled = true;
    },
  });
  assert.equal(settled, false);
});

test("cancellation interrupts an in-flight Soulseek HTTP request", { timeout: 3000 }, async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now: Date.now() });
  let cancelled = false;
  let notifyPoll!: () => void;
  const pollStarted = new Promise<void>((resolve) => {
    notifyPoll = resolve;
  });
  const deleted: (string | undefined)[] = [];
  let searchCancelled = false;
  const server = await createMockHttpServer((req, res) => {
    if (req.method === "GET" && req.url?.endsWith("includeResponses=false")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          state: searchCancelled ? "Completed, Cancelled" : "InProgress",
          endedAt: searchCancelled ? "2026-11-05T12:00:00Z" : null,
        }),
      );
    } else if (req.method === "GET") notifyPoll();
    else if (req.method === "PUT") {
      searchCancelled = true;
      res.writeHead(200);
      res.end();
    } else {
      deleted.push(req.url);
      res.writeHead(204);
      res.end();
    }
  });
  const { SlskdClient } = await import("../../backend/services/slskdClient.ts");
  const client = new SlskdClient({ enabled: true, url: server.url });
  try {
    const pending = client.waitForSearch("cancel-http", 60000, { shouldCancel: () => cancelled });
    await pollStarted;
    cancelled = true;
    vi.advanceTimersByTime(100);
    assert.equal(await pending, null);
    assert.deepEqual(deleted, ["/api/v0/searches/cancel-http"]);
  } finally {
    await server.close();
  }
});

test("getEvents reads the download completions slskd stores as JSON text", async () => {
  const { SlskdClient } = await import("../../backend/services/slskdClient.ts");
  const transfer = {
    id: "transfer-1",
    username: "peer",
    filename: "Artist\\Album\\01 - Track.flac",
    state: "Completed, Succeeded",
  };
  const mock = await createMockHttpServer((request, response) => {
    request.resume();
    response.setHeader("content-type", "application/json");
    response.setHeader("x-total-count", "40");
    response.end(
      JSON.stringify([
        { type: "PrivateMessageReceived", data: JSON.stringify({ message: "hello" }) },
        {
          type: "DownloadFileComplete",
          data: JSON.stringify({ transfer, localFilename: "/downloads/Album/01 - Track.flac" }),
        },
        {
          type: "DownloadDirectoryComplete",
          data: JSON.stringify({ username: "peer", remoteDirectoryName: "Artist\\Album" }),
        },
        { type: "DownloadFileComplete", data: "{not json" },
      ]),
    );
  });
  try {
    const client = new SlskdClient({ url: mock.url });
    const { events, count, totalCount } = await client.getEvents(10, 50);
    assert.deepEqual(
      events.map((event) =>
        event.type === "DownloadFileComplete"
          ? event.data.transfer.id
          : event.data.remoteDirectoryName,
      ),
      ["transfer-1", "Artist\\Album"],
    );
    const [fileEvent] = events;
    assert.ok(fileEvent !== undefined);
    assert.equal(
      fileEvent.type === "DownloadFileComplete" ? fileEvent.data.localFilename : null,
      "/downloads/Album/01 - Track.flac",
    );
    assert.deepEqual([count, totalCount], [4, 40]);
  } finally {
    await mock.close();
  }
});

test("getEvents drops history predating the download before filtering out unrelated events", async () => {
  const { SlskdClient } = await import("../../backend/services/slskdClient.ts");
  const mock = await createMockHttpServer((_, res) => {
    res.writeHead(200, { "content-type": "application/json", "x-total-count": "103" });
    res.end(
      JSON.stringify([
        { type: "PrivateMessageReceived" },
        ...["new", "old"].map((id) => ({
          type: "DownloadFileComplete",
          data: JSON.stringify({ transfer: { id } }),
        })),
      ]),
    );
  });
  try {
    const client = new SlskdClient({ url: mock.url });
    const page = await client.getEvents(0, 100, 101);
    assert.equal(page.count, 2);
    assert.deepEqual(
      page.events.map((event) => event.data),
      [{ transfer: { id: "new" } }],
    );
  } finally {
    await mock.close();
  }
});

test("getEvents reads the numeric transfer state slskd 0.24.4 and older store in events", async () => {
  const { SlskdClient } = await import("../../backend/services/slskdClient.ts");
  const mock = await createMockHttpServer((request, response) => {
    request.resume();
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify([
        {
          type: "DownloadFileComplete",
          data: JSON.stringify({ transfer: { id: "transfer-1", state: 48 } }),
        },
        {
          type: "DownloadFileComplete",
          data: JSON.stringify({ transfer: { id: "transfer-2", state: 0 } }),
        },
      ]),
    );
  });
  try {
    const { events } = await new SlskdClient({ url: mock.url }).getEvents(0, 50);
    assert.deepEqual(
      events.map((event) =>
        event.type === "DownloadFileComplete" ? event.data.transfer.state : null,
      ),
      ["Completed, Succeeded", "None"],
    );
  } finally {
    await mock.close();
  }
});

test("getEvents names the field that made slskd's download event unreadable", async () => {
  const { SlskdClient } = await import("../../backend/services/slskdClient.ts");
  const { logger } = await import("../../backend/services/logger.ts");
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
  const mock = await createMockHttpServer((request, response) => {
    request.resume();
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify([
        { type: "DownloadFileComplete", data: JSON.stringify({ transfer: { id: null } }) },
      ]),
    );
  });
  try {
    await new SlskdClient({ url: mock.url }).getEvents();
    const skipped = warn.mock.calls.find(([, message]) => message.startsWith("Skipped slskd"));
    assert.match(JSON.stringify(skipped), /at data\.transfer\.id/);
  } finally {
    warn.mockRestore();
    await mock.close();
  }
});

test("a search that reaches its deadline mid-request does not report slskd as failing", async () => {
  const { onRequestFailure } = await import("../../lib/http.ts");
  const failures: string[] = [];
  onRequestFailure(({ url }) => failures.push(url));
  const deadline = new AbortController();
  const cutoff = Date.now() + 5000;
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const requests: string[] = [];
  const server = await createMockHttpServer((req, res) => {
    requests.push(req.method ?? "");
    if (requests.length === 1 && req.method === "GET") {
      vi.spyOn(Date, "now").mockReturnValue(cutoff);
      deadline.abort(new DOMException("Deadline", "TimeoutError"));
      return;
    }
    res.writeHead(req.method === "PUT" ? 204 : 404);
    res.end();
  });
  const { SlskdClient } = await import("../../backend/services/slskdClient.ts");
  const client = new SlskdClient({ enabled: true, url: server.url });
  try {
    assert.equal(
      await client.waitForSearch("deadline", 5000, { queued: false, deadline: cutoff }),
      null,
    );
    assert.deepEqual(requests, ["GET", "PUT", "GET"]);
    assert.deepEqual(failures, []);
  } finally {
    onRequestFailure(() => {});
    await server.close();
  }
});

test("flattenSearchResults keeps the bit depth and sample rate slskd advertises", () => {
  const results = slskdClient.flattenSearchResults({
    responses: [
      {
        username: "peerOne",
        files: [
          {
            filename: "Artist/Album/01 - Track.flac",
            size: 123456,
            bitDepth: 24,
            sampleRate: 44100,
          },
        ],
      },
    ],
  });
  assert.deepEqual([results[0]?.bitDepth, results[0]?.sampleRate], [24, 44100]);
});

test("checkSoulseekLogin and getDownloadDirectory hit only their own endpoint and cache results", async () => {
  const requests: string[] = [];
  const server = await createMockHttpServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/v0/application") {
      res.end(
        JSON.stringify({ server: { isConnected: true, isLoggedIn: true, state: "LoggedIn" } }),
      );
      return;
    }
    if (req.url === "/api/v0/options") {
      res.end(JSON.stringify({ directories: { downloads: "/downloads/slskd" } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const { SlskdClient } = await import("../../backend/services/slskdClient.ts");
  const client = new SlskdClient({ enabled: true, url: server.url });
  try {
    const loginFirst = await client.checkSoulseekLogin();
    const loginSecond = await client.checkSoulseekLogin();
    assert.equal(loginFirst.connected, true);
    assert.equal(loginSecond.connected, true);
    assert.deepEqual(requests, ["GET /api/v0/application"]);

    const dirFirst = await client.getDownloadDirectory();
    const dirSecond = await client.getDownloadDirectory();
    assert.equal(dirFirst, "/downloads/slskd");
    assert.equal(dirSecond, "/downloads/slskd");
    assert.deepEqual(requests, ["GET /api/v0/application", "GET /api/v0/options"]);
  } finally {
    await server.close();
  }
});

test("deleteSearch skips stop-and-poll when alreadyEnded succeeds directly", async () => {
  const requests: string[] = [];
  let rejectDirectDelete = false;
  const server = await createMockHttpServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.method === "DELETE" && rejectDirectDelete) {
      rejectDirectDelete = false;
      res.writeHead(409);
      res.end();
      return;
    }
    if (req.method === "GET") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          state: "Completed, Cancelled",
          isComplete: true,
          endedAt: "2026-01-01T00:00:00Z",
        }),
      );
      return;
    }
    res.writeHead(204);
    res.end();
  });
  const { SlskdClient } = await import("../../backend/services/slskdClient.ts");
  const client = new SlskdClient({ enabled: true, url: server.url });
  try {
    assert.equal(await client.deleteSearch("ended-1", { alreadyEnded: true }), true);
    assert.deepEqual(requests, ["DELETE /api/v0/searches/ended-1"]);

    requests.length = 0;
    rejectDirectDelete = true;
    assert.equal(await client.deleteSearch("ended-2", { alreadyEnded: true }), true);
    assert.deepEqual(requests, [
      "DELETE /api/v0/searches/ended-2",
      "PUT /api/v0/searches/ended-2",
      "GET /api/v0/searches/ended-2?includeResponses=false",
      "DELETE /api/v0/searches/ended-2",
    ]);
  } finally {
    await server.close();
  }
});

test("login and directory refreshes update the same connection status", async () => {
  let loggedIn = false;
  let downloads = "/old";
  const mock = await createMockHttpServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify(
        req.url === "/api/v0/options"
          ? { directories: { downloads } }
          : { server: { isConnected: true, isLoggedIn: loggedIn } },
      ),
    );
  });
  try {
    const { SlskdClient } = await import("../../backend/services/slskdClient.ts");
    const client = new SlskdClient({ url: mock.url });
    assert.equal((await client.testConnection()).warning, true);
    loggedIn = true;
    await client.checkSoulseekLogin({ force: true });
    const status = await client.testConnection();
    assert.equal(status.warning, false);
    assert.equal(status.message, "slskd is connected");
    downloads = "/new";
    await client.getDownloadDirectory({ force: true });
    assert.equal(client.getStatus().downloadPath, downloads);
    assert.equal((await client.testConnection()).downloadPath, downloads);
  } finally {
    await mock.close();
  }
});

test("deferred cleanup retries only failed transfers and leaves new history alone", async () => {
  const { SlskdClient } = await import("../../backend/services/slskdClient.ts");
  const client = new SlskdClient({ url: "http://127.0.0.1:9" });
  const record = (transferId: string) =>
    recordSlskdTransferOutcome({
      candidate: { raw: { user: "peer", file: "song.flac" } },
      status: "success",
      transferId,
    });
  record("removed");
  record("failed");
  vi.spyOn(client, "deleteTransfer").mockImplementation(async (_, id) => {
    if (id === "removed") record("later");
    return id === "removed";
  });
  await client.cleanupAfterRun();
  assert.deepEqual(
    getSlskdCleanupTargets()
      .transfers.map((t) => t.transferId)
      .sort(),
    ["failed", "later"],
  );
});

test("a transient options error does not hide the download directory for the cache lifetime", async () => {
  let calls = 0;
  const server = await createMockHttpServer((_, res) => {
    res.writeHead(++calls === 1 ? 503 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify({ directories: { downloads: "/downloads" } }));
  });
  try {
    const { SlskdClient } = await import("../../backend/services/slskdClient.ts");
    const client = new SlskdClient({ url: server.url });
    assert.equal(await client.getDownloadDirectory(), null);
    assert.equal(await client.getDownloadDirectory(), "/downloads");
  } finally {
    await server.close();
  }
});
