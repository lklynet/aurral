import { blockedHosts } from "../offline-guard.ts";
import { performance } from "node:perf_hooks";
import type { Server } from "node:http";
import { mkdir, stat, writeFile, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { delimiter, dirname, join } from "node:path";
import type Database from "better-sqlite3";
import sharp from "sharp";
import {
  applyIsolatedBackendEnv,
  cleanupIsolatedState,
  createIsolatedStateDir,
  createMockHttpServer,
  listeningAddress,
} from "../helpers/backendTestHarness.ts";
import {
  seedPerfLibrary,
  seedPerfListening,
  seedPerfNeighbor,
  seedPerfPlaylistJobs,
  uuid,
} from "./seed.ts";
import type { PerfContext, Scenario } from "./scenarios.ts";
import { DISCOVER_ARTIST, PERF_LABEL } from "./scenarios.ts";
import { poolIndex, sixties, version } from "../helpers/playlistPools.ts";

const SUBSONIC_AUTH = { u: "test", p: "password", v: "1.16.1", c: "perf", f: "json" };
// Pin the perf clock off December so Wrapped season does not shift app shell bytes across calendar boundaries.
const PERF_CLOCK_START_MS = Date.UTC(2026, 6, 1);

function pinPerfClock() {
  const RealDate = globalThis.Date;
  const startedAt = RealDate.now();
  const now = () => PERF_CLOCK_START_MS + (RealDate.now() - startedAt);
  globalThis.Date = new Proxy(RealDate, {
    construct(target, args, newTarget) {
      const value: unknown = Reflect.construct(target, args.length ? args : [now()], newTarget);
      if (value instanceof RealDate) return value;
      throw new TypeError("Expected Date instance");
    },
    apply() {
      return new RealDate(now()).toString();
    },
    get(target, prop, receiver) {
      if (prop === "now") return now;
      const value: unknown = Reflect.get(target, prop, receiver);
      return value;
    },
  });
  return () => {
    globalThis.Date = RealDate;
  };
}

const LARGE_TABLES = new Set([
  "library_artists",
  "library_albums",
  "library_tracks",
  "library_album_tracks",
  "library_media_files",
  "library_entity_genres",
  "library_search_documents",
  "play_events",
  "play_album_stats",
  "subsonic_stars",
  "download_jobs",
]);

function recordStatements(db: Database.Database) {
  const executed = new Map<string, unknown[]>();
  let count = 0;
  const prototype = Reflect.getPrototypeOf(db.prepare("SELECT 1"));
  if (!prototype) throw new Error("better-sqlite3 statements have no prototype to wrap");
  for (const method of ["run", "get", "all", "iterate"]) {
    const original: unknown = Reflect.get(prototype, method);
    if (typeof original !== "function") throw new Error(`Statement.${method} is missing`);
    Reflect.set(
      prototype,
      method,
      function (this: Database.Statement<unknown[], unknown>, ...args: unknown[]) {
        count += 1;
        if (!executed.has(this.source)) executed.set(this.source, args);
        const result: unknown = Reflect.apply(original, this, args);
        return result;
      },
    );
  }
  return {
    take() {
      const result = { count, executed: new Map(executed) };
      count = 0;
      executed.clear();
      return result;
    },
  };
}

function scannedTables(db: Database.Database, executed: Map<string, unknown[]>) {
  const tables = new Set<string>();
  for (const [source, args] of executed) {
    if (!/^\s*(WITH|SELECT)/i.test(source)) continue;
    const plan = db
      .prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${source}`)
      .all(...args);
    for (const { detail } of plan) {
      const match = /^SCAN (\w+)(?: AS \w+)?$/.exec(detail);
      if (match && LARGE_TABLES.has(match[1]!)) tables.add(match[1]!);
    }
  }
  return [...tables].sort();
}

export type ScenarioResult = {
  queries: number;
  bytes: number;
  scans: string[];
  calls: Record<string, number>;
  ms: number;
};

const PERF_LABEL_ALBUM = "90000000-0000-4000-8000-000000000021";

const editorialPerfIndex = {
  version: 2,
  channels: [
    { key: "jazz", name: "Jazz" },
    { key: "rock", name: "Rock" },
  ],
  moods: ["nocturnal", "warm"],
  moments: ["late-night", "morning"],
  playlists: [
    {
      id: "1960s-jazz",
      version,
      name: "60s Jazz",
      description: "Golden-era hard bop and modal sessions from the 1960s.",
      archetype: "decade",
      tier: 2,
      coverStyle: "era",
      image: null,
      channels: ["jazz"],
      genres: ["jazz"],
      moods: ["warm"],
      moments: [],
      decade: 1960,
      era: [1960, 1969],
      sigArtists: [],
      trackCount: 30,
    },
    {
      id: "essentials-rock",
      version,
      name: "Rock Essentials",
      description: "Foundational rock songs across the decades.",
      archetype: "essentials",
      tier: 3,
      coverStyle: "essentials",
      image: null,
      channels: ["rock"],
      genres: ["rock"],
      moods: [],
      moments: [],
      sigArtists: [],
      trackCount: 30,
    },
    {
      id: "late-night-jazz",
      version,
      name: "Midnight Velvet Jazz",
      description: "Quiet brass and brushed drums for after hours.",
      archetype: "mood",
      tier: 1,
      coverStyle: "mood",
      image: null,
      channels: ["jazz"],
      genres: ["jazz"],
      moods: ["nocturnal"],
      moments: ["late-night"],
      sigArtists: [],
      trackCount: 30,
    },
    {
      id: "scene-tokyo-jazz",
      version,
      name: "Tokyo Vinyl Kissa",
      description: "Late-night jazz listening bars and deep Tokyo cuts.",
      archetype: "scene",
      tier: 1,
      coverStyle: "scene",
      image: null,
      channels: ["jazz"],
      genres: ["jazz"],
      moods: ["nocturnal"],
      moments: ["late-night"],
      region: "Tokyo",
      sigArtists: [],
      trackCount: 30,
    },
    {
      id: "label-blue-note",
      version,
      name: "Sound of Blue Note",
      description: "Classic hard bop and soulful grooves from Blue Note.",
      archetype: "label",
      tier: 1,
      coverStyle: "label",
      image: null,
      channels: ["jazz"],
      genres: ["jazz"],
      moods: ["warm"],
      moments: [],
      sigArtists: [],
      trackCount: 30,
    },
  ],
};

function fakeEditorialBody(pathname: string) {
  if (pathname === "/v1/editorial") return editorialPerfIndex;
  if (pathname.startsWith("/v1/editorial-artists/")) {
    return { artists: { [DISCOVER_ARTIST]: { "essentials-rock": version } } };
  }
  const match = /^\/v1\/editorial\/([^/]+)\/0$/.exec(pathname);
  if (match) {
    const entry = editorialPerfIndex.playlists.find((p) => p.id === match[1]);
    if (entry) {
      return {
        id: entry.id,
        version,
        name: entry.name,
        description: entry.description,
        relatedIds: ["late-night-jazz", "scene-tokyo-jazz"],
        tracks: sixties.tracks,
      };
    }
  }
  if (pathname === `/v1/label/${PERF_LABEL}`) {
    return {
      id: PERF_LABEL,
      name: "Perf Records",
      releases: [
        {
          id: PERF_LABEL_ALBUM,
          title: "Perf Label Album",
          artistId: DISCOVER_ARTIST,
          artistName: "Perf Metadata Artist",
          secondaryTypes: [],
          cover: null,
        },
      ],
    };
  }
  if (pathname === `/v1/album/${PERF_LABEL_ALBUM}`) {
    return {
      id: PERF_LABEL_ALBUM,
      title: "Perf Label Album",
      artistId: DISCOVER_ARTIST,
      artists: [{ id: DISCOVER_ARTIST, name: "Perf Metadata Artist" }],
      genres: ["Rock"],
      releases: [
        {
          id: "perf-rel-1",
          tracks: [
            {
              recordingId: "90000000-0000-4000-8000-000000000031",
              title: "Perf Label Song",
              popular: true,
              durationMs: 210_000,
            },
          ],
        },
      ],
    };
  }
  return null;
}

async function startFakeMetadata() {
  let calls = 0;
  const discography = Array.from({ length: 65 }, (_, index) => ({
    id: `80000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    title: index === 0 ? "Perf Studio Album" : `Perf Live Album ${index}`,
    type: "Album",
    secondaryTypes: index === 0 ? [] : ["Live"],
    releaseStatuses: ["Official"],
    firstReleaseDate: "2000-01-01",
  }));
  const server = await createMockHttpServer((request, response) => {
    calls += 1;
    const pathname = new URL(request.url ?? "/", "http://metadata").pathname;
    const [, kind, id] = /^\/v1\/(artist|album|genre)\/([^/]+)$/.exec(pathname) ?? [];
    const editorialBody = fakeEditorialBody(pathname);
    const body =
      editorialBody ??
      (pathname === "/v1/playlists"
        ? poolIndex
        : pathname.startsWith("/v1/playlist-artists/")
          ? { artists: { [DISCOVER_ARTIST]: { "essentials-rock": version } } }
          : /^\/v1\/playlists\/(?:1960s-|essentials-)(?:jazz|rock|bebop)\/0$/.test(pathname)
            ? sixties
            : pathname === "/v1/search"
              ? { artists: [], albums: [], tracks: [] }
              : pathname === "/v1/search/artist"
                ? { artists: [] }
                : pathname === "/v1/search/album"
                  ? { albums: [] }
                  : pathname === "/v1/search/track"
                    ? { tracks: [] }
                    : pathname.startsWith("/search/")
                      ? []
                      : kind === "artist" && id
                        ? {
                            id,
                            name: "Perf Metadata Artist",
                            genres: ["Rock"],
                            albums: id === DISCOVER_ARTIST ? discography : [],
                            appearsOn: [],
                            topTracks: [],
                            similar: [
                              {
                                id: "90000000-0000-4000-8000-000000000010",
                                name: "Perf Similar Artist",
                                score: 1.2,
                                image: null,
                              },
                            ],
                          }
                        : kind === "album" && id
                          ? { id, title: "Perf Metadata Album", releases: [] }
                          : kind === "genre" && id
                            ? { name: id, artists: [] }
                            : pathname === "/v1/shows"
                              ? { shows: [] }
                              : null);
    response.statusCode = body ? 200 : 404;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(body ?? { error: "Not found" }));
  });
  return {
    url: server.url,
    close: server.close,
    take() {
      const taken = calls;
      calls = 0;
      return taken;
    },
  };
}

const perfMixId = "90000000-0000-4000-8000-000000000032";
const perfSong = { creator: "Perf Artist 00001", title: "A new song" };
const FAKE_ANSWERS = new Map<string, unknown>([
  ["/1/user/perf/similar-users", { payload: [{ user_name: "neighbor", similarity: 0.7 }] }],
  ["/1/stats/user/perf/artists", { payload: { artists: [{ artist_name: perfSong.creator }] } }],
  [
    "/1/stats/user/neighbor/recordings",
    {
      payload: { recordings: [{ artist_name: perfSong.creator, track_name: perfSong.title }] },
    },
  ],
  [
    "/1/user/perf/playlists/createdfor",
    {
      playlists: [
        {
          playlist: {
            identifier: "https://listenbrainz.org/playlist/" + perfMixId,
            extension: {
              "https://musicbrainz.org/doc/jspf#playlist": {
                additional_metadata: { algorithm_metadata: { source_patch: "weekly-jams" } },
              },
            },
          },
        },
      ],
    },
  ],
  ["/1/playlist/" + perfMixId, { playlist: { track: [perfSong] } }],
  [
    "/v1/playlists",
    {
      playlists: [
        {
          id: "perf",
          title: "Late Jazz",
          artist: "Perf Artist 00001",
          artists: ["Perf Artist 00001"],
          trackCount: 20,
          handle: "mia_k",
          publishedAt: 1,
        },
      ],
    },
  ],
  ["/v1/profiles/mia_k", { handle: "mia_k", playlists: [] }],
]);

async function fakeExternalApis() {
  const music = await readFile(
    new URL("../download/youtube-music-search.fixtures.json", import.meta.url),
    "utf8",
  );
  const calls = new Map<string, number>();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "www.youtube.com" && url.pathname === "/youtubei/v1/search") {
      calls.set(url.host, (calls.get(url.host) ?? 0) + 1);
      return new Response(music, { headers: { "content-type": "application/json" } });
    }
    if (!url.hostname.endsWith("listenbrainz.org") && url.hostname !== "aurral.org") {
      return realFetch(input, init);
    }
    calls.set(url.host, (calls.get(url.host) ?? 0) + 1);
    const answer = FAKE_ANSWERS.get(url.pathname.replace(/\/$/, ""));
    return Response.json(answer ?? { error: "Not found" }, { status: answer ? 200 : 404 });
  };
  return {
    take() {
      const taken = Object.fromEntries(calls);
      calls.clear();
      return taken;
    },
    restore() {
      globalThis.fetch = realFetch;
    },
  };
}

function takeCalls(metadata: { take(): number }, outside: { take(): Record<string, number> }) {
  const calls: Record<string, number> = {
    ...Object.fromEntries(blockedHosts),
    ...outside.take(),
  };
  blockedHosts.clear();
  const metadataCalls = metadata.take();
  if (metadataCalls) calls.metadata = metadataCalls;
  return calls;
}

export async function startPerfApp({ artists }: { artists: number }) {
  const restoreClock = pinPerfClock();
  const previousPath = process.env.PATH;
  const standins = fileURLToPath(new URL("../../eden/standins/bin", import.meta.url));
  process.env.PATH = `${standins}${delimiter}${previousPath ?? ""}`;
  try {
    const paths = await createIsolatedStateDir("perf");
    applyIsolatedBackendEnv(paths);
    const { db } = await import("../../backend/config/db-sqlite.ts");
    await import("../../backend/services/jobs/queues.ts");
    const { listQueues } = await import("../../backend/services/jobs/queue.ts");
    for (const queue of listQueues()) queue.start = () => Promise.resolve();
    const { dbOps, userOps } = await import("../../backend/db/helpers/index.ts");
    const { hashPassword } = await import("../../backend/services/passwordHash.ts");
    const { createSession } = await import("../../backend/config/session-helpers.ts");
    const { rebuildLibrarySearchIndex } =
      await import("../../backend/services/librarySearchIndex.ts");
    const { rebuildLibraryGenreIndex } =
      await import("../../backend/config/library-genre-index.ts");
    const { rebuildStoredLibraryGenreStats } =
      await import("../../backend/config/library-search-index.ts");

    const seedStarted = performance.now();
    const metadata = await startFakeMetadata();
    const outside = await fakeExternalApis();
    dbOps.updateSettings({
      onboardingComplete: true,
      integrations: {
        general: { authUser: "test", authPassword: "password" },
        metadata: { baseUrl: metadata.url },
      },
      security: { localNetworkBypass: { enabled: false } },
    });
    const user = userOps.createUser(
      "test",
      hashPassword("password"),
      "admin",
      null,
      true,
      false,
      "password",
    );
    if (!user) throw new Error("Couldn't create the perf user");
    const { token } = createSession(user.id);
    const library = seedPerfLibrary(db, { artists, musicRoot: join(paths.baseDir, "music") });
    seedPerfListening(db, user.id, library);
    const neighbor = userOps.createUser("mia", hashPassword("password"));
    if (!neighbor) throw new Error("Couldn't create the perf neighbor");
    seedPerfNeighbor(db, neighbor.id, library);
    rebuildLibrarySearchIndex();
    rebuildLibraryGenreIndex(db);
    rebuildStoredLibraryGenreStats(db);
    const { playlists: playlistTracks, editSongs } = seedPerfPlaylistJobs(db, library);
    const { flowPlaylistConfig } =
      await import("../../backend/services/playlists/flowPlaylistConfig.ts");
    let playlistId = "";
    for (const [index, tracks] of playlistTracks.entries()) {
      for (const { path } of tracks) {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, "perf");
      }
      const playlist = flowPlaylistConfig.createStaticPlaylist({
        name: `Perf Playlist ${index}`,
        ownerUserId: user.id,
        tracks: tracks.map(({ path: _path, ...track }) => track),
      });
      playlistId = `shared:${playlist.id}`;
    }
    const repeatPath = playlistTracks[0]![0]!.path;
    const file = await stat(repeatPath);
    db.prepare(
      "INSERT INTO smart_repeat_plans (path, size, mtime_ms, plan) VALUES (?, ?, ?, ?)",
    ).run(
      repeatPath,
      file.size,
      file.mtimeMs,
      JSON.stringify({ plan: { overlap: 2, jumps: [{ exit: 120, enter: 30, score: 0.9 }] } }),
    );
    for (const { path } of editSongs.flat()) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "perf");
    }
    const editPlaylist = flowPlaylistConfig.createStaticPlaylist({
      name: "Perf Edited Playlist",
      ownerUserId: user.id,
      tracks: [],
    });
    const missingTrackJobId = "perf-missing-track";
    db.prepare(
      `INSERT INTO download_jobs (id, artist_name, track_name, owner_id, owner_type, status, created_at)
        VALUES (?, 'Perf Artist', 'Perf Track 001', 'library', 'library', 'failed', ?)`,
    ).run(missingTrackJobId, Date.UTC(2026, 0, 1));

    const { getLibraryArtworkVersions } = await import("../../backend/services/libraryArtwork.ts");
    const { saveCustomArtworkUpload } =
      await import("../../backend/services/customArtworkService.ts");
    const { warmImageProxy } = await import("../../backend/services/imageProxyService.ts");
    const coverAlbumIds = library.albumIds.slice(0, 100);
    const coverVersions = getLibraryArtworkVersions("album", coverAlbumIds);
    const sampleWebp = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 44, g: 82, b: 130 } },
    })
      .webp({ quality: 80 })
      .toBuffer();
    const albumCoverUrls: string[] = [];
    await Promise.all(
      coverAlbumIds.map(async (id) => {
        const ver = coverVersions.get(String(id));
        if (!ver) return;
        const folder = join(paths.dataDir, "library-artwork", `album-${id}`);
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, `${ver}.webp`), sampleWebp);
        await writeFile(join(folder, `${ver}-w256.webp`), sampleWebp);
        albumCoverUrls.push(`/api/library/albums/${id}/cover?v=${ver}&w=256`);
      }),
    );
    const samplePng = await sharp({
      create: { width: 512, height: 512, channels: 3, background: { r: 160, g: 60, b: 80 } },
    })
      .png()
      .toBuffer();
    const customAlbumId = library.albumIds[Math.floor(library.albumIds.length * 0.75)]!;
    const customArt = await saveCustomArtworkUpload("album", customAlbumId, samplePng, "image/png");
    const customArtworkUrl = `/api/library/artwork/album/${customAlbumId}?v=${customArt.updatedAt}&w=256`;
    const seededFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(samplePng, { headers: { "content-type": "image/png" } });
    const cachedProxy = await warmImageProxy("https://images.example/perf-proxy.png");
    globalThis.fetch = seededFetch;

    db.pragma("wal_checkpoint(TRUNCATE)");
    const seedMs = performance.now() - seedStarted;

    const { app } = await import("../../backend/app.ts");
    const { listen } = await import("../helpers/honoApp.ts");
    const server: Server = await listen(app);
    const baseUrl = `http://127.0.0.1:${listeningAddress(server).port}`;
    const statements = recordStatements(db);
    const context: PerfContext = {
      artistId: Math.floor(artists / 2) + 1,
      albumId: library.albumIds[Math.floor(library.albumIds.length / 2)]!,
      trackId: library.trackRows
        .slice(Math.floor(library.trackRows.length / 2))
        .find((track) => track.path)!.id,
      lastAlbumPage: Math.floor(library.albums / 100),
      playlistId,
      missingTrackJobId,
      editPlaylist: {
        id: `shared:${editPlaylist.id}`,
        songIds: editSongs.map((songs) => songs.map((song) => song.id)),
      },
      albumCoverUrls,
      customArtworkUrl,
      cachedProxyImageUrl: cachedProxy.localUrl,
    };

    async function request(path: string, scenario: Scenario) {
      const url = new URL(path, baseUrl);
      const headers: Record<string, string> = { "accept-encoding": "gzip" };
      if (url.pathname.startsWith("/rest/")) {
        for (const [key, value] of Object.entries(SUBSONIC_AUTH)) url.searchParams.set(key, value);
      } else {
        headers.authorization = `Bearer ${token}`;
      }
      if (scenario.json !== undefined) headers["content-type"] = "application/json";
      const response = await fetch(url, {
        headers,
        method: scenario.method,
        body: JSON.stringify(
          typeof scenario.json === "function" ? scenario.json(context) : scenario.json,
        ),
      });
      if (response.headers.get("content-type")?.startsWith("image/")) {
        const bytes = (await response.arrayBuffer()).byteLength;
        if (!response.ok && response.status !== scenario.expectedStatus) {
          throw new Error(`${path} returned ${response.status}`);
        }
        return bytes;
      }
      const body = await response.text();
      if (
        (!response.ok && response.status !== scenario.expectedStatus) ||
        (url.pathname.startsWith("/rest/") && body.includes('"status":"failed"'))
      ) {
        throw new Error(`${path} returned ${response.status}: ${body.slice(0, 300)}`);
      }
      return Buffer.byteLength(body.replaceAll(paths.baseDir, "/fixture"));
    }

    const insertActiveJob = db.prepare(
      `INSERT INTO download_jobs
        (id, artist_name, track_name, album_name, album_mbid, artist_mbid, track_mbid, request_group_id, owner_id, owner_type, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'library', 'library', ?, ?)`,
    );
    const seedActiveJobs = db.transaction((count: number) => {
      for (let index = 0; index < count; index += 1) {
        const album = Math.floor(index / 10);
        insertActiveJob.run(
          `perf-active-${index}`,
          `Active Artist ${Math.floor(album / 2)}`,
          `Active Song ${index}`,
          `Active Album ${album}`,
          uuid(7, album),
          uuid(8, Math.floor(album / 2)),
          uuid(6, index),
          `perf-group-${album}`,
          index % 50 === 0 ? "downloading" : "pending",
          Date.UTC(2026, 0, 2) + index,
        );
      }
    });

    const seedFinishedUnicodeJobs = db.transaction((count: number) => {
      for (let index = 0; index < count; index += 1) {
        insertActiveJob.run(
          `perf-unicode-done-${index}`,
          `日本のアーティスト ${index % 100}`,
          `東京の歌 ${index}`,
          `東京アルバム ${index % 500}`,
          null,
          null,
          null,
          null,
          "done",
          Date.UTC(2026, 0, 1) + index,
        );
      }
      insertActiveJob.run(
        "perf-unicode-done-active",
        "日本のアーティスト 0",
        "東京の歌 0",
        "東京アルバム 0",
        null,
        null,
        null,
        null,
        "pending",
        Date.UTC(2026, 0, 2),
      );
    });

    const run = async (scenario: Scenario): Promise<ScenarioResult> => {
      if (scenario.activeJobs) seedActiveJobs(scenario.activeJobs);
      if (scenario.finishedUnicodeJobs) seedFinishedUnicodeJobs(scenario.finishedUnicodeJobs);
      if (scenario.listenBrainz)
        db.prepare(
          "INSERT INTO listen_history_sources (user_id, provider, account) VALUES (?, 'listenbrainz', 'perf')",
        ).run(user.id);
      try {
        return await measure(scenario);
      } finally {
        if (scenario.listenBrainz)
          db.prepare(
            "DELETE FROM listen_history_sources WHERE user_id = ? AND provider = 'listenbrainz'",
          ).run(user.id);
        if (scenario.activeJobs)
          db.prepare("DELETE FROM download_jobs WHERE id LIKE 'perf-active-%'").run();
        if (scenario.finishedUnicodeJobs)
          db.prepare("DELETE FROM download_jobs WHERE id LIKE 'perf-unicode-done-%'").run();
      }
    };

    async function measure(scenario: Scenario): Promise<ScenarioResult> {
      statements.take();
      takeCalls(metadata, outside);
      const started = performance.now();
      const sizes = await Promise.all(
        scenario.requests(context).map((path) => request(path, scenario)),
      );
      const ms = performance.now() - started;
      const { count, executed } = statements.take();
      return {
        queries: count,
        bytes: sizes.reduce((total, size) => total + size, 0),
        scans: scannedTables(db, executed),
        calls: takeCalls(metadata, outside),
        ms,
      };
    }

    return {
      seed: { artists, albums: library.albums, tracks: library.tracks, seedMs },
      run,
      async close() {
        try {
          await new Promise<void>((resolve) => server.close(() => resolve()));
          await metadata.close();
          outside.restore();
          await cleanupIsolatedState(paths);
        } finally {
          process.env.PATH = previousPath;
          restoreClock();
        }
      },
    };
  } catch (error) {
    process.env.PATH = previousPath;
    restoreClock();
    throw error;
  }
}
