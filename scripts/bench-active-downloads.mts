import { fork } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { gunzipSync, inflateSync, zstdDecompressSync } from "node:zlib";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Page,
} from "playwright";
import * as v from "valibot";
import { WebSocket, WebSocketServer } from "ws";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BENCH_ARTIST_MBID = "10000000-0000-4000-8000-000000000000";
const benchAlbumMbid = (album: number) =>
  `70000000-0000-4000-8000-${String(album).padStart(12, "0")}`;
const benchArtistMbid = (artist: number) =>
  artist === 0 ? BENCH_ARTIST_MBID : `80000000-0000-4000-8000-${String(artist).padStart(12, "0")}`;
const benchTrackMbid = (index: number) =>
  `60000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

const { values: cli } = parseArgs({
  options: {
    server: { type: "boolean", default: false },
    ticks: { type: "string", default: "120" },
    clients: { type: "string", default: "5" },
    jobs: { type: "string", default: "20000" },
    out: { type: "string" },
  },
});

const eventLoopDelaySchema = v.object({
  minMs: v.number(),
  meanMs: v.number(),
  p50Ms: v.number(),
  p95Ms: v.number(),
  p99Ms: v.number(),
  maxMs: v.number(),
});

const serverReadySchema = v.object({
  type: v.literal("ready"),
  baseUrl: v.string(),
  adminToken: v.string(),
  listenerToken: v.string(),
  activeCount: v.number(),
});

const serverTickSchema = v.object({
  type: v.literal("tick-done"),
  tick: v.number(),
  wsBroadcasts: v.number(),
});

const serverStatsSchema = v.object({
  type: v.literal("stats"),
  serverTotalCpuMs: v.number(),
  serverUserCpuMs: v.number(),
  serverSystemCpuMs: v.number(),
  serverMutationCpuMs: v.number(),
  serverSyncCpuMs: v.number(),
  eventLoopDelay: eventLoopDelaySchema,
  totalWsBroadcasts: v.number(),
  activeCount: v.number(),
});

const serverMessageSchema = v.union([
  serverReadySchema,
  serverTickSchema,
  serverStatsSchema,
  v.object({ type: v.literal("ack") }),
  v.object({ type: v.literal("error"), message: v.string() }),
]);

type ServerToParentMessage = v.InferOutput<typeof serverMessageSchema>;
type ServerReadyMessage = v.InferOutput<typeof serverReadySchema>;
type ServerTickResult = v.InferOutput<typeof serverTickSchema>;
type ServerStatsMessage = v.InferOutput<typeof serverStatsSchema>;

const parentMsgSchema = v.union([
  v.object({ type: v.literal("begin") }),
  v.object({ type: v.literal("tick"), tick: v.number() }),
  v.object({ type: v.literal("flush") }),
  v.object({ type: v.literal("stats") }),
  v.object({ type: v.literal("shutdown") }),
]);

const browserMetricsSchema = v.object({
  parseMsTotal: v.number(),
  parseSamples: v.array(v.number()),
  renderMsTotal: v.number(),
  renderSamples: v.array(v.number()),
  downloadWsFrames: v.number(),
  downloadHttpResponses: v.number(),
});
type BrowserInitMetrics = v.InferOutput<typeof browserMetricsSchema>;

type TrafficCounters = {
  httpRequests: number;
  httpRawBytes: number;
  httpCompressedBytes: number;
  httpRequestRawBytes: number;
  wsServerFrames: number;
  wsServerRawBytes: number;
  wsServerCompressedBytes: number;
  wsClientFrames: number;
  wsClientRawBytes: number;
};

type CdpSnapshot = {
  scriptDuration: number;
  recalcStyleDuration: number;
  layoutDuration: number;
  taskDuration: number;
};

const emptyTraffic = (): TrafficCounters => ({
  httpRequests: 0,
  httpRawBytes: 0,
  httpCompressedBytes: 0,
  httpRequestRawBytes: 0,
  wsServerFrames: 0,
  wsServerRawBytes: 0,
  wsServerCompressedBytes: 0,
  wsClientFrames: 0,
  wsClientRawBytes: 0,
});

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[index] ?? 0;
}

const round2 = (value: number) => Number(value.toFixed(2));

function buildFakeMetadataAlbum(albumIndex: number) {
  const baseTrack = albumIndex * 10;
  const issueOffset = albumIndex === 0 ? 100_000 : 100_010;
  return {
    id: benchAlbumMbid(albumIndex),
    title: `Bench Album ${albumIndex}`,
    artistId: BENCH_ARTIST_MBID,
    artists: [{ id: BENCH_ARTIST_MBID, name: "Bench Artist 0" }],
    genres: ["Rock"],
    releases: [
      {
        id: `bench-rel-${albumIndex}`,
        title: `Bench Album ${albumIndex}`,
        status: "Official",
        tracks: [
          ...Array.from({ length: 10 }, (_, offset) => ({
            recordingId: benchTrackMbid(baseTrack + offset),
            title: `Bench Song ${baseTrack + offset}`,
            artistName: "Bench Artist 0",
            durationMs: 210_000,
            trackPosition: offset + 1,
            mediumNumber: 1,
          })),
          {
            recordingId: benchTrackMbid(issueOffset),
            title: `Bench Failed Song ${albumIndex}`,
            artistName: "Bench Artist 0",
            durationMs: 210_000,
            trackPosition: 11,
            mediumNumber: 1,
          },
          {
            recordingId: benchTrackMbid(issueOffset + 1),
            title: `Bench Blocked Song ${albumIndex}`,
            artistName: "Bench Artist 0",
            durationMs: 210_000,
            trackPosition: 12,
            mediumNumber: 1,
          },
        ],
      },
    ],
  };
}

function buildFakeMetadataArtist() {
  return {
    id: BENCH_ARTIST_MBID,
    name: "Bench Artist 0",
    genres: ["Rock"],
    albums: Array.from({ length: 20 }, (_, album) => ({
      id: benchAlbumMbid(album),
      title: `Bench Album ${album}`,
      type: "Album",
      secondaryTypes: [],
      releaseStatuses: ["Official"],
      firstReleaseDate: `20${String(album % 26).padStart(2, "0")}-01-01`,
    })),
    appearsOn: [],
    topTracks: [],
    similar: [],
  };
}

function fakeMetadataResponse(pathname: string): unknown {
  if (pathname === `/v1/artist/${BENCH_ARTIST_MBID}`) return buildFakeMetadataArtist();
  const albumMatch = /^\/v1\/album\/70000000-0000-4000-8000-(\d{12})$/.exec(pathname);
  if (albumMatch?.[1]) return buildFakeMetadataAlbum(Number(albumMatch[1]));
  if (pathname === "/v1/shows") return { shows: [] };
  if (pathname === "/v1/playlists" || pathname === "/v1/editorial") return { playlists: [] };
  if (pathname.startsWith("/v1/search")) return { artists: [], albums: [], tracks: [] };
  return null;
}

const typedPayloadSchema = v.looseObject({ type: v.string() });

const isDownloadWsPayload = (parsed: unknown): boolean => {
  const result = v.safeParse(typedPayloadSchema, parsed);
  return result.success && result.output.type.toLowerCase().includes("download");
};

const isDownloadHttpPath = (urlPath: string): boolean => {
  const pathname = urlPath.split("?", 1)[0] ?? "";
  return pathname.startsWith("/api/library/downloads/");
};

function decompressBody(buffer: Buffer, encoding: string | undefined): Buffer {
  const normalized = (encoding ?? "").toLowerCase().trim();
  if (normalized === "zstd") return zstdDecompressSync(buffer);
  if (normalized === "gzip") return gunzipSync(buffer);
  if (normalized === "deflate") return inflateSync(buffer);
  return buffer;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

async function runServerWorker() {
  const {
    applyIsolatedBackendEnv,
    cleanupIsolatedState,
    createIsolatedStateDir,
    createMockHttpServer,
    listeningAddress,
  } = await import("../.tests/helpers/backendTestHarness.ts");
  const { seedPerfLibrary } = await import("../.tests/perf/seed.ts");

  const paths = await createIsolatedStateDir("bench-active-downloads");
  applyIsolatedBackendEnv(paths);
  process.env.AURRAL_TEST_SERVER = "1";

  const { db } = await import("../backend/config/db-sqlite.ts");
  await import("../backend/services/jobs/queues.ts");
  const { listQueues } = await import("../backend/services/jobs/queue.ts");
  for (const queue of listQueues()) queue.start = () => Promise.resolve();

  const { dbOps, userOps } = await import("../backend/db/helpers/index.ts");
  const { hashPassword } = await import("../backend/services/passwordHash.ts");
  const { createSession } = await import("../backend/config/session-helpers.ts");
  const { rebuildLibrarySearchIndex } = await import("../backend/services/librarySearchIndex.ts");
  const { rebuildLibraryGenreIndex } = await import("../backend/config/library-genre-index.ts");
  const { rebuildStoredLibraryGenreStats } =
    await import("../backend/config/library-search-index.ts");
  const { downloadTracker } = await import("../backend/services/downloadJobs/downloadTracker.ts");
  const { downloadWorker } = await import("../backend/services/downloadJobs/downloadWorker.ts");
  downloadWorker.start = async () => {};
  const { flushLibraryDownloadsChanged } =
    await import("../backend/services/downloadJobs/libraryDownloadsChanged.ts");
  const { recordTrackJobQueued } = await import("../backend/services/aurralHistoryService.ts");
  const { websocketService } = await import("../backend/services/websocketService.ts");
  const { app } = await import("../backend/app.ts");
  const { getRequestListener } = await import("@hono/node-server");

  const metadataServer = await createMockHttpServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://metadata").pathname;
    const body = fakeMetadataResponse(pathname);
    res.statusCode = body ? 200 : 404;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(body ?? { error: "Not found" }));
  });

  dbOps.updateSettings({
    onboardingComplete: true,
    integrations: {
      general: { authUser: "admin", authPassword: "password" },
      metadata: { baseUrl: metadataServer.url },
    },
    security: { localNetworkBypass: { enabled: false } },
  });

  const admin = userOps.createUser("admin", hashPassword("password"), "admin", null, true);
  const listener = userOps.createUser(
    "listener",
    hashPassword("password"),
    "user",
    { addAlbum: true, accessPlaylists: true, accessFlows: true },
    true,
  );
  if (!admin || !listener) throw new Error("Failed to create benchmark users");
  const adminToken = createSession(admin.id).token;
  const listenerToken = createSession(listener.id).token;

  const library = seedPerfLibrary(db, { artists: 4, musicRoot: path.join(paths.baseDir, "music") });
  const insertImageLookup = db.prepare(
    `INSERT OR IGNORE INTO images_cache (mbid, image_url, images_json, cache_age, created_at)
     VALUES (?, 'NOT_FOUND', '[]', ?, ?)`,
  );
  const imageNow = Date.now();
  db.transaction(() => {
    for (let i = 0; i < library.albums; i += 1) {
      insertImageLookup.run(
        `30000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        imageNow,
        imageNow,
      );
    }
    for (let i = 0; i < 30; i += 1) {
      insertImageLookup.run(benchAlbumMbid(i), imageNow, imageNow);
    }
    insertImageLookup.run(BENCH_ARTIST_MBID, imageNow, imageNow);
  })();
  rebuildLibrarySearchIndex();
  rebuildLibraryGenreIndex(db);
  rebuildStoredLibraryGenreStats(db);

  const jobCount = Math.max(100, Number(cli.jobs));
  const pendingIds: string[] = [];
  const downloadingIds: string[] = [];

  const insertJob = db.prepare(
    `INSERT INTO download_jobs
      (id, artist_name, track_name, album_name, album_mbid, artist_mbid, track_mbid, request_group_id, owner_id, owner_type, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'library', 'library', ?, ?)`,
  );

  db.transaction(() => {
    for (let index = 0; index < jobCount; index += 1) {
      const album = Math.floor(index / 10);
      const artist = Math.floor(album / 2);
      const id = `bench-active-${index}`;
      const status = index % 50 === 0 ? "downloading" : "pending";
      const isSingle = album >= 20 && index % 10 === 9;
      insertJob.run(
        id,
        `Bench Artist ${artist}`,
        `Bench Song ${index}`,
        `Bench Album ${album}`,
        benchAlbumMbid(album),
        benchArtistMbid(artist),
        benchTrackMbid(index),
        isSingle ? null : `bench-group-${album}`,
        status,
        Date.UTC(2026, 0, 2) + index,
      );
      if (index >= 20) {
        if (status === "downloading") downloadingIds.push(id);
        else pendingIds.push(id);
      }
    }
  })();

  const seedIssue = (
    id: string,
    albumIndex: number,
    trackIndex: number,
    trackName: string,
    status: "failed" | "blocked",
    owner: { id: number; username: string; role: string },
  ) => {
    insertJob.run(
      id,
      "Bench Artist 0",
      trackName,
      `Bench Album ${albumIndex}`,
      benchAlbumMbid(albumIndex),
      BENCH_ARTIST_MBID,
      benchTrackMbid(trackIndex),
      null,
      status,
      Date.UTC(2026, 0, 3) + trackIndex,
    );
    const job = downloadTracker.getJob(id);
    if (job) recordTrackJobQueued(job, owner);
  };

  seedIssue("bench-issue-a0-fail", 0, 100_000, "Bench Failed Song 0", "failed", admin);
  seedIssue("bench-issue-a0-block", 0, 100_001, "Bench Blocked Song 0", "blocked", admin);
  seedIssue("bench-issue-a1-fail", 1, 100_010, "Bench Failed Song 1", "failed", listener);
  seedIssue("bench-issue-a1-block", 1, 100_011, "Bench Blocked Song 1", "blocked", listener);
  for (let idx = 0; idx < 16; idx += 1) {
    seedIssue(
      `bench-issue-extra-${idx}`,
      20 + idx,
      100_100 + idx,
      `Bench Issue Song ${idx}`,
      idx % 2 === 0 ? "failed" : "blocked",
      idx % 2 === 0 ? admin : listener,
    );
  }
  db.pragma("wal_checkpoint(TRUNCATE)");

  let totalWsBroadcasts = 0;
  const origBroadcast = websocketService.broadcast.bind(websocketService);
  websocketService.broadcast = (channel, data, options) => {
    if (isDownloadWsPayload(data)) totalWsBroadcasts += 1;
    return origBroadcast(channel, data, options);
  };
  const origBroadcastPerClient = websocketService.broadcastPerClient.bind(websocketService);
  websocketService.broadcastPerClient = (channel, buildData) => {
    let counted = false;
    return origBroadcastPerClient(channel, (client) => {
      const payload = buildData(client);
      if (payload && isDownloadWsPayload(payload) && !counted) {
        counted = true;
        totalWsBroadcasts += 1;
      }
      return payload;
    });
  };

  const httpServer = http.createServer(
    getRequestListener(app.fetch, { overrideGlobalObjects: false }),
  );
  websocketService.initialize(httpServer);
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = listeningAddress(httpServer);
  const baseUrl = `http://127.0.0.1:${port}`;

  const elDelay = monitorEventLoopDelay({ resolution: 10 });
  elDelay.enable();
  let cpuStart = process.cpuUsage();
  let mutationCpuUs = 0;
  let newJobSeq = jobCount + 1;

  const sendParent = (msg: ServerToParentMessage) => {
    process.send?.(msg);
  };

  const toggleVisibleJob = (id: string) => {
    const job = downloadTracker.getJob(id);
    if (job?.status === "pending") downloadTracker.setDownloading(id);
    else if (job?.status === "downloading") downloadTracker.setPending(id);
  };

  const finishJob = (active: string, tick: number, index: number) => {
    if (index === 3 && tick % 12 === 5) {
      downloadTracker.setFailed(active, "Source not found");
      return;
    }
    if (index === 3 && tick % 12 === 11) {
      downloadTracker.setBlocked(active, "Needs review");
      return;
    }
    downloadTracker.setDone(active, `/bench/done-${active}.flac`);
  };

  const mutateTickJobs = (tick: number) => {
    for (let i = 0; i < 4; i += 1) {
      const nextPending = pendingIds.shift();
      if (nextPending && downloadTracker.setDownloading(nextPending)) {
        downloadingIds.push(nextPending);
      }
    }
    for (let i = 0; i < 4; i += 1) {
      const active = downloadingIds.shift();
      if (active) finishJob(active, tick, i);
    }
    for (let i = 0; i < 4; i += 1) {
      const seq = newJobSeq++;
      const album = Math.floor(seq / 10);
      const id = downloadTracker.addJob(
        {
          artistName: `Bench Artist ${Math.floor(album / 2)}`,
          trackName: `Bench Song ${seq}`,
          albumName: `Bench Album ${album}`,
          albumMbid: benchAlbumMbid(album),
          artistMbid: benchArtistMbid(Math.floor(album / 2)),
          trackMbid: benchTrackMbid(seq),
          requestGroupId: `bench-group-${album}`,
        },
        "library",
      );
      if (id) pendingIds.push(id);
    }
    if (tick % 10 === 4) toggleVisibleJob(`bench-active-${1 + (Math.floor(tick / 10) % 8)}`);
    if (tick % 10 === 9) toggleVisibleJob(`bench-active-${11 + (Math.floor(tick / 10) % 8)}`);
  };

  const runTick = async (tick: number): Promise<ServerTickResult> => {
    const broadcastsBefore = totalWsBroadcasts;
    const cpuBefore = process.cpuUsage();
    mutateTickJobs(tick);
    const cpuDelta = process.cpuUsage(cpuBefore);
    mutationCpuUs += cpuDelta.user + cpuDelta.system;

    await new Promise<void>((resolve) => setImmediate(resolve));
    if (totalWsBroadcasts === broadcastsBefore) {
      flushLibraryDownloadsChanged();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    return {
      type: "tick-done",
      tick,
      wsBroadcasts: totalWsBroadcasts - broadcastsBefore,
    };
  };

  const buildStats = (): ServerStatsMessage => {
    const usage = process.cpuUsage(cpuStart);
    const totalMs = (usage.user + usage.system) / 1000;
    const mutationMs = mutationCpuUs / 1000;
    return {
      type: "stats",
      serverTotalCpuMs: round2(totalMs),
      serverUserCpuMs: round2(usage.user / 1000),
      serverSystemCpuMs: round2(usage.system / 1000),
      serverMutationCpuMs: round2(mutationMs),
      serverSyncCpuMs: round2(Math.max(0, totalMs - mutationMs)),
      eventLoopDelay: {
        minMs: round2(elDelay.min / 1e6),
        meanMs: round2(elDelay.mean / 1e6),
        p50Ms: round2(elDelay.percentile(50) / 1e6),
        p95Ms: round2(elDelay.percentile(95) / 1e6),
        p99Ms: round2(elDelay.percentile(99) / 1e6),
        maxMs: round2(elDelay.max / 1e6),
      },
      totalWsBroadcasts,
      activeCount: downloadTracker.getActiveLibraryRefs().length,
    };
  };

  process.on("message", (raw) => {
    const parsed = v.safeParse(parentMsgSchema, raw);
    if (!parsed.success) return;
    const msg = parsed.output;
    void (async () => {
      try {
        if (msg.type === "begin") {
          totalWsBroadcasts = 0;
          mutationCpuUs = 0;
          elDelay.reset();
          cpuStart = process.cpuUsage();
          sendParent({ type: "ack" });
          return;
        }
        if (msg.type === "tick") {
          sendParent(await runTick(msg.tick));
          return;
        }
        if (msg.type === "flush") {
          flushLibraryDownloadsChanged();
          await new Promise<void>((resolve) => setImmediate(resolve));
          sendParent({ type: "ack" });
          return;
        }
        if (msg.type === "stats") {
          sendParent(buildStats());
          return;
        }
        elDelay.disable();
        websocketService.close();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        await metadataServer.close();
        await cleanupIsolatedState(paths);
        process.exit(0);
      } catch (error) {
        sendParent({
          type: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    })();
  });

  sendParent({
    type: "ready",
    baseUrl,
    adminToken,
    listenerToken,
    activeCount: downloadTracker.getActiveLibraryRefs().length,
  });
}

function createCountingProxy(targetBaseUrl: string) {
  const target = new URL(targetBaseUrl);
  let measuring = false;
  let traffic = emptyTraffic();
  let inFlightDownloads = 0;
  const idleWaiters = new Set<() => void>();

  const notifyIdle = () => {
    if (inFlightDownloads !== 0) return;
    for (const resolve of idleWaiters) resolve();
    idleWaiters.clear();
  };

  const proxyServer = http.createServer((clientReq, clientRes) => {
    const reqUrl = clientReq.url ?? "/";
    const trackDownload = isDownloadHttpPath(reqUrl);
    if (trackDownload) inFlightDownloads += 1;

    const reqChunks: Buffer[] = [];
    clientReq.on("data", (chunk: Buffer) => reqChunks.push(chunk));
    clientReq.on("end", () => {
      const reqBody = Buffer.concat(reqChunks);
      if (measuring && trackDownload && reqBody.byteLength > 0) {
        traffic.httpRequestRawBytes += reqBody.byteLength;
      }
      const upstreamReq = http.request(
        {
          hostname: target.hostname,
          port: target.port,
          path: reqUrl,
          method: clientReq.method,
          headers: { ...clientReq.headers, host: target.host },
        },
        (upstreamRes) => {
          const resChunks: Buffer[] = [];
          upstreamRes.on("data", (chunk: Buffer) => resChunks.push(chunk));
          upstreamRes.on("end", () => {
            const compressed = Buffer.concat(resChunks);
            if (measuring && trackDownload) {
              const raw = decompressBody(
                compressed,
                headerValue(upstreamRes.headers["content-encoding"]),
              );
              traffic.httpRequests += 1;
              traffic.httpCompressedBytes += compressed.byteLength;
              traffic.httpRawBytes += raw.byteLength;
            }
            clientRes.writeHead(upstreamRes.statusCode ?? 500, upstreamRes.headers);
            clientRes.end(compressed);
            if (trackDownload) {
              inFlightDownloads -= 1;
              notifyIdle();
            }
          });
        },
      );
      upstreamReq.on("error", () => {
        if (!clientRes.headersSent) clientRes.writeHead(502);
        clientRes.end();
        if (trackDownload) {
          inFlightDownloads -= 1;
          notifyIdle();
        }
      });
      if (reqBody.byteLength > 0) upstreamReq.write(reqBody);
      upstreamReq.end();
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  const wsSockets = new Set<WebSocket>();

  proxyServer.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (clientWs) => {
      wsSockets.add(clientWs);
      const wsTargetUrl = `ws://${target.host}${req.url ?? "/ws"}`;
      const upstreamWs = new WebSocket(wsTargetUrl);
      const pendingFromClient: { text: string; isBinary: boolean }[] = [];

      const recordClientMessage = (text: string) => {
        if (!measuring) return;
        try {
          if (isDownloadWsPayload(JSON.parse(text))) {
            traffic.wsClientFrames += 1;
            traffic.wsClientRawBytes += Buffer.byteLength(text);
          }
        } catch {
          // Ignore non-JSON frames
        }
      };

      const recordServerMessage = (text: string) => {
        if (!measuring) return;
        try {
          if (isDownloadWsPayload(JSON.parse(text))) {
            const bytes = Buffer.byteLength(text);
            traffic.wsServerFrames += 1;
            traffic.wsServerRawBytes += bytes;
            traffic.wsServerCompressedBytes += bytes;
          }
        } catch {
          // Ignore non-JSON frames
        }
      };

      clientWs.on("message", (data, isBinary) => {
        const text = String(data);
        recordClientMessage(text);
        if (upstreamWs.readyState === WebSocket.OPEN) {
          upstreamWs.send(data, { binary: isBinary });
        } else {
          pendingFromClient.push({ text, isBinary });
        }
      });

      upstreamWs.on("open", () => {
        for (const frame of pendingFromClient) {
          upstreamWs.send(frame.text, { binary: frame.isBinary });
        }
        pendingFromClient.length = 0;
      });

      upstreamWs.on("message", (data, isBinary) => {
        const text = String(data);
        recordServerMessage(text);
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(data, { binary: isBinary });
        }
      });

      const closeBoth = () => {
        wsSockets.delete(clientWs);
        if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
        if (upstreamWs.readyState === WebSocket.OPEN) upstreamWs.close();
      };
      clientWs.on("close", closeBoth);
      upstreamWs.on("close", closeBoth);
      clientWs.on("error", closeBoth);
      upstreamWs.on("error", closeBoth);
    });
  });

  return {
    async start() {
      await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
      const address = proxyServer.address();
      if (!address || typeof address === "string") throw new Error("Proxy failed to bind");
      return `http://127.0.0.1:${address.port}`;
    },
    begin() {
      traffic = emptyTraffic();
      measuring = true;
    },
    stopMeasuring() {
      measuring = false;
      return { ...traffic };
    },
    snapshot() {
      return { ...traffic, inFlightDownloads };
    },
    async waitForDownloadsIdle(timeoutMs = 15_000) {
      if (inFlightDownloads === 0) return;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          idleWaiters.delete(done);
          reject(new Error("Timed out waiting for in-flight download requests"));
        }, timeoutMs);
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        idleWaiters.add(done);
      });
    },
    async close() {
      for (const socket of wsSockets) socket.close();
      wss.close();
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    },
  };
}

function browserInitScript(token: string) {
  return `(() => {
    localStorage.setItem("auth_token", ${JSON.stringify(token)});
    const state = {
      measuring: false,
      parseMsTotal: 0,
      parseSamples: [],
      renderMsTotal: 0,
      renderSamples: [],
      downloadWsFrames: 0,
      downloadHttpResponses: 0,
    };
    window.__bench = state;

    const recordRenderAfter = (startMs) => {
      requestAnimationFrame(() => {
        const dt = performance.now() - startMs;
        if (state.measuring) {
          state.renderMsTotal += dt;
          state.renderSamples.push(dt);
        }
      });
    };

    const origText = Response.prototype.text;
    const origJson = Response.prototype.json;
    Response.prototype.json = async function () {
      const url = typeof this.url === "string" ? this.url : "";
      if (!url.includes("/api/library/downloads/")) {
        return origJson.call(this);
      }
      const raw = await origText.call(this);
      const t0 = performance.now();
      const parsed = JSON.parse(raw);
      const dt = performance.now() - t0;
      if (state.measuring) {
        state.downloadHttpResponses += 1;
        state.parseMsTotal += dt;
        state.parseSamples.push(dt);
      }
      recordRenderAfter(t0);
      return parsed;
    };

    const NativeWebSocket = window.WebSocket;
    class BenchWebSocket extends NativeWebSocket {
      constructor(url, protocols) {
        super(url, protocols);
        this.addEventListener("message", (event) => {
          if (typeof event.data !== "string") return;
          if (!event.data.toLowerCase().includes("download")) return;
          const t0 = performance.now();
          try {
            const parsed = JSON.parse(event.data);
            const dt = performance.now() - t0;
            if (state.measuring && parsed && typeof parsed.type === "string" && parsed.type.toLowerCase().includes("download")) {
              state.downloadWsFrames += 1;
              state.parseMsTotal += dt;
              state.parseSamples.push(dt);
              recordRenderAfter(t0);
            }
          } catch {}
        });
      }
    }
    window.WebSocket = BenchWebSocket;
  })();`;
}

async function readCdpMetrics(cdp: CDPSession): Promise<CdpSnapshot> {
  const result = await cdp.send("Performance.getMetrics");
  const byName = new Map(result.metrics.map((entry) => [entry.name, entry.value]));
  return {
    scriptDuration: byName.get("ScriptDuration") ?? 0,
    recalcStyleDuration: byName.get("RecalcStyleDuration") ?? 0,
    layoutDuration: byName.get("LayoutDuration") ?? 0,
    taskDuration: byName.get("TaskDuration") ?? 0,
  };
}

async function waitForNextFrame(page: Page) {
  await page.evaluate(
    "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))",
  );
}

async function startBrowserMeasuring(pages: Page[]) {
  await Promise.all(
    pages.map((page) =>
      page.evaluate(`(() => {
        const b = window.__bench;
        b.parseMsTotal = 0;
        b.parseSamples = [];
        b.renderMsTotal = 0;
        b.renderSamples = [];
        b.downloadWsFrames = 0;
        b.downloadHttpResponses = 0;
        b.measuring = true;
      })()`),
    ),
  );
}

async function collectBrowserMetrics(pages: Page[]): Promise<BrowserInitMetrics[]> {
  return Promise.all(
    pages.map(async (page) => {
      const raw: unknown = await page.evaluate(`(() => {
        const b = window.__bench;
        b.measuring = false;
        return {
          parseMsTotal: b.parseMsTotal,
          parseSamples: b.parseSamples,
          renderMsTotal: b.renderMsTotal,
          renderSamples: b.renderSamples,
          downloadWsFrames: b.downloadWsFrames,
          downloadHttpResponses: b.downloadHttpResponses,
        };
      })()`);
      return v.parse(browserMetricsSchema, raw);
    }),
  );
}

function summarizeCdpDelta(before: CdpSnapshot[], after: CdpSnapshot[]) {
  return after.reduce(
    (acc, cur, index) => {
      const prev = before[index];
      if (!prev) return acc;
      return {
        scriptMs: acc.scriptMs + (cur.scriptDuration - prev.scriptDuration) * 1000,
        renderMs:
          acc.renderMs +
          (cur.recalcStyleDuration -
            prev.recalcStyleDuration +
            (cur.layoutDuration - prev.layoutDuration)) *
            1000,
        taskMs: acc.taskMs + (cur.taskDuration - prev.taskDuration) * 1000,
      };
    },
    { scriptMs: 0, renderMs: 0, taskMs: 0 },
  );
}

function formatReport(params: {
  activeJobs: number;
  clientCount: number;
  ticks: number;
  wallMs: number;
  traffic: TrafficCounters;
  idleTraffic: TrafficCounters;
  serverStats: ServerStatsMessage;
  browserMetrics: BrowserInitMetrics[];
  cdpDelta: { scriptMs: number; renderMs: number; taskMs: number };
  clientLabels: string[];
  sanity: { album0Visible: boolean; album1Visible: boolean };
}) {
  const {
    activeJobs,
    clientCount,
    ticks,
    wallMs,
    traffic,
    idleTraffic,
    serverStats,
    browserMetrics,
    cdpDelta,
    clientLabels,
    sanity,
  } = params;
  const parseSamples = browserMetrics.flatMap((m) => m.parseSamples);
  const renderSamples = browserMetrics.flatMap((m) => m.renderSamples);
  const parseSum = parseSamples.reduce((sum, val) => sum + val, 0);
  const renderSum = renderSamples.reduce((sum, val) => sum + val, 0);

  return {
    config: {
      activeJobs,
      clients: clientCount,
      simulatedMinutes: round2((ticks * 5) / 60),
      ticks,
      wallMs: round2(wallMs),
    },
    bytes: {
      totalRawBytes: traffic.httpRawBytes + traffic.wsServerRawBytes,
      totalCompressedBytes: traffic.httpCompressedBytes + traffic.wsServerCompressedBytes,
      httpRawBytes: traffic.httpRawBytes,
      httpCompressedBytes: traffic.httpCompressedBytes,
      httpRequests: traffic.httpRequests,
      httpRequestRawBytes: traffic.httpRequestRawBytes,
      wsServerFrames: traffic.wsServerFrames,
      wsServerRawBytes: traffic.wsServerRawBytes,
      wsClientFrames: traffic.wsClientFrames,
      wsClientRawBytes: traffic.wsClientRawBytes,
      idleRawBytesOver2s: idleTraffic.httpRawBytes + idleTraffic.wsServerRawBytes,
    },
    server: {
      totalCpuMs: serverStats.serverTotalCpuMs,
      userCpuMs: serverStats.serverUserCpuMs,
      systemCpuMs: serverStats.serverSystemCpuMs,
      mutationCpuMs: serverStats.serverMutationCpuMs,
      syncCpuMs: serverStats.serverSyncCpuMs,
      eventLoopDelay: serverStats.eventLoopDelay,
      wsBroadcasts: serverStats.totalWsBroadcasts,
    },
    browser: {
      parseTotalMs: round2(parseSum),
      parseMeanMs: round2(parseSamples.length ? parseSum / parseSamples.length : 0),
      parseP95Ms: round2(percentile(parseSamples, 0.95)),
      parseCount: parseSamples.length,
      updateToPaintTotalMs: round2(renderSum),
      updateToPaintMeanMs: round2(renderSamples.length ? renderSum / renderSamples.length : 0),
      updateToPaintP95Ms: round2(percentile(renderSamples, 0.95)),
      cdpScriptTotalMs: round2(cdpDelta.scriptMs),
      cdpStyleAndLayoutTotalMs: round2(cdpDelta.renderMs),
      cdpTaskTotalMs: round2(cdpDelta.taskMs),
      perClient: browserMetrics.map((m, idx) => ({
        client: clientLabels[idx] ?? `client-${idx}`,
        httpResponses: m.downloadHttpResponses,
        wsFrames: m.downloadWsFrames,
        parseTotalMs: round2(m.parseMsTotal),
        updateToPaintTotalMs: round2(m.renderMsTotal),
      })),
    },
    sanity,
  };
}

function createServerChannel() {
  const guard = pathToFileURL(path.join(repoRoot, ".tests", "offline-guard.ts")).href;
  const selfPath = fileURLToPath(import.meta.url);
  const child = fork(selfPath, ["--server", "--jobs", cli.jobs], {
    cwd: repoRoot,
    execArgv: [`--import=${guard}`],
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });

  const nextMessage = <T extends v.GenericSchema>(schema: T): Promise<v.InferOutput<T>> =>
    new Promise((resolve, reject) => {
      const cleanup = () => {
        child.off("message", onMessage);
        child.off("exit", onExit);
      };
      const onExit = (code: number | null) => {
        cleanup();
        reject(new Error(`Server worker exited unexpectedly with code ${code}`));
      };
      const onMessage = (raw: unknown) => {
        const parsed = v.safeParse(serverMessageSchema, raw);
        if (!parsed.success) return;
        const msg = parsed.output;
        if (msg.type === "error") {
          cleanup();
          reject(new Error(msg.message));
          return;
        }
        const matched = v.safeParse(schema, msg);
        if (matched.success) {
          cleanup();
          resolve(matched.output);
        }
      };
      child.on("message", onMessage);
      child.on("exit", onExit);
    });

  return {
    send: (msg: v.InferOutput<typeof parentMsgSchema>) => child.send(msg),
    waitReady: () => nextMessage(serverReadySchema),
    waitAck: () => nextMessage(v.object({ type: v.literal("ack") })),
    waitTick: () => nextMessage(serverTickSchema),
    waitStats: () => nextMessage(serverStatsSchema),
    async shutdown() {
      child.send({ type: "shutdown" });
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill();
          resolve();
        }, 5_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

async function openBrowserClients(
  browser: Browser,
  proxyUrl: string,
  ready: ServerReadyMessage,
  clientCount: number,
) {
  const clientConfigs = [
    { label: "admin-library-albums", token: ready.adminToken, route: "/library/albums" },
    { label: "admin-album-0", token: ready.adminToken, route: `/album/${benchAlbumMbid(0)}` },
    { label: "admin-artist-0", token: ready.adminToken, route: `/artist/${BENCH_ARTIST_MBID}` },
    { label: "listener-library-tracks", token: ready.listenerToken, route: "/library/tracks" },
    {
      label: "listener-album-1",
      token: ready.listenerToken,
      route: `/album/${benchAlbumMbid(1)}`,
    },
  ];

  const contexts: BrowserContext[] = [];
  const pages: Page[] = [];
  const cdps: CDPSession[] = [];
  const labels: string[] = [];

  for (let i = 0; i < clientCount; i += 1) {
    const config = clientConfigs[i % clientConfigs.length];
    if (!config) continue;
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript(browserInitScript(config.token));
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Performance.enable");
    contexts.push(context);
    pages.push(page);
    cdps.push(cdp);
    labels.push(config.label);
    await page.goto(`${proxyUrl}${config.route}`, { waitUntil: "domcontentloaded" });
  }

  await Promise.all(
    pages.map(async (page) => {
      await page.waitForFunction('document.visibilityState === "visible"', { timeout: 15_000 });
      await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => undefined);
      await waitForNextFrame(page);
    }),
  );

  return { contexts, pages, cdps, labels };
}

async function runOrchestrator() {
  const distIndex = path.join(repoRoot, "frontend", "dist", "index.html");
  if (!existsSync(distIndex)) {
    throw new Error("frontend/dist is missing; run `pnpm run build` first.");
  }

  const ticks = Math.max(1, Number(cli.ticks));
  const clientCount = Math.max(1, Number(cli.clients));
  const server = createServerChannel();
  const ready = await server.waitReady();
  const proxy = createCountingProxy(ready.baseUrl);
  const proxyUrl = await proxy.start();
  const browser = await chromium.launch({ headless: true });

  let contexts: BrowserContext[] = [];
  try {
    const opened = await openBrowserClients(browser, proxyUrl, ready, clientCount);
    contexts = opened.contexts;
    const { pages, cdps, labels } = opened;
    await proxy.waitForDownloadsIdle(30_000);

    const album0Visible = pages[1]
      ? Boolean(await pages[1].evaluate('document.body.innerText.includes("Bench Album 0")'))
      : true;
    const album1Visible = pages[4]
      ? Boolean(await pages[4].evaluate('document.body.innerText.includes("Bench Album 1")'))
      : true;

    const cdpBefore = await Promise.all(cdps.map((cdp) => readCdpMetrics(cdp)));
    await startBrowserMeasuring(pages);

    proxy.begin();
    server.send({ type: "begin" });
    await server.waitAck();

    const wallStarted = performance.now();
    for (let tick = 0; tick < ticks; tick += 1) {
      const beforeWsFrames = proxy.snapshot().wsServerFrames;
      server.send({ type: "tick", tick });
      const tickResult = await server.waitTick();
      if (tickResult.wsBroadcasts > 0) {
        const expectedFrames = beforeWsFrames + clientCount;
        const deadline = performance.now() + 10_000;
        while (proxy.snapshot().wsServerFrames < expectedFrames && performance.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
      }
      await Promise.all(pages.map((page) => waitForNextFrame(page)));
      await proxy.waitForDownloadsIdle(30_000);
      await Promise.all(pages.map((page) => waitForNextFrame(page)));
    }
    const wallMs = performance.now() - wallStarted;

    const traffic = proxy.stopMeasuring();
    server.send({ type: "stats" });
    const serverStats = await server.waitStats();
    const cdpAfter = await Promise.all(cdps.map((cdp) => readCdpMetrics(cdp)));
    const browserMetrics = await collectBrowserMetrics(pages);

    server.send({ type: "flush" });
    await server.waitAck();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await Promise.all(pages.map((page) => waitForNextFrame(page)));
    await proxy.waitForDownloadsIdle(30_000);
    await Promise.all(pages.map((page) => waitForNextFrame(page)));

    proxy.begin();
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const idleTraffic = proxy.stopMeasuring();

    const report = formatReport({
      activeJobs: ready.activeCount,
      clientCount,
      ticks,
      wallMs,
      traffic,
      idleTraffic,
      serverStats,
      browserMetrics,
      cdpDelta: summarizeCdpDelta(cdpBefore, cdpAfter),
      clientLabels: labels,
      sanity: { album0Visible, album1Visible },
    });

    const json = JSON.stringify(report, null, 2);
    if (cli.out) {
      mkdirSync(path.dirname(path.resolve(cli.out)), { recursive: true });
      writeFileSync(cli.out, `${json}\n`);
    }
    console.log(json);
  } finally {
    await Promise.all(contexts.map((ctx) => ctx.close().catch(() => undefined)));
    await browser.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
    await server.shutdown();
  }
}

if (cli.server) {
  await runServerWorker();
} else {
  await runOrchestrator();
}
