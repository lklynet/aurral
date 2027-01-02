import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { buffer } from "node:stream/consumers";
import fs, { access, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, test, vi, type TestContext } from "vite-plus/test";
import { brainzmashGroup, serveGroups } from "../helpers/releaseFixture.ts";
import {
  cleanupIsolatedState,
  createMockHttpServer,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { writeFlacFixture } from "../helpers/flacFixture.ts";
import { createTrackedJob, trackedJob } from "./fixtures.ts";

const [
  state,
  { db },
  { dbOps },
  { qbittorrentSource, removeSeededTorrents, torrentSearches },
  { qbittorrentClient },
  { prowlarrClient },
  { DownloadSourceError },
  { processSourcePipelinePayload, resolveTrack },
  { downloadTracker },
] = await setupIsolatedBackend(
  "qbittorrent-source",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/qbittorrentSource.ts"),
  () => import("../../backend/services/qbittorrentClient.ts"),
  () => import("../../backend/services/prowlarrClient.ts"),
  () => import("../../backend/services/download/downloadSource.ts"),
  () => import("../../backend/services/download/sourcePipeline.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
);

type Payload = Parameters<typeof processSourcePipelinePayload>[0];
type Torrent = {
  hash: string;
  name: string;
  state: string;
  progress: number;
  downloaded?: number;
  tags: string;
  save_path: string;
  private?: boolean;
  files: { name: string; size: number; priority: number; progress?: number }[];
};

const MAGNET = "magnet:?xt=urn:btih:abc";
const ALBUM = {
  artist: "Glass Coast",
  title: "Lowlands",
  releaseMbid: null,
  releaseGroupMbid: null,
  tracks: [],
};

let fake: Awaited<ReturnType<typeof startFake>>;
let folder = "";

function json(response: ServerResponse, value: unknown) {
  response.writeHead(200, { "Content-Type": "application/json" });
  response.end(JSON.stringify(value));
}

async function startFake() {
  const fake = {
    sid: "first",
    logins: 0,
    torrents: [] as Torrent[],
    releases: [] as Record<string, unknown>[],
    musicReleases: null as Record<string, unknown>[] | null,
    unavailable: new Set<string>(),
    searches: [] as (string | null)[],
    indexerFields: [] as { name: string; value?: unknown }[],
    added: [] as FormData[],
    duplicateStatus: null as 200 | 409 | null,
    started: [] as string[],
    deleted: [] as string[],
    tagList: [] as string[],
    offeredTags: [] as string[],
    deletedTags: [] as string[],
    failTagDeletion: false,
    onAdd: (_tag: string) => {},
    onList: () => {},
    onStart: (_torrent: Torrent) => {},
  };
  const rememberTags = (value: string) => {
    for (const tag of value.split(",").map((entry) => entry.trim()))
      if (tag && !fake.tagList.includes(tag)) fake.tagList.push(tag);
  };
  const byHash = (hash: string | null) => fake.torrents.find((torrent) => torrent.hash === hash);
  const server = await createMockHttpServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://fake");
    const payload = await buffer(request);
    if (url.pathname === "/api/v2/auth/login") {
      fake.logins += 1;
      const form = new URLSearchParams(payload.toString());
      if (form.get("password") !== "secret") {
        response.writeHead(401);
        return response.end();
      }
      response.writeHead(204, { "Set-Cookie": `QBT_SID_8080=${fake.sid}; HttpOnly; path=/` });
      return response.end();
    }
    if (url.pathname.startsWith("/api/v2/")) {
      if (request.headers.cookie !== `QBT_SID_8080=${fake.sid}`) {
        response.writeHead(403);
        return response.end("Forbidden");
      }
      if (url.pathname === "/api/v2/torrents/info") {
        fake.onList();
        return json(response, fake.torrents);
      }
      if (url.pathname === "/api/v2/app/version") return response.end("v5.0.0");
      if (url.pathname === "/api/v2/torrents/files") {
        const torrent = byHash(url.searchParams.get("hash"));
        if (!torrent) {
          response.writeHead(404);
          return response.end();
        }
        return json(response, torrent.files);
      }
      if (url.pathname === "/api/v2/torrents/filePrio") {
        const form = new URLSearchParams(payload.toString());
        const torrent = byHash(form.get("hash"));
        for (const id of String(form.get("id")).split("|")) {
          const file = torrent?.files[Number(id)];
          if (file) file.priority = Number(form.get("priority"));
        }
        return response.end();
      }
      if (url.pathname === "/api/v2/torrents/start") {
        const hash = String(new URLSearchParams(payload.toString()).get("hashes") ?? "");
        fake.started.push(hash);
        const torrent = byHash(hash);
        if (torrent) {
          fake.onStart(torrent);
          Object.assign(torrent, { state: "stalledUP", progress: 1 });
        }
        return response.end();
      }
      if (url.pathname === "/api/v2/torrents/add") {
        const form = await new Request("http://fake", {
          method: "POST",
          headers: { "content-type": String(request.headers["content-type"]) },
          body: payload,
        }).formData();
        const tag = String(form.get("tags") ?? "");
        rememberTags(tag);
        fake.offeredTags.push(tag);
        if (
          fake.duplicateStatus ||
          fake.added.some((added) => added.get("urls") === form.get("urls") && form.get("urls"))
        ) {
          response.writeHead(fake.duplicateStatus ?? 409);
          return response.end("Fails.");
        }
        fake.added.push(form);
        fake.onAdd(String(form.get("tags")));
        return response.end("Ok.");
      }
      if (url.pathname === "/api/v2/torrents/addTags") {
        const form = new URLSearchParams(payload.toString());
        const torrent = byHash(form.get("hashes"));
        rememberTags(String(form.get("tags") ?? ""));
        if (torrent) torrent.tags = [torrent.tags, form.get("tags")].filter(Boolean).join(", ");
        return response.end();
      }
      if (url.pathname === "/api/v2/torrents/tags") return json(response, fake.tagList);
      if (url.pathname === "/api/v2/torrents/deleteTags") {
        if (fake.failTagDeletion) {
          response.writeHead(500);
          return response.end();
        }
        const tags = String(new URLSearchParams(payload.toString()).get("tags") ?? "")
          .split(",")
          .map((tag) => tag.trim())
          .filter(Boolean);
        fake.deletedTags.push(...tags);
        fake.tagList = fake.tagList.filter((tag) => !tags.includes(tag));
        for (const torrent of fake.torrents)
          torrent.tags = torrent.tags
            .split(",")
            .map((tag) => tag.trim())
            .filter((tag) => tag && !tags.includes(tag))
            .join(", ");
        return response.end();
      }
      if (url.pathname === "/api/v2/torrents/delete") {
        const hashes = String(new URLSearchParams(payload.toString()).get("hashes"));
        fake.deleted.push(hashes);
        const removed = new Set(hashes.split("|"));
        fake.torrents = fake.torrents.filter((torrent) => !removed.has(torrent.hash));
        return response.end();
      }
    }
    if (url.pathname === "/release.torrent") return response.end("d4:infod4:name8:Lowlandsee");
    if (url.pathname === "/magnet-only") {
      response.writeHead(302, { Location: MAGNET });
      return response.end();
    }
    if (url.pathname === "/api/v1/indexer")
      return json(response, [
        {
          id: 3,
          name: "Torrents",
          enable: true,
          protocol: "torrent",
          supportsSearch: true,
          fields: fake.indexerFields,
          capabilities: {
            categories: [{ id: 3000 }],
            musicSearchParams: ["q", "artist", "album"],
          },
        },
      ]);
    if (url.pathname === "/api/v1/search") fake.searches.push(url.searchParams.get("query"));
    if (
      url.pathname === "/api/v1/search" &&
      fake.unavailable.has(String(url.searchParams.get("type")))
    ) {
      response.writeHead(400, { "Content-Type": "application/json" });
      return response.end(
        JSON.stringify({ message: "Search failed due to all selected indexers being unavailable" }),
      );
    }
    if (url.pathname === "/api/v1/search")
      return json(
        response,
        url.searchParams.get("type") === "music"
          ? (fake.musicReleases ?? fake.releases)
          : fake.releases,
      );
    response.writeHead(404);
    response.end();
  });
  return Object.assign(fake, { url: server.url, close: server.close });
}

function release(
  guid: string,
  title: string,
  seeders?: number,
  link = "/release.torrent",
  field = "downloadUrl",
) {
  return {
    guid,
    title,
    seeders,
    size: 300_000_000,
    protocol: "torrent",
    indexerId: 3,
    [field]: `${fake.url}${link}`,
    categories: [{ id: 3000 }],
  };
}

beforeEach(async () => {
  resetDatabase(db);
  torrentSearches.clear();
  fake = await startFake();
  folder = await mkdtemp(path.join(tmpdir(), "aurral-qbittorrent-"));
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      ...settings.integrations,
      prowlarr: { enabled: true, url: fake.url, apiKey: "prowlarr-key" },
      qbittorrent: { enabled: true, url: fake.url, username: "aurral", password: "secret" },
    },
    pathMappings: [{ source: "qbittorrent", remote: "/downloads", local: folder }],
  });
  qbittorrentClient.updateConfig();
});

afterEach(async () => {
  await fake.close();
  await rm(folder, { recursive: true, force: true });
});

afterAll(async () => {
  await cleanupIsolatedState(state);
});

test("an album search prefers quality first, then more seeders within a quality tier", async () => {
  fake.releases = [
    release("mp3", "Glass Coast - Lowlands (2020) [MP3 320]", 100),
    release("unknown-seeders", "Glass Coast - Lowlands (2020) [FLAC]"),
    release("flac", "Glass Coast - Lowlands (2020) [FLAC]", 1),
    release("popular-flac", "Glass Coast - Lowlands (2020) [FLAC]", 50),
    release("dead", "Glass Coast - Lowlands (2020) [FLAC 24bit]", 0),
    release("other", "Glass Coast - Highlands (2022) [FLAC]", 90),
  ];

  const search = (upgrade: { currentTier: string } | null) =>
    qbittorrentSource.albums.search(ALBUM, {
      upgrade,
      track: null,
      denied: new Set(),
      release: null,
    });
  const results = await search(null);
  const upgrades = await search({ currentTier: "mp3-320" });

  assert.deepEqual(
    results.map((result) => [result.id, result.title]),
    [
      ["popular-flac", "Lowlands"],
      ["flac", "Lowlands"],
      ["unknown-seeders", "Lowlands"],
      ["mp3", "Lowlands"],
    ],
  );
  assert.deepEqual(
    upgrades.map((result) => result.id),
    ["popular-flac", "flac", "unknown-seeders"],
  );

  torrentSearches.clear();
  fake.musicReleases = [release("mp3", "Glass Coast - Lowlands (2020) [MP3 320]", 40)];
  const broader = await search({ currentTier: "mp3-320" });
  assert.deepEqual(
    broader.map((result) => result.id),
    ["popular-flac", "flac", "unknown-seeders"],
  );
});

test("an album search falls back to the plain query when the artist/album query fails, and fails only when every query does", async () => {
  fake.releases = [release("flac", "Glass Coast - Lowlands (2020) [FLAC]", 5)];
  fake.unavailable.add("music");
  const search = () =>
    qbittorrentSource.albums.search(ALBUM, {
      upgrade: null,
      track: null,
      denied: new Set(),
      release: null,
    });

  assert.deepEqual(
    (await search()).map((result) => result.id),
    ["flac"],
  );

  fake.unavailable.delete("music");
  fake.musicReleases = [release("denied-flac", "Glass Coast - Lowlands (2020) [FLAC]", 50)];
  assert.deepEqual(
    (
      await qbittorrentSource.albums.search(ALBUM, {
        upgrade: null,
        track: null,
        denied: new Set(["denied-flac"]),
        release: null,
      })
    ).map((result) => result.id),
    ["flac"],
  );
  fake.musicReleases = null;

  torrentSearches.clear();
  fake.unavailable.add("music");
  fake.unavailable.add("search");
  await assert.rejects(
    search(),
    (error) =>
      error instanceof DownloadSourceError && /indexers being unavailable/.test(error.message),
  );
});

test("the tracks of an album share one search for each query, and a failed search runs again", async () => {
  const trackSearches = () =>
    ["First", "Second", "Third"].map((trackName) =>
      processSourcePipelinePayload(
        {
          jobId: createTrackedJob(
            downloadTracker,
            { artistName: "Glass Coast", trackName, albumName: "Lowlands", durationMs: 1000 },
            "qbittorrent-source",
          ),
          phase: "search",
          source: "qbittorrent",
        },
        qbittorrentSource,
        { failOrTryNextSource: async () => null },
      ),
    );
  fake.unavailable = new Set(["music", "search"]);
  await Promise.all(trackSearches());
  const queries = [...new Set(fake.searches)];
  assert.equal(queries.length, 2);

  fake.searches = [];
  fake.unavailable.clear();
  await Promise.all(trackSearches());
  await Promise.all(trackSearches());
  assert.deepEqual(fake.searches, queries);
});

test("a download hands qBittorrent the torrent file, or the magnet Prowlarr's link redirects to, and moves on when qBittorrent already has it", async () => {
  fake.releases = [
    release("file", "Glass Coast - Lowlands [FLAC]", 5),
    release("magnet", "Glass Coast - Lowlands [MP3]", 5, "/magnet-only", "magnetUrl"),
  ];
  const [file, magnet] = await qbittorrentSource.albums.search(ALBUM, {
    upgrade: null,
    track: null,
    denied: new Set(),
    release: null,
  });
  assert.ok(file && magnet);
  const directory = path.join(folder, "staging");
  const { signal } = new AbortController();

  const first = await qbittorrentSource.albums.download({
    result: file,
    album: ALBUM,
    directory,
    signal,
  });
  const second = await qbittorrentSource.albums.download({
    result: magnet,
    album: ALBUM,
    directory,
    signal,
  });

  const [fileForm, magnetForm] = fake.added;
  assert.ok(fileForm && magnetForm);
  const torrent = fileForm.get("torrents");
  assert.ok(torrent instanceof Blob);
  assert.equal(await torrent.text(), "d4:infod4:name8:Lowlandsee");
  assert.equal(fileForm.get("category"), "aurral");
  assert.equal(fileForm.get("tags"), first?.pending);
  assert.equal(magnetForm.get("urls"), MAGNET);
  assert.equal(magnetForm.get("tags"), second?.pending);
  assert.equal(magnetForm.get("stopCondition"), "MetadataReceived");
  assert.notEqual(first?.pending, second?.pending);
  await assert.rejects(
    qbittorrentSource.albums.download({ result: magnet, album: ALBUM, directory, signal }),
    (error) => error instanceof DownloadSourceError && /didn't add/.test(error.message),
  );
  assert.deepEqual(fake.deletedTags, [fake.offeredTags[2]]);
});

test.for([
  { set: "both limits", ratio: 1.5, time: 4320, expected: ["1.5", "4320"] },
  { set: "only a seed time", ratio: undefined, time: 4320, expected: [null, "4320"] },
  { set: "zeros", ratio: 0, time: 0, expected: [null, null] },
])(
  "an indexer with $set in Prowlarr passes on only what is set, for automatic and manual picks",
  async ({ ratio, time, expected }) => {
    fake.indexerFields = [
      { name: "torrentBaseSettings.seedRatio", value: ratio },
      { name: "torrentBaseSettings.seedTime", value: time },
    ];
    // Prowlarr's indexer list is kept for a few minutes.
    await prowlarrClient.listIndexers("torrent", { force: true });
    const context = {
      album: ALBUM,
      directory: path.join(folder, "staging"),
      signal: new AbortController().signal,
    };
    fake.releases = [release("automatic", "Glass Coast - Lowlands [FLAC]", 5)];
    const [automatic] = await qbittorrentSource.albums.search(ALBUM, {
      upgrade: null,
      track: null,
      denied: new Set(),
      release: null,
    });
    const jobId = createTrackedJob(
      downloadTracker,
      { artistName: ALBUM.artist, trackName: "Tide", albumName: ALBUM.title },
      "qbittorrent-source",
    );
    const [manual] = await qbittorrentSource.albums.manualSearch(
      ALBUM,
      resolveTrack({}, trackedJob(downloadTracker, jobId)),
      "Glass Coast Lowlands",
    );
    assert.ok(automatic && manual);
    for (const result of [automatic, manual])
      await qbittorrentSource.albums.download({ result, ...context });

    assert.deepEqual(
      fake.added.map((form) => [form.get("ratioLimit"), form.get("seedingTimeLimit")]),
      [expected, expected],
    );
  },
);

const hexHash = "0123456789abcdef0123456789abcdef01234567";
const base32Hash = "AERUKZ4JVPG66AJDIVTYTK6N54ASGRLH";

function existingTorrent(tags: string, progress = 1): Torrent {
  return {
    hash: hexHash,
    name: "Lowlands",
    state: progress === 1 ? "stalledUP" : "downloading",
    progress,
    tags,
    save_path: "/downloads",
    files: [],
  };
}

test("a duplicate magnet or torrent file reuses a completed Aurral import", async () => {
  const fileTorrent = existingTorrent("aurral-imported");
  fileTorrent.hash = "5fac2723600ed4e3784feb464a216a43e5b98b96";

  fake.duplicateStatus = 409;
  for (const hash of [hexHash, base32Hash]) {
    const magnetTorrent = existingTorrent("music, aurral-imported");
    fake.torrents = [fileTorrent, magnetTorrent];
    const magnet = `magnet:?xt=urn:btih:${hash}`;
    assert.equal(await qbittorrentClient.addTorrent({ magnet }, "aurral-new"), "aurral-new");
    assert.equal(magnetTorrent.tags, "music, aurral-imported, aurral-new");
  }

  fake.duplicateStatus = 200;
  const file = Buffer.from("d4:infod4:name8:Lowlandsee");
  assert.equal(await qbittorrentClient.addTorrent({ file }, "aurral-file"), "aurral-file");
  assert.equal(fileTorrent.tags, "aurral-imported, aurral-file");
});

test("a duplicate never gives Aurral control of personal or unfinished torrents", async () => {
  fake.duplicateStatus = 409;
  const magnet = `magnet:?xt=urn:btih:${hexHash}`;
  for (const torrent of [
    existingTorrent("personal"),
    existingTorrent("aurral-imported-other"),
    existingTorrent("aurral-imported", 0.5),
  ]) {
    fake.torrents = [torrent];
    const before = torrent.tags;
    assert.equal(await qbittorrentClient.addTorrent({ magnet }, "aurral-new"), null);
    assert.equal(torrent.tags, before);
  }
});

test("status waits for the torrent, signs in again when its session ends, then links the kept audio files into the download folder, and a connection test always checks the password", async () => {
  await mkdir(path.join(folder, "Lowlands", "CD2"), { recursive: true });
  await writeFile(path.join(folder, "Lowlands", "01 Night Drive.flac"), "audio");
  await writeFile(path.join(folder, "Lowlands", "CD2", "01 Tide.flac"), "audio");
  const directory = path.join(folder, "staging");
  await mkdir(directory);
  const torrent = {
    hash: "h1",
    name: "Lowlands",
    state: "downloading",
    progress: 0.5,
    tags: "aurral-1",
    save_path: "/downloads",
    files: [
      { name: "Lowlands/01 Night Drive.flac", size: 5, priority: 1 },
      { name: "Lowlands/CD2/01 Tide.flac", size: 5, priority: 1 },
      { name: "Lowlands/02 Skipped.flac", size: 5, priority: 0 },
      { name: "Lowlands/cover.jpg", size: 5, priority: 1 },
    ],
  };
  fake.torrents = [{ ...torrent, hash: "untagged", tags: "" }, torrent];

  assert.deepEqual(await qbittorrentSource.status({ id: "aurral-1", directory }), { done: false });
  fake.sid = "second";
  Object.assign(torrent, { state: "stalledUP", progress: 1 });
  assert.deepEqual(await qbittorrentSource.status({ id: "aurral-1", directory }), { done: true });
  assert.equal(torrent.tags, "aurral-1, aurral-imported");

  assert.equal(fake.logins, 2);
  assert.deepEqual((await readdir(directory, { recursive: true })).sort(), [
    "Lowlands",
    path.join("Lowlands", "01 Night Drive.flac"),
    path.join("Lowlands", "CD2"),
    path.join("Lowlands", "CD2", "01 Tide.flac"),
  ]);
  torrent.state = "error";
  await assert.rejects(
    qbittorrentSource.status({ id: "aurral-1", directory }),
    (error) => error instanceof DownloadSourceError && /error/.test(error.message),
  );

  assert.equal((await qbittorrentClient.testConnection()).connected, true);
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      ...settings.integrations,
      qbittorrent: { ...settings.integrations.qbittorrent, password: "wrong" },
    },
  });
  assert.equal((await qbittorrentClient.testConnection()).connected, false);
});

test.for(["stoppedUP", "pausedUP"])(
  "a %s torrent with every file skipped wakes its job and lets it try another release",
  async (state) => {
    const id = "aurral-1";
    const directory = path.join(folder, "staging");
    const torrent = {
      hash: "h1",
      name: "Lowlands",
      state,
      progress: 0,
      time_active: 69,
      tags: id,
      save_path: "/downloads",
      files: [{ name: "Tide.flac", size: 5, priority: 0 }],
    };
    fake.torrents = [torrent];
    assert.deepEqual(await qbittorrentSource.inFlight([id]), new Map());
    await assert.rejects(qbittorrentSource.status({ id, directory }), /no selected files/);
    torrent.files[0]!.priority = 1;
    assert.deepEqual(await qbittorrentSource.status({ id, directory }), { done: false });
  },
);

test("a second track selection cannot disable every file of an already narrowed torrent", async () => {
  const id = "aurral-1";
  const torrent = {
    hash: "h1",
    name: "Lowlands",
    state: "downloading",
    progress: 0,
    tags: id,
    save_path: "/downloads",
    files: [
      { name: "Tide.flac", size: 5, priority: 0 },
      { name: "Night Drive.flac", size: 5, priority: 1 },
    ],
  };
  fake.torrents = [torrent];
  await assert.rejects(
    qbittorrentSource.albums.files.keep({ id, paths: ["Missing.flac"] }),
    /no selected files/,
  );
  assert.deepEqual(
    torrent.files.map((file) => file.priority),
    [0, 1],
  );
  assert.equal(torrent.state, "downloading");
});

test("status fails a torrent qBittorrent has kept active for an hour without receiving data, and lets a queued one wait", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 7, 9, 0, 0) });
  const now = Date.UTC(2026, 11, 7, 9, 0, 0) / 1000;
  const directory = path.join(folder, "staging");
  const torrent = {
    hash: "h1",
    name: "Lowlands",
    state: "stalledDL",
    progress: 0.2,
    tags: "aurral-1",
    save_path: "/downloads",
    files: [],
    time_active: 3600,
    last_activity: now - 3600,
  };
  fake.torrents = [torrent];
  try {
    assert.deepEqual(await qbittorrentSource.inFlight(["aurral-1"]), new Map());
    await assert.rejects(
      qbittorrentSource.status({ id: "aurral-1", directory }),
      (error) =>
        error instanceof DownloadSourceError &&
        error.message === "qBittorrent received no data for an hour",
    );
    assert.deepEqual(
      await qbittorrentSource.status({ id: "aurral-1", directory, since: Date.now() - 60_000 }),
      { done: false },
    );
    Object.assign(torrent, { state: "metaDL", progress: 0 });
    assert.deepEqual(await qbittorrentSource.inFlight(["aurral-1"]), new Map());
    await assert.rejects(
      qbittorrentSource.status({ id: "aurral-1", directory }),
      DownloadSourceError,
    );
    Object.assign(torrent, { time_active: 3599, last_activity: now - 86_400, progress: 0.256 });
    assert.deepEqual(await qbittorrentSource.inFlight(["aurral-1"]), new Map([["aurral-1", 25]]));
    assert.deepEqual(await qbittorrentSource.status({ id: "aurral-1", directory }), {
      done: false,
    });
    Object.assign(torrent, { time_active: 86_400, last_activity: now - 3599 });
    assert.deepEqual(await qbittorrentSource.inFlight(["aurral-1"]), new Map([["aurral-1", 25]]));
    assert.deepEqual(await qbittorrentSource.status({ id: "aurral-1", directory }), {
      done: false,
    });
    Object.assign(torrent, { state: "queuedDL", time_active: 0, last_activity: now - 86_400 });
    assert.deepEqual(await qbittorrentSource.inFlight(["aurral-1"]), new Map([["aurral-1", 25]]));
    assert.deepEqual(await qbittorrentSource.status({ id: "aurral-1", directory }), {
      done: false,
    });
  } finally {
    vi.useRealTimers();
  }
});

test("discard removes an unfinished public or 0-byte private torrent and leaves a finished or partial private one seeding, marked as rejected", async () => {
  const torrent = { name: "", state: "downloading", save_path: "", files: [] };
  fake.torrents = [
    { ...torrent, hash: "other", progress: 0.1, tags: "" },
    {
      ...torrent,
      hash: "partial",
      progress: 0.4,
      downloaded: 1000,
      private: false,
      tags: "aurral-a",
    },
    { ...torrent, hash: "done", state: "uploading", progress: 1, tags: "aurral-b" },
    {
      ...torrent,
      hash: "private-empty",
      progress: 0,
      downloaded: 0,
      private: true,
      tags: "aurral-c",
    },
    {
      ...torrent,
      hash: "private-partial",
      progress: 0.4,
      downloaded: 5_000_000,
      private: true,
      tags: "aurral-d",
    },
    {
      ...torrent,
      hash: "private-bytes-only",
      progress: 0,
      downloaded: 16_384,
      private: true,
      tags: "aurral-e",
    },
  ];

  await qbittorrentSource.discard("aurral-a");
  await qbittorrentSource.discard("aurral-b");
  await qbittorrentSource.discard("aurral-c");
  await qbittorrentSource.discard("aurral-d");
  await qbittorrentSource.discard("aurral-e");

  assert.deepEqual(fake.deleted, ["partial", "private-empty"]);
  assert.deepEqual(fake.deletedTags, ["aurral-a", "aurral-b", "aurral-c", "aurral-d", "aurral-e"]);
  assert.equal(fake.torrents.find((torrent) => torrent.hash === "done")?.tags, "aurral-rejected");
  assert.equal(
    fake.torrents.find((torrent) => torrent.hash === "private-partial")?.tags,
    "aurral-rejected",
  );
  assert.equal(
    fake.torrents.find((torrent) => torrent.hash === "private-bytes-only")?.tags,
    "aurral-rejected",
  );
});

test("a stalled torrent records the release as tried, tries the next release, and keeps a partial private torrent seeding", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 7, 9, 0, 0) });
  const now = Date.UTC(2026, 11, 7, 9, 0, 0) / 1000;
  try {
    const album = path.join(folder, "Glass Coast - Lowlands");
    await mkdir(album);
    await writeFlacFixture(
      path.join(album, "02 Night Drive.flac"),
      { title: "Night Drive", artist: "Glass Coast", album: "Lowlands", track: 2 },
      { seconds: 1 },
    );
    fake.releases = [
      release("stalled-private", "Glass Coast - Lowlands (2020) [FLAC]", 50, "/release.torrent"),
      release("healthy", "Glass Coast - Lowlands (2020) [FLAC]", 10, "/release.torrent"),
    ];
    let adds = 0;
    fake.onAdd = (tags) => {
      adds += 1;
      if (adds === 1) {
        fake.torrents.push({
          hash: "h-stalled",
          name: "Glass Coast - Lowlands",
          state: "stalledDL",
          progress: 0.4,
          downloaded: 4_000_000,
          private: true,
          tags,
          save_path: "/downloads",
          files: [
            { name: "Glass Coast - Lowlands/02 Night Drive.flac", size: 30_000_000, priority: 1 },
          ],
          ...({ time_active: 3600, last_activity: now - 3600 } as Record<string, unknown>),
        });
        return;
      }
      fake.torrents.push({
        hash: "h-healthy",
        name: "Glass Coast - Lowlands",
        state: "downloading",
        progress: 0,
        tags,
        save_path: "/downloads",
        files: [
          { name: "Glass Coast - Lowlands/02 Night Drive.flac", size: 30_000_000, priority: 1 },
        ],
      });
    };
    const origStart = fake.started;
    assert.ok(origStart);
    const jobId = createTrackedJob(
      downloadTracker,
      {
        artistName: "Glass Coast",
        trackName: "Night Drive",
        albumName: "Lowlands",
        durationMs: 1000,
      },
      "qbittorrent-source",
    );
    const helpers = {
      failOrTryNextSource: async (_p: unknown, _j: unknown, message: string) => {
        throw new Error(message);
      },
    };
    const startSearch: Payload = { jobId, phase: "search", source: "qbittorrent" };
    const downloadStep = await processSourcePipelinePayload(
      startSearch,
      qbittorrentSource,
      helpers,
    );
    assert.ok(
      downloadStep &&
        "phase" in downloadStep &&
        downloadStep.phase === "download" &&
        downloadStep.source === "qbittorrent",
    );
    const pollStep = await processSourcePipelinePayload(downloadStep, qbittorrentSource, helpers);
    assert.ok(
      pollStep &&
        "phase" in pollStep &&
        pollStep.phase === "poll" &&
        pollStep.source === "qbittorrent",
    );
    Object.assign(fake.torrents[0]!, {
      state: "stalledDL",
      progress: 0.4,
      downloaded: 4_000_000,
      time_active: 3600,
      last_activity: now - 3600,
    });
    const nextTry = await processSourcePipelinePayload(
      { ...pollStep, pollingSince: Date.now() - 3_600_000 },
      qbittorrentSource,
      helpers,
    );
    assert.ok(nextTry && "phase" in nextTry && nextTry.phase === "download");
    assert.equal(nextTry.candidateIndex, 1);
    assert.deepEqual(fake.deleted, []);
    assert.equal(
      fake.torrents.find((torrent) => torrent.hash === "h-stalled")?.tags,
      "aurral-rejected",
    );
    assert.ok(
      trackedJob(downloadTracker, jobId).deniedRemoteSources?.some(
        ([source, key]) => source === "qbittorrent" && key === "album:stalled-private",
      ),
    );
  } finally {
    vi.useRealTimers();
  }
});

test("a tag deletion failure doesn't fail a discard", async () => {
  fake.failTagDeletion = true;
  fake.torrents = [
    {
      hash: "done",
      name: "",
      state: "uploading",
      progress: 1,
      tags: "aurral-done",
      save_path: "",
      files: [],
    },
  ];

  await qbittorrentSource.discard("aurral-done");

  assert.equal(fake.torrents[0]?.tags, "aurral-done, aurral-rejected");
});

test("cleanup removes imported and rejected torrents once qBittorrent stops seeding them", async () => {
  const torrent = { name: "", save_path: "", files: [], progress: 1 };
  fake.torrents = [
    { ...torrent, hash: "stopped", state: "stoppedUP", tags: "aurral-1, aurral-imported" },
    { ...torrent, hash: "paused", state: "pausedUP", tags: "aurral-2, aurral-imported" },
    { ...torrent, hash: "seeding", state: "uploading", tags: "aurral-3, aurral-imported" },
    { ...torrent, hash: "rejected", state: "stoppedUP", tags: "aurral-5, aurral-rejected" },
    { ...torrent, hash: "rejected-seeding", state: "uploading", tags: "aurral-6, aurral-rejected" },
    { ...torrent, hash: "unimported", state: "stoppedUP", tags: "aurral-4" },
    { ...torrent, hash: "other", state: "stoppedUP", tags: "" },
  ];

  await removeSeededTorrents();

  assert.deepEqual(fake.deleted, ["stopped|paused|rejected"]);
  assert.deepEqual(fake.deletedTags, ["aurral-1", "aurral-2", "aurral-5"]);
});

test("cleanup removes Aurral download tags no torrent carries, but keeps its cleanup tags", async () => {
  fake.tagList = [
    "aurral-orphan",
    "aurral-imported",
    "aurral-rejected",
    "aurral-live",
    "unrelated",
  ];
  fake.torrents = [
    {
      hash: "live",
      name: "",
      state: "downloading",
      progress: 0.2,
      tags: "aurral-live, unrelated",
      save_path: "",
      files: [],
    },
  ];

  await removeSeededTorrents();

  assert.deepEqual(fake.deletedTags, ["aurral-orphan"]);
  assert.deepEqual(fake.tagList, [
    "aurral-imported",
    "aurral-rejected",
    "aurral-live",
    "unrelated",
  ]);
});

// An album torrent of Lowlands whose files are on disk, as qBittorrent
// would save them, and that qBittorrent adds when Aurral sends it.
async function lowlandsTorrent(
  name = (title: string, place: number) => `0${place} ${title}`,
  extra: Partial<Torrent> = {},
) {
  const album = path.join(folder, "Glass Coast - Lowlands");
  await mkdir(album);
  const titles = ["Tide", "Night Drive"];
  for (const [index, title] of titles.entries())
    await writeFlacFixture(
      path.join(album, `${name(title, index + 1)}.flac`),
      { title, artist: "Glass Coast", album: "Lowlands", track: index + 1 },
      { seconds: 1 },
    );
  fake.releases = [release("lowlands", "Glass Coast - Lowlands (2020) [FLAC]", 5)];
  fake.onAdd = (tags) =>
    fake.torrents.push({
      hash: "h1",
      name: "Glass Coast - Lowlands",
      state: "downloading",
      progress: 0,
      tags,
      save_path: "/downloads",
      ...extra,
      files: titles.map((title, index) => ({
        name: `Glass Coast - Lowlands/${name(title, index + 1)}.flac`,
        size: 30_000_000,
        priority: 1,
      })),
    });
}

async function runPipeline(start: Payload, last?: string) {
  const fail = async (_payload: Payload, _job: unknown, message: string) => {
    throw new Error(message);
  };
  let payload: Payload | null = start;
  const phases: string[] = [];
  while (payload && payload.phase !== "done") {
    phases.push(payload.phase);
    const next: unknown = await processSourcePipelinePayload(payload, qbittorrentSource, {
      failOrTryNextSource: fail,
    });
    payload = next && typeof next === "object" && "phase" in next ? (next as Payload) : null;
    if (phases.at(-1) === last) break;
  }
  return phases;
}

test("a track request downloads only the track's file from an album torrent and files it", async () => {
  await lowlandsTorrent();
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Glass Coast",
      trackName: "Night Drive",
      albumName: "Lowlands",
      durationMs: 1000,
    },
    "qbittorrent-source",
  );

  assert.deepEqual(await runPipeline({ jobId, phase: "search", source: "qbittorrent" }), [
    "search",
    "download",
    "poll",
    "finalize",
  ]);
  assert.deepEqual(
    fake.torrents[0]?.files.map((file) => file.priority),
    [0, 1],
  );
  const job = trackedJob(downloadTracker, jobId);
  assert.equal(job.status, "done");
  assert.equal(job.releaseGuid, "album:lowlands");
  assert.deepEqual(fake.deleted, []);
});

test("a release whose GUID is a long magnet link is identified by its info hash and still downloads", async () => {
  await lowlandsTorrent();
  const hash = "c12fe1c06bba254a9dc9f519b335aa7c1367a88a";
  const trackers = Array.from({ length: 30 }, (_, index) =>
    encodeURIComponent(`udp://tracker${index}.example.org:1337/announce`),
  );
  const guid = `magnet:?xt=urn:btih:${hash}&dn=Glass+Coast+-+Lowlands&tr=${trackers.join("&tr=")}`;
  assert.ok(guid.length > 500);
  fake.releases = [release(guid, "Glass Coast - Lowlands (2020) [FLAC]", 5)];
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Glass Coast",
      trackName: "Night Drive",
      albumName: "Lowlands",
      durationMs: 1000,
    },
    "qbittorrent-source",
  );

  assert.deepEqual(await runPipeline({ jobId, phase: "search", source: "qbittorrent" }), [
    "search",
    "download",
    "poll",
    "finalize",
  ]);
  const job = trackedJob(downloadTracker, jobId);
  assert.equal(job.status, "done");
  assert.equal(job.releaseGuid, `album:urn:btih:${hash}`);
});

test("a track request downloads a private torrent in full but still files only the picked track", async () => {
  await lowlandsTorrent(undefined, { private: true });
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Glass Coast",
      trackName: "Night Drive",
      albumName: "Lowlands",
      durationMs: 1000,
    },
    "qbittorrent-source",
  );

  await runPipeline({ jobId, phase: "search", source: "qbittorrent" });
  // Nothing was skipped, so the private tracker sees a complete download.
  assert.deepEqual(
    fake.torrents[0]?.files.map((file) => file.priority),
    [1, 1],
  );
  assert.equal(trackedJob(downloadTracker, jobId).status, "done");
});

test("a private torrent's status links only the files Aurral kept, even across a retry", async (t) => {
  t.onTestFinished(() => {
    vi.restoreAllMocks();
  });
  await mkdir(path.join(folder, "Lowlands"), { recursive: true });
  await writeFile(path.join(folder, "Lowlands", "01 Night Drive.flac"), "audio");
  await writeFile(path.join(folder, "Lowlands", "02 Tide.flac"), "audio");
  await writeFile(path.join(folder, "Lowlands", "03 Drift.flac"), "audio");
  const directory = path.join(folder, "staging");
  await mkdir(directory);
  const torrent = {
    hash: "h1",
    name: "Lowlands",
    state: "downloading",
    progress: 0.5,
    tags: "aurral-1",
    save_path: "/downloads",
    private: true,
    files: [
      { name: "Lowlands/01 Night Drive.flac", size: 5, priority: 1 },
      { name: "Lowlands/02 Tide.flac", size: 5, priority: 1 },
      { name: "Lowlands/03 Drift.flac", size: 5, priority: 1 },
    ],
  };
  fake.torrents = [torrent];

  await qbittorrentSource.albums.files.keep({ id: "aurral-1", paths: [torrent.files[0]!.name] });
  Object.assign(torrent, { state: "stalledUP", progress: 1 });

  const originalAddTag = qbittorrentClient.addTag.bind(qbittorrentClient);
  vi.spyOn(qbittorrentClient, "addTag")
    .mockRejectedValueOnce(new Error("qBittorrent offline"))
    .mockImplementationOnce(async (hash, tag) => {
      await qbittorrentSource.albums.files.keep({
        id: "aurral-1",
        paths: [torrent.files[1]!.name, "Lowlands/cover.jpg"],
      });
      return originalAddTag(hash, tag);
    });
  await assert.rejects(
    qbittorrentSource.status({ id: "aurral-1", directory }),
    /qBittorrent offline/,
  );

  assert.deepEqual(await qbittorrentSource.status({ id: "aurral-1", directory }), { done: true });
  assert.deepEqual((await readdir(directory, { recursive: true })).sort(), [
    "Lowlands",
    path.join("Lowlands", "01 Night Drive.flac"),
    path.join("Lowlands", "02 Tide.flac"),
  ]);
  assert.equal(
    db.prepare("SELECT value FROM settings WHERE key = ?").get("qbittorrentKeptFiles:aurral-1"),
    undefined,
  );
});

test("discarding a private torrent clears its kept files", async () => {
  fake.torrents = [
    {
      hash: "h1",
      name: "Lowlands",
      state: "downloading",
      progress: 0.2,
      tags: "aurral-discard",
      save_path: "/downloads",
      private: true,
      files: [{ name: "Lowlands/01 Night Drive.flac", size: 5, priority: 1 }],
    },
  ];
  await qbittorrentSource.albums.files.keep({
    id: "aurral-discard",
    paths: ["Lowlands/01 Night Drive.flac"],
  });
  await qbittorrentSource.discard("aurral-discard");
  assert.equal(
    db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get("qbittorrentKeptFiles:aurral-discard"),
    undefined,
  );
});

test("a finished torrent Aurral can't take files from fails with the cause and isn't downloaded again", async (t) => {
  t.onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const cases = [
    {
      prepare: () => rm(path.join(folder, "Glass Coast - Lowlands"), { recursive: true }),
      error: /can't find .*Glass Coast - Lowlands.* Add a remote path mapping for qBittorrent/,
    },
    {
      prepare: async () => {
        const full = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
        vi.spyOn(fs, "link").mockRejectedValue(full);
        vi.spyOn(fs, "copyFile").mockRejectedValue(full);
      },
      error: /Aurral couldn't copy .*Night Drive\.flac: no space left on device$/,
    },
  ];
  for (const { prepare, error } of cases) {
    db.exec("DELETE FROM rejected_download_sources");
    await rm(folder, { recursive: true, force: true });
    await mkdir(folder);
    fake.torrents = [];
    fake.added = [];
    fake.deleted = [];
    await lowlandsTorrent();
    await prepare();
    const jobId = createTrackedJob(
      downloadTracker,
      { artistName: "Glass Coast", trackName: "Night Drive", albumName: "Lowlands" },
      "qbittorrent-source",
    );
    const search = { jobId, phase: "search", source: "qbittorrent" } as const;

    await assert.rejects(runPipeline(search), error);
    await assert.rejects(runPipeline(search), /No matching album/);
    assert.equal(fake.added.length, 1);
    assert.deepEqual(fake.deleted, []);
    assert.match(
      fake.torrents.find((torrent) => torrent.hash === "h1")?.tags ?? "",
      /aurral-rejected/,
    );
  }
});

test("a track request downloads the whole album when the file names don't show the track, and picks it by its tags", async () => {
  for (const name of [
    (_title: string, place: number) => `Track ${place}`,
    (_title: string, place: number) => `0${place}_track_0${place}`,
    (_title: string, place: number) => `0${place}_ae4e0e63aeb${place}`,
  ]) {
    await rm(folder, { recursive: true, force: true });
    await mkdir(folder);
    fake.torrents = [];
    fake.added = [];
    await lowlandsTorrent(name);
    const jobId = createTrackedJob(
      downloadTracker,
      {
        artistName: "Glass Coast",
        trackName: "Night Drive",
        albumName: "Lowlands",
        durationMs: 1000,
      },
      "qbittorrent-source",
    );

    await runPipeline({ jobId, phase: "search", source: "qbittorrent" });
    assert.deepEqual(
      fake.torrents[0]?.files.map((file) => file.priority),
      [1, 1],
    );
    assert.equal(trackedJob(downloadTracker, jobId).status, "done");
  }
});

// A request for the second track of Lowlands, whose release has these tracks.
const priorities = () => fake.torrents[0]?.files.map((file) => file.priority);

for (const indexer of ["same", "another"] as const) {
  for (const imported of [false, true]) {
    test(`a second track from ${indexer} indexer's copy of ${imported ? "an imported" : "an unfinished"} torrent adds its file`, async () => {
      await lowlandsTorrent(undefined, { hash: hexHash });
      const offer = (guid: string) => {
        fake.releases = fake.releases.map((entry) => ({
          ...entry,
          guid,
          downloadUrl: undefined,
          magnetUrl: `magnet:?xt=urn:btih:${hexHash}`,
        }));
      };
      const request = (trackName: string) => ({
        jobId: createTrackedJob(
          downloadTracker,
          { artistName: "Glass Coast", trackName, albumName: "Lowlands", durationMs: 1000 },
          "qbittorrent-shared",
        ),
        phase: "search",
        source: "qbittorrent" as const,
      });

      offer("first");
      const first = request("Night Drive");
      await runPipeline(first, imported ? undefined : "download");
      assert.deepEqual(priorities(), [0, 1]);
      const torrent = fake.torrents[0];
      assert.ok(torrent);
      if (!imported) Object.assign(torrent, { state: "downloading", progress: 0.4 });

      if (indexer === "another") offer("second");
      const second = request("Tide");
      await runPipeline(second);
      assert.deepEqual(priorities(), [1, 1]);
      assert.equal(trackedJob(downloadTracker, second.jobId).status, "done");
      assert.match(
        String(trackedJob(downloadTracker, second.jobId).finalPath),
        /Tide[^/]*\.flac$/u,
      );
      assert.equal(fake.added.length, 1);
      assert.equal(fake.torrents.length, 1);
      assert.equal(torrent.tags.split(",").filter((tag) => /aurral-\w{8}-/u.test(tag)).length, 1);
    });
  }
}

test("a finished torrent waits for a file that was just turned back on", async () => {
  const torrent = existingTorrent("aurral-1");
  fake.torrents = [torrent];
  torrent.files = [{ name: "Tide.flac", size: 10, priority: 1, progress: 0.2 }];
  assert.deepEqual(await qbittorrentSource.status({ id: "aurral-1", directory: folder }), {
    done: false,
  });
});

test("a finished torrent starts only once qBittorrent sees the file turned back on, so its seeding limit can't stop it", async () => {
  const torrent = existingTorrent("aurral-1, aurral-imported");
  fake.torrents = [torrent];
  torrent.files = [
    { name: "Tide.flac", size: 10, priority: 0, progress: 0 },
    { name: "Night Drive.flac", size: 10, priority: 1, progress: 1 },
  ];
  let reads = 0;
  fake.onList = () => {
    if (torrent.files[0]?.priority === 1 && ++reads === 3) torrent.progress = 0.5;
  };
  const progressAtStart: number[] = [];
  fake.onStart = ({ progress }) => progressAtStart.push(progress);
  await qbittorrentSource.albums.files.keep({ id: "aurral-1", paths: ["Tide.flac"] });
  assert.deepEqual(progressAtStart, [0.5]);
});

test("dropping a job on a torrent Aurral imported from keeps it seeding", async () => {
  const torrent = existingTorrent("aurral-1, aurral-imported", 0.5);
  fake.torrents = [torrent];
  torrent.files = [
    { name: "Night Drive.flac", size: 10, priority: 1, progress: 1 },
    { name: "Tide.flac", size: 10, priority: 1, progress: 0.1 },
  ];
  await qbittorrentSource.discard("aurral-1");
  assert.deepEqual(fake.deleted, []);
  assert.deepEqual(priorities(), [1, 0]);
});

async function lowlandsAlbumJob(t: TestContext, titles: string[]) {
  await serveGroups(t, [
    brainzmashGroup({
      id: "lowlands-group",
      title: "Lowlands",
      artist: "Glass Coast",
      releases: [
        {
          id: "lowlands-release",
          tracks: titles.map((title) => ({ title, durationMs: 1000 })),
        },
      ],
    }),
  ]);
  return createTrackedJob(
    downloadTracker,
    {
      artistName: "Glass Coast",
      trackName: titles[1] ?? "",
      albumName: "Lowlands",
      albumMbid: "lowlands-group",
      releaseMbid: "lowlands-release",
      trackNumber: 2,
      durationMs: 1000,
    },
    "qbittorrent-source",
  );
}

for (const style of ["numbered", "scene", "underscored", "multi-disc-underscored"] as const) {
  test(`an album attempt picks just the requested track from ${style} file names`, async (t) => {
    const namer =
      style === "scene"
        ? (title: string, place: number) =>
            `0${place}-glass_coast-${title.toLowerCase().replaceAll(" ", "_")}`
        : style === "underscored"
          ? (title: string, place: number) =>
              `0${place}_glass_coast_-_${title.toLowerCase().replaceAll(" ", "_")}`
          : style === "multi-disc-underscored"
            ? (title: string, place: number) =>
                `1-0${place}_glass_coast_-_${title.toLowerCase().replaceAll(" ", "_")}`
            : undefined;
    await lowlandsTorrent(namer);
    const jobId = await lowlandsAlbumJob(t, ["Tide", "Night Drive"]);

    await runPipeline({
      jobId,
      phase: "search",
      source: "qbittorrent",
      albumGrab: true,
      albumGroupJobIds: [jobId],
      releaseMbid: "lowlands-release",
    });
    assert.deepEqual(
      fake.torrents[0]?.files.map((file) => file.priority),
      [0, 1],
    );
    const job = trackedJob(downloadTracker, jobId);
    assert.equal(job.status, "done");
    await access(String(job.finalPath));
    assert.deepEqual(fake.deleted, []);
  });
}

test("an album attempt that joins a torrent another attempt narrowed adds its own picks", async (t) => {
  await lowlandsTorrent();
  const first = await lowlandsAlbumJob(t, ["Tide", "Night Drive"]);
  const second = createTrackedJob(
    downloadTracker,
    {
      artistName: "Glass Coast",
      trackName: "Tide",
      albumName: "Lowlands",
      albumMbid: "lowlands-group",
      releaseMbid: "lowlands-release",
      trackNumber: 1,
      durationMs: 1000,
    },
    "qbittorrent-playlist",
  );
  const attempt = (jobId: string) => ({
    jobId,
    phase: "search",
    source: "qbittorrent" as const,
    albumGrab: true,
    albumGroupJobIds: [jobId],
    releaseMbid: "lowlands-release",
  });

  await runPipeline(attempt(first), "download");
  await runPipeline(attempt(second), "poll");
  assert.equal(fake.added.length, 1);
  assert.deepEqual(
    fake.torrents[0]?.files.map((file) => file.priority),
    [1, 1],
  );
});

test("an album upgrade keeps seeding the torrent it imported from", async (t) => {
  await lowlandsTorrent();
  const originalId = await lowlandsAlbumJob(t, ["Tide", "Night Drive"]);
  downloadTracker.setDone(originalId, path.join(folder, "old.mp3"), "Lowlands");
  downloadTracker.updateQuality(originalId, { tier: "mp3-128" });
  const jobId = downloadTracker.addUpgradeJob(trackedJob(downloadTracker, originalId));
  assert.ok(jobId);

  await runPipeline({
    jobId,
    phase: "search",
    source: "qbittorrent",
    albumGrab: true,
    albumGroupJobIds: [jobId],
    releaseMbid: "lowlands-release",
    upgrade: true,
    upgradeForJobId: originalId,
  });
  assert.equal(downloadTracker.getJob(jobId), null);
  assert.equal(trackedJob(downloadTracker, originalId).qualityTier, "flac-standard");
  assert.deepEqual(fake.deleted, []);
});

test("an album attempt leaves a finished torrent it imported nothing from seeding, marked as rejected", async (t) => {
  await lowlandsTorrent((_title, place) => `Track ${place}`);
  const jobId = await lowlandsAlbumJob(t, ["Harbor", "Pier"]);

  await runPipeline(
    {
      jobId,
      phase: "search",
      source: "qbittorrent",
      albumGrab: true,
      albumGroupJobIds: [jobId],
      releaseMbid: "lowlands-release",
    },
    "finalize",
  );
  assert.notEqual(trackedJob(downloadTracker, jobId).status, "done");
  assert.deepEqual(fake.deleted, []);
  assert.match(
    fake.torrents.find((torrent) => torrent.hash === "h1")?.tags ?? "",
    /aurral-rejected/,
  );
});

test("an album attempt rejects a release whose named files lack the requested bonus track before downloading and tries the deluxe torrent", async (t) => {
  const deluxe = path.join(folder, "Glass Coast - Lowlands (Deluxe)");
  await mkdir(deluxe);
  for (const [index, title] of ["Tide", "Night Drive", "Afterglow"].entries())
    await writeFlacFixture(
      path.join(deluxe, `0${index + 1} ${title}.flac`),
      { title, artist: "Glass Coast", album: "Lowlands", track: index + 1 },
      { seconds: 1 },
    );
  fake.releases = [
    release("standard-1", "Glass Coast - Lowlands (2020) [FLAC]", 80),
    release("standard-2", "Glass Coast - Lowlands (2020) [FLAC]", 50),
    release("deluxe", "Glass Coast - Lowlands (Deluxe) (2020) [FLAC]", 10),
  ];
  let adds = 0;
  fake.onAdd = (tags) => {
    adds += 1;
    if (adds <= 2) {
      fake.torrents.push({
        hash: `h-std-${adds}`,
        name: "Glass Coast - Lowlands",
        state: "stoppedDL",
        progress: 0,
        downloaded: 0,
        private: true,
        tags,
        save_path: "/downloads",
        files: [
          { name: "Glass Coast - Lowlands/01 Tide.flac", size: 30_000_000, priority: 1 },
          { name: "Glass Coast - Lowlands/02 Night Drive.flac", size: 30_000_000, priority: 1 },
        ],
      });
      return;
    }
    fake.torrents.push({
      hash: "h-deluxe",
      name: "Glass Coast - Lowlands (Deluxe)",
      state: "stoppedDL",
      progress: 0,
      downloaded: 0,
      tags,
      save_path: "/downloads",
      files: [
        { name: "Glass Coast - Lowlands (Deluxe)/01 Tide.flac", size: 30_000_000, priority: 1 },
        {
          name: "Glass Coast - Lowlands (Deluxe)/02 Night Drive.flac",
          size: 30_000_000,
          priority: 1,
        },
        {
          name: "Glass Coast - Lowlands (Deluxe)/03 Afterglow.flac",
          size: 30_000_000,
          priority: 1,
        },
      ],
    });
  };
  await serveGroups(t, [
    brainzmashGroup({
      id: "lowlands-group",
      title: "Lowlands",
      artist: "Glass Coast",
      releases: [
        {
          id: "lowlands-deluxe",
          tracks: ["Tide", "Night Drive", "Afterglow"].map((title) => ({
            title,
            durationMs: 1000,
          })),
        },
      ],
    }),
  ]);
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Glass Coast",
      trackName: "Afterglow",
      albumName: "Lowlands",
      albumMbid: "lowlands-group",
      releaseMbid: "lowlands-deluxe",
      trackNumber: 3,
      durationMs: 1000,
    },
    "qbittorrent-source",
  );

  await runPipeline({
    jobId,
    phase: "search",
    source: "qbittorrent",
    albumGrab: true,
    albumGroupJobIds: [jobId],
    releaseMbid: "lowlands-deluxe",
  });
  assert.deepEqual(fake.started, ["h-deluxe"]);
  assert.deepEqual(fake.deleted, ["h-std-1", "h-std-2"]);
  assert.deepEqual(
    fake.torrents
      .find((torrent) => torrent.hash === "h-deluxe")
      ?.files.map((file) => file.priority),
    [0, 0, 1],
  );
  assert.equal(trackedJob(downloadTracker, jobId).status, "done");
});

test("an album attempt still selects only the requested track when the torrent is a shorter edition that includes it", async (t) => {
  await lowlandsTorrent();
  const jobId = await lowlandsAlbumJob(t, ["Tide", "Night Drive", "Afterglow"]);

  await runPipeline({
    jobId,
    phase: "search",
    source: "qbittorrent",
    albumGrab: true,
    albumGroupJobIds: [jobId],
    releaseMbid: "lowlands-release",
  });
  assert.deepEqual(
    fake.torrents[0]?.files.map((file) => file.priority),
    [0, 1],
  );
  assert.equal(trackedJob(downloadTracker, jobId).status, "done");
});

test("an album attempt keeps all files when another requested track might be in an opaque file", async (t) => {
  const album = path.join(folder, "Glass Coast - Lowlands");
  await mkdir(album);
  const files = [
    ["01 Tide.flac", "Tide", 1],
    ["02 Night Drive.flac", "Night Drive", 2],
    ["Track_03.flac", "Afterglow", 3],
  ] as const;
  for (const [name, title, track] of files)
    await writeFlacFixture(
      path.join(album, name),
      { title, artist: "Glass Coast", album: "Lowlands", track },
      { seconds: 1 },
    );
  fake.releases = [release("lowlands-opaque", "Glass Coast - Lowlands (2020) [FLAC]", 5)];
  fake.onAdd = (tags) =>
    fake.torrents.push({
      hash: "h-opaque",
      name: "Glass Coast - Lowlands",
      state: "stoppedDL",
      progress: 0,
      tags,
      save_path: "/downloads",
      files: files.map(([name]) => ({
        name: `Glass Coast - Lowlands/${name}`,
        size: 30_000_000,
        priority: 1,
      })),
    });
  const secondId = await lowlandsAlbumJob(t, ["Tide", "Night Drive", "Afterglow"]);
  const thirdId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Glass Coast",
      trackName: "Afterglow",
      albumName: "Lowlands",
      albumMbid: "lowlands-group",
      releaseMbid: "lowlands-release",
      trackNumber: 3,
      durationMs: 1000,
    },
    "qbittorrent-source",
  );

  await runPipeline({
    jobId: secondId,
    phase: "search",
    source: "qbittorrent",
    albumGrab: true,
    albumGroupJobIds: [secondId, thirdId],
    releaseMbid: "lowlands-release",
  });
  assert.deepEqual(
    fake.torrents[0]?.files.map((file) => file.priority),
    [1, 1, 1],
  );
  assert.equal(trackedJob(downloadTracker, secondId).status, "done");
  assert.equal(trackedJob(downloadTracker, thirdId).status, "done");
});

for (const layout of ["album-only", "flat"] as const) {
  for (const albumGrab of [false, true]) {
    test(`${albumGrab ? "an album attempt" : "a track request"} selects only its file from a ${layout} torrent`, async (t) => {
      const prefix = layout === "album-only" ? "Lowlands/" : "";
      if (prefix) await mkdir(path.join(folder, "Lowlands"));
      for (const [index, title] of ["Tide", "Night Drive"].entries())
        await writeFlacFixture(
          path.join(folder, `${prefix}0${index + 1} - ${title}.flac`),
          { title, artist: "Glass Coast", album: "Lowlands", track: index + 1 },
          { seconds: 1 },
        );
      fake.releases = [
        release(`lowlands-${layout}-${albumGrab}`, "Glass Coast - Lowlands (2020) [FLAC]", 5),
      ];
      fake.onAdd = (tags) =>
        fake.torrents.push({
          hash: `h-${layout}-${albumGrab}`,
          name: "Lowlands",
          state: "stoppedDL",
          progress: 0,
          tags,
          save_path: "/downloads",
          files: [
            { name: `${prefix}01 - Tide.flac`, size: 30_000_000, priority: 1 },
            { name: `${prefix}02 - Night Drive.flac`, size: 30_000_000, priority: 1 },
            ...(layout === "flat" ? [{ name: "Scans/cover.jpg", size: 50_000, priority: 1 }] : []),
          ],
        });
      const jobId = albumGrab
        ? await lowlandsAlbumJob(t, ["Tide", "Night Drive"])
        : createTrackedJob(
            downloadTracker,
            {
              artistName: "Glass Coast",
              trackName: "Night Drive",
              albumName: "Lowlands",
              durationMs: 1000,
            },
            "qbittorrent-source",
          );

      await runPipeline(
        albumGrab
          ? {
              jobId,
              phase: "search",
              source: "qbittorrent",
              albumGrab: true,
              albumGroupJobIds: [jobId],
              releaseMbid: "lowlands-release",
            }
          : { jobId, phase: "search", source: "qbittorrent" },
      );
      assert.deepEqual(
        fake.torrents[0]?.files.map((file) => file.priority),
        layout === "flat" ? [0, 1, 0] : [0, 1],
      );
      assert.equal(trackedJob(downloadTracker, jobId).status, "done");
    });
  }
}

test("a single-track request rejects a torrent whose named files lack the track before downloading and tries the next release", async () => {
  await lowlandsTorrent();
  fake.releases = [
    release("wrong-1", "Glass Coast - Lowlands (2020) [FLAC]", 90),
    release("wrong-2", "Glass Coast - Lowlands (2020) [FLAC]", 60),
    release("right", "Glass Coast - Lowlands (2020) [FLAC]", 10),
  ];
  let adds = 0;
  fake.onAdd = (tags) => {
    adds += 1;
    fake.torrents.push({
      hash: `h-${adds}`,
      name: "Glass Coast - Lowlands",
      state: "stoppedDL",
      progress: 0,
      downloaded: 0,
      tags,
      save_path: "/downloads",
      files:
        adds <= 2
          ? [
              { name: "Glass Coast - Lowlands/01 Tide.flac", size: 30_000_000, priority: 1 },
              { name: "Glass Coast - Lowlands/02 Harbor.flac", size: 30_000_000, priority: 1 },
            ]
          : [
              { name: "Glass Coast - Lowlands/01 Tide.flac", size: 30_000_000, priority: 1 },
              { name: "Glass Coast - Lowlands/02 Night Drive.flac", size: 30_000_000, priority: 1 },
            ],
    });
  };
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Glass Coast",
      trackName: "Night Drive",
      albumName: "Lowlands",
      durationMs: 1000,
    },
    "qbittorrent-source",
  );

  await runPipeline({ jobId, phase: "search", source: "qbittorrent" });
  assert.deepEqual(fake.started, ["h-3"]);
  assert.deepEqual(fake.deleted, ["h-1", "h-2"]);
  assert.equal(trackedJob(downloadTracker, jobId).status, "done");
});

test("a torrent with no audio files is rejected before downloading, while a manual selection still downloads", async () => {
  await lowlandsTorrent();
  fake.releases = [
    release("no-audio", "Glass Coast - Lowlands (2020) [FLAC]", 90),
    release("has-audio", "Glass Coast - Lowlands (2020) [FLAC]", 10),
  ];
  let adds = 0;
  fake.onAdd = (tags) => {
    adds += 1;
    fake.torrents.push({
      hash: `h-${adds}`,
      name: "Glass Coast - Lowlands",
      state: "stoppedDL",
      progress: 0,
      downloaded: 0,
      tags,
      save_path: "/downloads",
      files:
        adds === 1
          ? [
              { name: "Glass Coast - Lowlands/album.nfo", size: 1000, priority: 1 },
              { name: "Glass Coast - Lowlands/album.rar", size: 300_000_000, priority: 1 },
            ]
          : [
              { name: "Glass Coast - Lowlands/01 Tide.flac", size: 30_000_000, priority: 1 },
              { name: "Glass Coast - Lowlands/02 Night Drive.flac", size: 30_000_000, priority: 1 },
            ],
    });
  };
  const jobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Glass Coast",
      trackName: "Night Drive",
      albumName: "Lowlands",
      durationMs: 1000,
    },
    "qbittorrent-source",
  );

  await runPipeline({ jobId, phase: "search", source: "qbittorrent" });
  assert.deepEqual(fake.started, ["h-2"]);
  assert.deepEqual(fake.deleted, ["h-1"]);
  assert.equal(trackedJob(downloadTracker, jobId).status, "done");

  fake.torrents = [];
  fake.added = [];
  fake.started = [];
  fake.deleted = [];
  fake.releases = [release("manual-mismatch", "Glass Coast - Lowlands (2020) [FLAC]", 50)];
  fake.onAdd = (tags) =>
    fake.torrents.push({
      hash: "h-manual",
      name: "Glass Coast - Lowlands",
      state: "stoppedDL",
      progress: 0,
      downloaded: 0,
      tags,
      save_path: "/downloads",
      files: [{ name: "Glass Coast - Lowlands/01 Tide.flac", size: 30_000_000, priority: 1 }],
    });
  const manualJobId = createTrackedJob(
    downloadTracker,
    {
      artistName: "Glass Coast",
      trackName: "Afterglow",
      albumName: "Lowlands",
      durationMs: 1000,
    },
    "qbittorrent-source",
  );
  await runPipeline(
    { jobId: manualJobId, phase: "search", source: "qbittorrent", manualSelection: true },
    "download",
  );
  assert.deepEqual(fake.started, ["h-manual"]);
  assert.deepEqual(fake.deleted, []);
});
