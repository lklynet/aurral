import "../helpers/unpacedMetadata.ts";
import * as v from "valibot";
import { requireFixture } from "../playlists/fixtures.ts";
import { poolIndex } from "../helpers/playlistPools.ts";
import { listeningAddress } from "../helpers/backendTestHarness.ts";
import assert from "node:assert/strict";
import { test, beforeAll, beforeEach, afterAll, vi } from "vite-plus/test";
import { listen, signedInAs } from "../helpers/honoApp.ts";
import { searchTrackPayload } from "../../frontend/src/pages/searchPageUtils.ts";
import type { TrackSearchResult } from "../../backend/services/unifiedSearchService.ts";
import {
  cleanupIsolatedState,
  createMockHttpServer,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { dbOps, userOps },
  libraryStore,
  provider,
  { api },
  { flowPlaylistConfig },
  { downloadTracker },
  { playlistManager },
  { downloadWorker },
  playlistOperations,
  { playlistOperationQueue },
] = await setupIsolatedBackend(
  "search-routes",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/providers/metadataProvider.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/playlists/playlistManager.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/services/playlists/playlistOperations.ts"),
  () => import("../../backend/services/playlists/playlistOperationQueue.ts"),
);

let app: {
  url: string;
  server: import("node:http").Server<
    typeof import("node:http").IncomingMessage,
    typeof import("node:http").ServerResponse
  >;
};
let user: NonNullable<ReturnType<typeof userOps.createUser>>;
type SearchItem = Record<string, string>;
let metadataServer: { url: string; close: () => Promise<void> };
let metadataRequests: {
  url: string | undefined;
  response: import("node:http").ServerResponse<import("node:http").IncomingMessage> & {
    req: import("node:http").IncomingMessage;
  };
}[] = [];
let metadataHandler: import("node:http").RequestListener | null = null;

beforeAll(async () => {
  resetDatabase(db);
  metadataServer = await createMockHttpServer((request, response) => {
    metadataRequests.push({ url: request.url, response });
    if (metadataHandler) metadataHandler(request, response);
    else response.writeHead(404).end();
  });
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      ...settings.integrations,
      metadata: {
        ...settings.integrations.metadata,
        baseUrl: metadataServer.url,
      },
    },
  });

  user = requireFixture(
    userOps.createUser("search-routes-user", "unused", "user", { accessPlaylists: true }),
  );
  const server = await listen(signedInAs(() => user).route("/api", api));
  app = { url: `http://127.0.0.1:${listeningAddress(server).port}`, server };
});

beforeEach(() => {
  metadataRequests = [];
  metadataHandler = null;
  provider.clearMetadataProviderCaches();
});

afterAll(async () => {
  await new Promise<void>((resolve) => app.server.close(() => resolve()));
  await metadataServer.close();
  await cleanupIsolatedState(isolatedState);
});

function seedLibraryAlbum() {
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "search-routes:artist",
    mbid: "search-routes-artist-mbid",
    name: "Harbor Collective",
  });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: "search-routes:album",
    releaseGroupMbid: "search-routes-release-group",
    artistId: artist.id,
    title: "Quiet Harbor",
  });
  const track = libraryStore.upsertLibraryTrack({
    identityKey: "search-routes:track",
    title: "Lantern Song",
    artistName: artist.name,
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });
  libraryStore.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "lidarr",
    path: "/tmp/search-routes/lantern-song.flac",
  });
  return { artist, album, track };
}

test("library search answers from the local library without calling the metadata server", async () => {
  const { artist, album, track } = seedLibraryAlbum();

  const other = requireFixture(userOps.createUser("other-searcher", "unused", "user"));
  for (const userId of [user.id, other.id]) {
    db.prepare(`INSERT INTO play_events(user_id,track_id,title,artist,album,played_at,source,created_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(
      userId,
      String(track.id),
      track.title,
      artist.name,
      album.title,
      100,
      "aurral",
      100,
    );
  }
  const response = await fetch(`${app.url}/api/search/library?q=harbor&limit=5`);
  assert.equal(response.status, 200);
  const body: Record<"artists" | "albums" | "tracks", SearchItem[]> = await response.json();

  assert.deepEqual(
    body.artists.map((item) => [item.name, item.libraryId]),
    [["Harbor Collective", String(artist.id)]],
  );
  assert.deepEqual(
    body.albums.map((item) => [item.title, item.libraryId, item.id, item.artistName]),
    [["Quiet Harbor", String(album.id), "search-routes-release-group", "Harbor Collective"]],
  );
  assert.deepEqual(
    body.tracks.map((item) => [item.title, item.libraryAlbumId, item.albumMbid]),
    [["Lantern Song", String(album.id), "search-routes-release-group"]],
  );
  assert.deepEqual(
    [body.artists[0]?.recentPlays, body.albums[0]?.recentPlays, body.tracks[0]?.recentPlays],
    [1, 1, 1],
  );
  assert.equal(metadataRequests.length, 0);
});

test(
  "a disconnected unified search cancels metadata requests and does not cache empty results",
  { timeout: 4000 },
  async () => {
    const requestArrived = new Promise<void>((resolve) => {
      metadataHandler = () => {
        if (metadataRequests.length === 1) resolve();
      };
    });
    const client = new AbortController();
    const abandoned = fetch(`${app.url}/api/search/unified?q=lantern`, {
      signal: client.signal,
    }).catch((error) => error);

    await requestArrived;
    const upstreamClosed = Promise.all(
      metadataRequests.map(
        ({ response }) => new Promise<void>((resolve) => response.on("close", resolve)),
      ),
    );
    client.abort();
    assert.equal((await abandoned).name, "AbortError");
    await upstreamClosed;

    metadataHandler = (request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url?.startsWith("/v1/search")) {
        response.end(
          JSON.stringify({
            artists: [{ id: "lantern-artist-mbid", name: "Lantern" }],
            albums: [],
            tracks: [],
          }),
        );
        return;
      }
      response.end(JSON.stringify({}));
    };
    const retry = await fetch(`${app.url}/api/search/unified?q=lantern`);
    assert.equal(retry.status, 200);
    const body: { artists: SearchItem[] } = await retry.json();
    assert.deepEqual(
      body.artists.map((artist) => artist.name),
      ["Lantern"],
    );
  },
);

function seedLibraryArtist(name: string) {
  const artist = libraryStore.upsertLibraryArtist({ identityKey: `search-rank:${name}`, name });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: `search-rank:${name}:album`,
    artistId: artist.id,
    title: `${name} Live`,
  });
  const track = libraryStore.upsertLibraryTrack({
    identityKey: `search-rank:${name}:track`,
    title: "Opener",
    artistName: name,
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });
  libraryStore.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "lidarr",
    path: `/tmp/search-rank/${artist.id}.flac`,
  });
}

test("library search ranks exact names first and matches terms across fields", async () => {
  seedLibraryAlbum();
  for (const name of [
    "ACDC Tribute Band",
    "The ACDC Experience",
    "AC/DC",
    "Sigur Rós",
    "U2",
    "Cure Tribute",
    "The Cure",
  ]) {
    seedLibraryArtist(name);
  }
  const search = async (q: string, limit = 1) => {
    const response = await fetch(
      `${app.url}/api/search/library?${new URLSearchParams({ q, limit: String(limit) })}`,
    );
    assert.equal(response.status, 200);
    const body: Record<"artists" | "albums" | "tracks", SearchItem[]> = await response.json();
    return body;
  };

  assert.deepEqual(
    (await search("ac dc")).artists.map((item) => item.name),
    ["AC/DC"],
  );
  assert.deepEqual(
    (await search("sigur ros")).artists.map((item) => item.name),
    ["Sigur Rós"],
  );
  assert.deepEqual(
    (await search("cure")).artists.map((item) => item.name),
    ["The Cure"],
  );
  assert.deepEqual((await search("ac", 5)).artists.map((item) => item.name).slice(0, 1), ["AC/DC"]);
  assert.deepEqual(
    (await search("lantern harbor")).tracks.map((item) => item.title),
    ["Lantern Song"],
  );
  for (const q of ["u2 opener", "u2"]) {
    assert.deepEqual(
      (await search(q, 5)).tracks.map((item) => item.artistName),
      ["U2"],
      q,
    );
  }
});

test("library search finds the user's playlists by name, then by tracklist", async () => {
  const other = requireFixture(userOps.createUser("search-routes-other", "unused", "user"));
  const track = (artistName: string, trackName: string) => ({ artistName, trackName });
  flowPlaylistConfig.createStaticPlaylist({
    name: "Saturday cleaning",
    ownerUserId: user.id,
    tracks: [
      track("Daft Punk", "One More Time"),
      track("Michael Jackson", "Billie Jean"),
      track("Michael Jackson", "Beat It"),
    ],
  });
  flowPlaylistConfig.createStaticPlaylist({
    name: "Michael Jackson essentials",
    ownerUserId: user.id,
    tracks: [track("Michael Jackson", "Thriller")],
  });
  flowPlaylistConfig.createStaticPlaylist({
    name: "Road trip",
    ownerUserId: user.id,
    tracks: [track("Daft Punk", "Digital Love")],
  });
  flowPlaylistConfig.createStaticPlaylist({
    name: "Michael Jackson deep cuts",
    ownerUserId: other.id,
    tracks: [track("Michael Jackson", "Speechless")],
  });

  const response = await fetch(`${app.url}/api/search/library?q=michael+jackson&limit=5`);
  const body: {
    playlists: { name: string; trackMatch: { title: string; count: number } | null }[];
  } = await response.json();

  assert.deepEqual(
    body.playlists.map((playlist) => [playlist.name, playlist.trackMatch]),
    [
      ["Michael Jackson essentials", null],
      ["Saturday cleaning", { title: "Billie Jean", count: 2 }],
    ],
  );
});

test("an admin's library search leaves out playlists nobody shared with them", async () => {
  const other = requireFixture(userOps.createUser("playlist-owner", "unused", "user"));
  const listener = user;
  user = requireFixture(userOps.createUser("playlist-admin", "unused", "admin"));
  try {
    const owned = { tracks: [], ownerUserId: other.id };
    const shared = flowPlaylistConfig.createStaticPlaylist({ ...owned, name: "Zydeco shared" });
    flowPlaylistConfig.updateStaticPlaylist(shared.id, { memberUserIds: [user.id] });
    const hidden = flowPlaylistConfig.createStaticPlaylist({ ...owned, name: "Zydeco private" });
    flowPlaylistConfig.createStaticPlaylist({
      name: "Zydeco mine",
      tracks: [],
      ownerUserId: user.id,
    });

    const response = await fetch(`${app.url}/api/search/library?q=zydeco&limit=5`);
    const body: { playlists: { name: string }[] } = await response.json();

    assert.deepEqual(body.playlists.map(({ name }) => name).sort(), [
      "Zydeco mine",
      "Zydeco shared",
    ]);
    const status = await fetch(`${app.url}/api/playlists/status`);
    const { staticPlaylists }: { staticPlaylists: { id: string }[] } = await status.json();
    assert.ok(staticPlaylists.some(({ id }) => id === hidden.id));
  } finally {
    user = listener;
  }
});

test("native playlist search ranks editions with public matches without opening either source", async () => {
  const realFetch = globalThis.fetch;
  const sources: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(String(input));
    if (url.origin === app.url || url.origin === metadataServer.url) return realFetch(input, init);
    sources.push(url.pathname);
    return Promise.resolve(
      Response.json({
        playlists: [
          {
            id: "blue",
            title: "Jazz before sunrise",
            handle: "mia",
            trackCount: 16,
            publishedAt: 1,
          },
        ],
      }),
    );
  });
  metadataHandler = (request, response) => {
    if (request.url === "/v1/editorial") {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "Not found" }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(poolIndex));
  };
  const response = await fetch(`${app.url}/api/search/playlists?catalog=aurral&q=jazz`);
  assert.equal(response.status, 200);
  const { playlists }: { playlists: SearchItem[] } = await response.json();
  assert.ok(playlists.some(({ source, id }) => source === "discovery" && id === "1960s-jazz"));
  assert.ok(
    playlists.some(
      ({ source, id, curator }) => source === "community" && id === "blue" && curator === "@mia",
    ),
  );
  assert.deepEqual(
    metadataRequests.map(({ url }) => url),
    ["/v1/editorial", "/v1/playlists"],
  );
  assert.deepEqual(sources, ["/v1/playlists"]);
  const era = await fetch(`${app.url}/api/search/playlists?catalog=aurral&q=1960s+jazz`);
  const results: { playlists: SearchItem[] } = await era.json();
  assert.equal(results.playlists[0]?.id, "1960s-jazz");
});

test("playlist search lists matching editor playlists before full user playlists", async () => {
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    if (!String(input).startsWith("https://api.deezer.com/search/playlist")) {
      return realFetch(input, init);
    }
    const playlist = (id: number, title: string, curator: string, tracks = 50) => ({
      id,
      title,
      nb_tracks: tracks,
      picture_xl: `https://cdn.test/${id}.jpg`,
      user: { name: curator },
    });
    return Promise.resolve(
      Response.json({
        data: [
          playlist(1, "Michael (Movie Soundtrack)", "Deezer Soundtracks Editor"),
          playlist(2, "100% Michael Jackson", "Deezer Artist Editor"),
          playlist(3, "michael jackson mix", "someone"),
          playlist(4, "mj", "someone", 5),
        ],
      }),
    );
  });

  const response = await fetch(`${app.url}/api/search/playlists?q=michael+jackson`);
  assert.equal(response.status, 200);
  const body: { playlists: SearchItem[] } = await response.json();
  assert.deepEqual(
    body.playlists.map((playlist) => [playlist.source, playlist.id, playlist.name]),
    [
      ["deezer", "2", "100% Michael Jackson"],
      ["deezer", "3", "michael jackson mix"],
    ],
  );
});

type CatalogSearchPayload = {
  artists?: { id: string; name: string; listeners?: number }[];
  albums?: { id: string; title: string; type: string; artistName: string; listeners?: number }[];
  tracks?: {
    recordingId: string;
    title: string;
    artistId?: string;
    artistName: string;
    albumId?: string;
    albumTitle?: string;
    cover?: string;
    listeners?: number;
  }[];
};

function serveCatalogSearch(payload: CatalogSearchPayload) {
  metadataHandler = (request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url?.startsWith("/v1/search")) {
      response.end(
        JSON.stringify({
          artists: payload.artists ?? [],
          albums: payload.albums ?? [],
          tracks: payload.tracks ?? [],
        }),
      );
      return;
    }
    response.writeHead(404).end();
  };
}

const unifiedSearch = async (q: string) => {
  const response = await fetch(`${app.url}/api/search/unified?${new URLSearchParams({ q })}`);
  assert.equal(response.status, 200);
  const body: { status: string; top: SearchItem; artists: SearchItem[]; tracks: SearchItem[] } =
    await response.json();
  return body;
};

test("unified search returns metadata songs with their album MBID and ranks the top song by listeners", async () => {
  serveCatalogSearch({
    albums: [
      {
        id: "bsb-single",
        title: "As Long as You Love Me",
        type: "Single",
        artistName: "Backstreet Boys",
        listeners: 5000,
      },
      {
        id: "bsb-album",
        title: "Backstreet's Back",
        type: "Album",
        artistName: "Backstreet Boys",
        listeners: 20000,
      },
    ],
    tracks: [
      {
        recordingId: "rec-jb",
        title: "As Long As You Love Me",
        artistName: "Justin Bieber",
        albumId: "jb-album",
        albumTitle: "Believe",
        cover: "https://cdn.test/1.jpg",
        listeners: 41000,
      },
      {
        recordingId: "rec-bsb",
        title: "As Long As You Love Me",
        artistName: "Backstreet Boys",
        albumId: "bsb-album",
        albumTitle: "Backstreet's Back",
        cover: "https://cdn.test/2.jpg",
        listeners: 71000,
      },
    ],
  });

  const body = await unifiedSearch("as long as you love me");
  assert.equal(body.status, "ok");
  assert.deepEqual(
    [body.top.type, body.top.artistName, body.top.albumMbid, body.top.trackMbid],
    ["track", "Backstreet Boys", "bsb-album", "rec-bsb"],
  );
  assert.deepEqual(
    body.tracks.map((track) => [track.artistName, track.coverUrl]),
    [
      ["Justin Bieber", "https://cdn.test/1.jpg"],
      ["Backstreet Boys", "https://cdn.test/2.jpg"],
    ],
  );
});

test("unified search marks catalog songs the Library already has", async () => {
  seedLibraryAlbum();
  serveCatalogSearch({
    tracks: [
      {
        recordingId: "rec-harbor",
        title: "Lantern Song",
        artistName: "Harbor Collective",
        albumId: "search-routes-release-group",
        albumTitle: "Quiet Harbor",
        listeners: 2000,
      },
      {
        recordingId: "rec-other",
        title: "Lantern Song",
        artistName: "Another Harbor",
        albumId: "other-rg",
        albumTitle: "Elsewhere",
        listeners: 1000,
      },
    ],
  });

  const body = await unifiedSearch("lantern song");
  assert.deepEqual(
    body.tracks.map((track) => [track.artistName, track.inLibrary, Boolean(track.streamPath)]),
    [
      ["Harbor Collective", true, true],
      ["Another Harbor", false, false],
    ],
  );
});

test("unified search tops an exact album by a famous artist over an obscure exact song", async () => {
  serveCatalogSearch({
    albums: [
      {
        id: "ok-computer",
        title: "OK Computer",
        type: "Album",
        artistName: "Radiohead",
        listeners: 250000,
      },
    ],
    tracks: [
      {
        recordingId: "rec-lemaitre",
        title: "Ok Computer",
        artistName: "Lemaitre",
        albumTitle: "Ok Computer",
        listeners: 7300,
      },
    ],
  });

  const body = await unifiedSearch("ok computer");
  assert.deepEqual([body.top.type, body.top.id], ["album", "ok-computer"]);
});

test("unified search drops near-miss artists once a famous artist is the clear match", async () => {
  serveCatalogSearch({
    artists: [
      { id: "mj", name: "Michael Jackson", listeners: 920000 },
      { id: "mj-doctor", name: "Michael Jackson's Doctor", listeners: 0 },
    ],
  });

  const body = await unifiedSearch("michael jackson");
  assert.equal(body.top.id, "mj");
  assert.deepEqual(
    body.artists.map((artist) => artist.id),
    ["mj"],
  );
});

test("unified search reports an unreachable catalog, does not cache it, and lists one artist per name", async () => {
  metadataHandler = (_request, response) => {
    response.writeHead(400);
    response.end();
  };
  const failed = await fetch(`${app.url}/api/search/unified?q=harbor+lights`);
  assert.equal(failed.status, 200);
  assert.equal((await failed.json()).status, "unavailable");

  serveCatalogSearch({
    artists: [
      { id: "harbor-lights-mbid", name: "Harbor Lights", listeners: 500 },
      { id: "harbor-lights-other-mbid", name: "Harbor Lights", listeners: 10 },
    ],
  });
  const recovered = await fetch(`${app.url}/api/search/unified?q=harbor+lights`);
  const body: { status: string; artists: SearchItem[] } = await recovered.json();
  assert.equal(body.status, "ok");
  assert.deepEqual(
    body.artists.map((artist) => artist.id),
    ["harbor-lights-mbid"],
  );
});

test("adding library search results to a new static playlist keeps their MusicBrainz identity", async () => {
  vi.spyOn(playlistManager, "requestPlaylistSync").mockImplementation(() => null);
  vi.spyOn(playlistManager, "scheduleScanLibrary").mockImplementation(() => 0);
  vi.spyOn(downloadWorker, "start").mockImplementation(async () => {});
  const queuedOperations: { kind: string }[] = [];
  vi.spyOn(playlistOperationQueue, "enqueuePayload").mockImplementation(async (payload) => {
    queuedOperations.push(payload);
    return { queued: true, operationId: queuedOperations.length };
  });
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "search-routes:beacon-artist",
    mbid: "5b11f4ce-a62d-471e-81fc-a69a8278c7da",
    name: "Beacon Choir",
  });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: "search-routes:beacon-album",
    releaseGroupMbid: "1b022e01-4da6-387b-8658-8678046e4cef",
    artistId: artist.id,
    title: "Beacon Nights",
    releaseDate: "2019-04-12",
  });
  const tagged = libraryStore.upsertLibraryTrack({
    identityKey: "search-routes:beacon-tagged",
    mbid: "8f3471b5-7e6a-48da-86a9-c1c07a0f47ae",
    title: "Beacon Light",
    artistName: artist.name,
  });
  const untagged = libraryStore.upsertLibraryTrack({
    identityKey: "search-routes:beacon-untagged",
    title: "Beacon Reprise",
    artistName: artist.name,
  });
  for (const { track, durationMs } of [
    { track: tagged, durationMs: 214000 },
    { track: untagged, durationMs: null },
  ]) {
    libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });
    libraryStore.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "lidarr",
      path: `/tmp/search-routes/${track.title}.flac`,
      durationMs,
    });
  }

  const search = await fetch(`${app.url}/api/search/library?q=beacon&limit=5`);
  assert.equal(search.status, 200);
  const { tracks: results }: { tracks: TrackSearchResult[] } = await search.json();
  const payloads = ["Beacon Light", "Beacon Reprise"].map((title) =>
    searchTrackPayload(requireFixture(results.find((result) => result.title === title))),
  );
  const created = await fetch(`${app.url}/api/playlists/static-playlists`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Beacon Picks", tracks: payloads }),
  });
  assert.equal(created.status, 200);
  assert.equal(queuedOperations.length, 1);
  await playlistOperations.processPlaylistOperation(
    v.parse(playlistOperations.playlistOperationSchema, queuedOperations[0]),
  );

  const playlist = flowPlaylistConfig
    .getStaticPlaylistsForUser(user)
    .find((entry) => entry.name === "Beacon Picks");
  assert.ok(playlist != null);
  const jobs = playlist.tracks.map((track) =>
    requireFixture(downloadTracker.getJob(track.canonicalJobId)),
  );
  const identity = (track: {
    trackName: string | null;
    trackMbid?: string | null;
    artistMbid?: string | null;
    albumMbid?: string | null;
    releaseYear?: string | null;
    durationMs?: number | null;
  }) =>
    [
      track.trackName,
      track.trackMbid,
      track.artistMbid,
      track.albumMbid,
      track.releaseYear,
      track.durationMs,
    ] as const;
  const expected = [
    [
      "Beacon Light",
      "8f3471b5-7e6a-48da-86a9-c1c07a0f47ae",
      "5b11f4ce-a62d-471e-81fc-a69a8278c7da",
      "1b022e01-4da6-387b-8658-8678046e4cef",
      "2019",
      214000,
    ],
    [
      "Beacon Reprise",
      null,
      "5b11f4ce-a62d-471e-81fc-a69a8278c7da",
      "1b022e01-4da6-387b-8658-8678046e4cef",
      "2019",
      null,
    ],
  ];
  const byName = (a: ReturnType<typeof identity>, b: ReturnType<typeof identity>) =>
    String(a[0]).localeCompare(String(b[0]));
  assert.deepEqual(playlist.tracks.map(identity).sort(byName), expected);
  assert.deepEqual(jobs.map(identity).sort(byName), expected);
});

test("library search and track pages return a compilation track's own artist, MBID, and library artist ID", async () => {
  const vaMbid = "89ad4ac3-39f7-470e-963a-56509c546377";
  const cartiMbid = "2baf3276-ed6a-4349-8d2e-f4601e7b2167";
  const va = libraryStore.upsertLibraryArtist({
    identityKey: `mbid:${vaMbid}`,
    mbid: vaMbid,
    name: "Various Artists",
  });
  const carti = libraryStore.upsertLibraryArtist({
    identityKey: `mbid:${cartiMbid}`,
    mbid: cartiMbid,
    name: "Playboi Carti",
  });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: "release-group:33333333-3333-4333-8333-333333333333",
    releaseGroupMbid: "33333333-3333-4333-8333-333333333333",
    artistId: va.id,
    title: "Soundtrack Compilation",
    albumArtist: "Various Artists",
  });
  const track = libraryStore.upsertLibraryTrack({
    identityKey: "recording:44444444-4444-4444-8444-444444444444",
    mbid: "44444444-4444-4444-8444-444444444444",
    title: "AHH YEA",
    artistName: "Playboi Carti",
    artistMbids: [cartiMbid],
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  libraryStore.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "aurral",
    path: "/library/Various Artists/Soundtrack Compilation/01 - AHH YEA.flac",
    format: "flac",
    available: true,
  });

  const searchRes = await fetch(`${app.url}/api/search/library?q=Playboi+Carti`);
  assert.equal(searchRes.status, 200);
  const searchBody = (await searchRes.json()) as {
    tracks: {
      title: string;
      artistName: string;
      artistMbid: string | null;
      artistMbids?: string[];
      libraryArtistId?: string | null;
    }[];
  };
  const foundTrack = searchBody.tracks.find((entry) => entry.title === "AHH YEA");
  assert.ok(foundTrack != null);
  assert.equal(foundTrack.artistName, "Playboi Carti");
  assert.equal(foundTrack.artistMbid, cartiMbid);
  assert.deepEqual(foundTrack.artistMbids, [cartiMbid]);
  assert.equal(foundTrack.libraryArtistId, String(carti.id));

  const pageRes = await fetch(`${app.url}/api/library?kind=tracks&pageSize=20&query=AHH+YEA`);
  assert.equal(pageRes.status, 200);
  const pageBody = (await pageRes.json()) as {
    tracks: {
      title: string;
      artistName: string | null;
      artistMbid?: string | null;
      artistMbids?: string[];
      libraryArtistId?: number | null;
    }[];
  };
  const pageTrack = pageBody.tracks.find((entry) => entry.title === "AHH YEA");
  assert.ok(pageTrack != null);
  assert.equal(pageTrack.artistName, "Playboi Carti");
  assert.equal(pageTrack.artistMbid, cartiMbid);
  assert.deepEqual(pageTrack.artistMbids, [cartiMbid]);
  assert.equal(pageTrack.libraryArtistId, carti.id);
});

test("unified and scoped search report inLibrary and album status from the Library (#2467)", async () => {
  const artistMbid = "8f6bd1e4-fbe1-4f50-aa9b-94c450ec0f11";
  const ownedAlbumMbid = "48140466-cff6-3222-bd55-63c27e43190d";
  const partialAlbumMbid = "9a222222-2222-4222-8222-222222222222";
  const missingAlbumMbid = "9a333333-3333-4333-8333-333333333333";

  const artist = libraryStore.upsertLibraryArtist({
    identityKey: `mbid:${artistMbid}`,
    mbid: artistMbid,
    name: "Portishead",
  });
  const ownedAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: `rg:${ownedAlbumMbid}`,
    artistId: artist.id,
    releaseGroupMbid: ownedAlbumMbid,
    title: "Dummy",
  });
  const ownedTrack = libraryStore.upsertLibraryTrack({
    identityKey: "portishead:mysterons",
    artistName: "Portishead",
    title: "Mysterons",
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: ownedAlbum.id, trackId: ownedTrack.id });
  libraryStore.upsertLibraryMediaFile({
    trackId: ownedTrack.id,
    albumId: ownedAlbum.id,
    source: "aurral",
    path: "/library/Portishead/Dummy/01 - Mysterons.flac",
    format: "flac",
    available: true,
  });

  const partialAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: `rg:${partialAlbumMbid}`,
    artistId: artist.id,
    releaseGroupMbid: partialAlbumMbid,
    title: "Third",
  });
  const presentTrack = libraryStore.upsertLibraryTrack({
    identityKey: "portishead:silence",
    artistName: "Portishead",
    title: "Silence",
  });
  const missingTrack = libraryStore.upsertLibraryTrack({
    identityKey: "portishead:hunter",
    artistName: "Portishead",
    title: "Hunter",
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: partialAlbum.id, trackId: presentTrack.id });
  libraryStore.linkLibraryAlbumTrack({ albumId: partialAlbum.id, trackId: missingTrack.id });
  libraryStore.upsertLibraryMediaFile({
    trackId: presentTrack.id,
    albumId: partialAlbum.id,
    source: "aurral",
    path: "/library/Portishead/Third/01 - Silence.flac",
    format: "flac",
    available: true,
  });

  serveCatalogSearch({
    artists: [{ id: artistMbid, name: "Portishead", listeners: 50000 }],
    albums: [
      {
        id: ownedAlbumMbid,
        title: "Dummy",
        type: "Album",
        artistName: "Portishead",
        listeners: 40000,
      },
      {
        id: partialAlbumMbid,
        title: "Third",
        type: "Album",
        artistName: "Portishead",
        listeners: 30000,
      },
      {
        id: missingAlbumMbid,
        title: "Roseland",
        type: "Album",
        artistName: "Portishead",
        listeners: 20000,
      },
    ],
  });

  const unifiedRes = await fetch(`${app.url}/api/search/unified?q=Portishead+Dummy`);
  assert.equal(unifiedRes.status, 200);
  const unifiedBody = (await unifiedRes.json()) as {
    albums: { id: string; inLibrary: boolean }[];
  };
  assert.deepEqual(
    unifiedBody.albums.map((album) => [album.id, album.inLibrary]),
    [
      [ownedAlbumMbid, true],
      [partialAlbumMbid, true],
      [missingAlbumMbid, false],
    ],
  );

  const albumRes = await fetch(`${app.url}/api/search?q=Portishead&scope=album`);
  assert.equal(albumRes.status, 200);
  const albumBody = (await albumRes.json()) as {
    items: { id: string; inLibrary: boolean; status: string }[];
  };
  assert.deepEqual(
    albumBody.items.map((album) => [album.id, album.inLibrary, album.status]),
    [
      [ownedAlbumMbid, true, "available"],
      [partialAlbumMbid, true, "partial"],
      [missingAlbumMbid, false, "missing"],
    ],
  );

  const artistRes = await fetch(`${app.url}/api/search?q=Portishead&scope=artist`);
  assert.equal(artistRes.status, 200);
  const artistBody = (await artistRes.json()) as {
    items: { id: string; inLibrary: boolean }[];
  };
  assert.deepEqual(
    artistBody.items.map((entry) => [entry.id, entry.inLibrary]),
    [[artistMbid, true]],
  );
});

test("unified search merges MusicBrainz recordings and release groups without duplicating AurralBrainz hits (#2580)", async () => {
  const mainRec = "384b0bb5-0487-4f42-8f7a-111111111111";
  const remixRec = "a2860000-0000-4000-8000-222222222222";
  const editRec = "e1430000-0000-4000-8000-333333333333";
  const scoreAlbum = "11111111-1111-4111-8111-111111111111";
  const soundtrackAlbum = "581b136d-5e67-3113-9643-7ead267a9ad6";
  const mbCalls: string[] = [];

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const rawUrl = input instanceof Request ? input.url : String(input);
    const parsed = new URL(rawUrl);
    if (parsed.hostname === "musicbrainz.org") {
      mbCalls.push(`${parsed.pathname}?${parsed.searchParams.get("query") ?? ""}`);
      if (parsed.pathname === "/ws/2/recording") {
        const q = (parsed.searchParams.get("query") ?? "").toLowerCase();
        if (q.includes("sinden")) {
          return Response.json({
            recordings: [
              {
                id: remixRec,
                score: 100,
                title: "More Is Enough (Sinden remix)",
                length: 220_000,
                "artist-credit": [
                  {
                    name: "Plan B",
                    joinphrase: " feat. ",
                    artist: { id: "plan-b", name: "Plan B" },
                  },
                  {
                    name: "Epic Man",
                    joinphrase: "",
                    artist: { id: "epic-man", name: "Epic Man" },
                  },
                ],
                releases: [
                  {
                    id: "rel-ep",
                    title: "Epic Man Remixes",
                    status: "Official",
                    date: "2006-05-01",
                    "release-group": {
                      id: "rg-epic-man",
                      title: "Epic Man Remixes",
                      "primary-type": "EP",
                      "secondary-types": ["Remix"],
                    },
                  },
                ],
              },
            ],
          });
        }
        return Response.json({
          recordings: [
            {
              id: mainRec,
              score: 100,
              title: "More Is Enough",
              length: 242_000,
              "artist-credit": [{ name: "Plan B", artist: { id: "plan-b", name: "Plan B" } }],
              releases: [
                {
                  id: "rel-main",
                  title: "Who Needs Actions When You Got Words",
                  status: "Official",
                  date: "2006-06-26",
                  "release-group": {
                    id: "rg-main",
                    title: "Who Needs Actions When You Got Words",
                    "primary-type": "Album",
                    "secondary-types": [],
                  },
                },
              ],
            },
            {
              id: remixRec,
              score: 100,
              title: "More Is Enough (Sinden remix)",
              length: 220_000,
              "artist-credit": [
                { name: "Plan B", joinphrase: " feat. ", artist: { id: "plan-b", name: "Plan B" } },
                { name: "Epic Man", joinphrase: "", artist: { id: "epic-man", name: "Epic Man" } },
              ],
              releases: [
                {
                  id: "rel-bootleg",
                  title: "Bootleg Mix",
                  status: "Bootleg",
                  date: "2006-01-01",
                  "release-group": {
                    id: "rg-bootleg",
                    title: "Bootleg Mix",
                    "primary-type": "Album",
                    "secondary-types": ["Compilation"],
                  },
                },
                {
                  id: "rel-ep",
                  title: "Epic Man Remixes",
                  status: "Official",
                  date: "2006-05-01",
                  "release-group": {
                    id: "rg-epic-man",
                    title: "Epic Man Remixes",
                    "primary-type": "EP",
                    "secondary-types": ["Remix"],
                  },
                },
              ],
            },
            {
              id: editRec,
              score: 80,
              title: "More Is Enough",
              length: 103_000,
              "artist-credit": [{ name: "Plan B", artist: { id: "plan-b", name: "Plan B" } }],
              releases: [
                {
                  id: "rel-main",
                  title: "Who Needs Actions When You Got Words",
                  status: "Official",
                  date: "2006-06-26",
                  "release-group": {
                    id: "rg-main",
                    title: "Who Needs Actions When You Got Words",
                    "primary-type": "Album",
                    "secondary-types": [],
                  },
                },
              ],
            },
          ],
        });
      }
      if (parsed.pathname === "/ws/2/release-group") {
        return Response.json({
          "release-groups": [
            {
              id: scoreAlbum,
              score: 100,
              title: "Need for Speed: ProStreet (Original Video Game Score)",
              "primary-type": "Album",
              "secondary-types": ["Soundtrack"],
              "first-release-date": "2007-11-13",
              "artist-credit": [{ name: "Junkie XL", artist: { id: "jxl", name: "Junkie XL" } }],
            },
            {
              id: soundtrackAlbum,
              score: 100,
              title: "Need for Speed: ProStreet",
              "primary-type": "Album",
              "secondary-types": ["Soundtrack", "Compilation"],
              "first-release-date": "2007-11-13",
              "artist-credit": [
                { name: "Various Artists", artist: { id: "va-mbid", name: "Various Artists" } },
              ],
            },
          ],
        });
      }
    }
    return originalFetch(input, init);
  };

  try {
    serveCatalogSearch({
      tracks: [
        {
          recordingId: mainRec,
          title: "More Is Enough",
          artistId: "plan-b",
          artistName: "Plan B",
          albumId: "rg-main",
          albumTitle: "Who Needs Actions When You Got Words",
          cover: "https://cdn.test/plan-b.jpg",
          listeners: 4500,
        },
      ],
    });

    const fastRes = await originalFetch(`${app.url}/api/search/unified?q=More+Is+Enough&limit=20`);
    assert.equal(fastRes.status, 200);
    assert.equal(mbCalls.length, 0);

    const expandedRes = await originalFetch(
      `${app.url}/api/search/unified?q=More+Is+Enough&limit=20&musicbrainz=tracks`,
    );
    assert.equal(expandedRes.status, 200);
    const expanded = (await expandedRes.json()) as {
      top: { trackMbid: string };
      tracks: {
        trackMbid: string;
        title: string;
        artistName: string;
        albumMbid: string | null;
        coverUrl: string | null;
      }[];
    };
    assert.equal(expanded.top.trackMbid, mainRec);
    assert.deepEqual(
      expanded.tracks.map((track) => track.trackMbid),
      [mainRec, editRec, remixRec],
    );
    assert.equal(expanded.tracks[0]?.coverUrl, "https://cdn.test/plan-b.jpg");
    assert.equal(expanded.tracks[2]?.artistName, "Plan B feat. Epic Man");
    assert.equal(expanded.tracks[2]?.albumMbid, "rg-epic-man");

    const callsAfterCold = mbCalls.length;
    const warmRes = await originalFetch(
      `${app.url}/api/search/unified?q=More+Is+Enough&limit=20&musicbrainz=tracks`,
    );
    assert.equal(warmRes.status, 200);
    assert.equal(mbCalls.length, callsAfterCold);

    serveCatalogSearch({ tracks: [] });
    const sindenRes = await originalFetch(
      `${app.url}/api/search/unified?q=More+Is+Enough+Sinden&limit=20&musicbrainz=all`,
    );
    assert.equal(sindenRes.status, 200);
    const sinden = (await sindenRes.json()) as {
      tracks: { trackMbid: string; title: string }[];
    };
    assert.deepEqual(
      sinden.tracks.map((track) => track.trackMbid),
      [remixRec],
    );

    serveCatalogSearch({
      albums: [
        {
          id: scoreAlbum,
          title: "Need for Speed: ProStreet (Original Video Game Score)",
          type: "Album",
          artistName: "Junkie XL",
          listeners: 500,
        },
      ],
    });
    const nfsRes = await originalFetch(
      `${app.url}/api/search/unified?q=Need+for+Speed+ProStreet&limit=20&musicbrainz=albums`,
    );
    assert.equal(nfsRes.status, 200);
    const nfs = (await nfsRes.json()) as {
      albums: { id: string; title: string; artistName: string }[];
    };
    assert.deepEqual(
      nfs.albums.map((album) => album.id),
      [soundtrackAlbum, scoreAlbum],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("unified search keeps AurralBrainz results when MusicBrainz returns 503 (#2580)", async () => {
  const mainRec = "384b0bb5-0487-4f42-8f7a-999999999999";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const rawUrl = input instanceof Request ? input.url : String(input);
    if (new URL(rawUrl).hostname === "musicbrainz.org") {
      return new Response("busy", { status: 503 });
    }
    return originalFetch(input, init);
  };
  try {
    serveCatalogSearch({
      tracks: [
        {
          recordingId: mainRec,
          title: "Fallback Resilient Song",
          artistName: "Plan B",
          listeners: 1000,
        },
      ],
    });
    const res = await originalFetch(
      `${app.url}/api/search/unified?q=Fallback+Resilient+Song&limit=20&musicbrainz=all`,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as { status: string; tracks: { trackMbid: string }[] };
    assert.equal(body.status, "ok");
    assert.deepEqual(
      body.tracks.map((track) => track.trackMbid),
      [mainRec],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
