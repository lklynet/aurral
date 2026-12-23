import { requireFixture } from "../playlists/fixtures.ts";
import { listeningAddress } from "../helpers/backendTestHarness.ts";
import assert from "node:assert/strict";
import * as v from "valibot";
import { test, beforeAll, afterAll } from "vite-plus/test";
import { mkdir, writeFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  cleanupIsolatedState,
  createMockHttpServer,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { listen } from "../helpers/honoApp.ts";
import { isRecord } from "../../lib/isRecord.ts";

const [
  state,
  { db },
  { dbOps, userOps },
  { hashPassword },
  { app },
  libraryStore,
  { setLibraryManagement },
  { reloadDiscoveryPersistedCache },
  { getUserDiscoveryNamespace },
  { downloadTracker },
  { downloadWorker },
] = await setupIsolatedBackend(
  "json-contract",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/passwordHash.ts"),
  () => import("../../backend/app.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/libraryManagementStore.ts"),
  () => import("../../backend/services/discovery/persistence.ts"),
  () => import("../../backend/services/discovery/userRefreshRequests.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
);

const artistMbid = "b471a869-025e-4e54-8429-566704380e36";
const albumMbid = "935aa404-893a-4ce5-9494-24c0058977e3";
const trackMbid = "df59c0af-9fd7-46b9-ae81-6db6bffce095";
const artistData = {
  id: artistMbid,
  name: "Contract Artist",
  genres: [],
  images: [],
  albums: [
    { id: albumMbid, title: "Contract Album", type: "Album", firstReleaseDate: "2026-01-01" },
  ],
};
const albumData = {
  id: albumMbid,
  title: "Contract Album",
  type: "Album",
  releaseDate: "2026-01-01",
  artists: [artistData],
  genres: [],
  images: [],
  releases: [],
};
let metadataServer: { url: string; close: () => Promise<void> };
let server: import("node:http").Server;
let baseUrl: string;
let token: string;
let user;
let artist: import("../../backend/db/rows.ts").LibraryArtistsRow;
let album: import("../../backend/db/rows.ts").LibraryAlbumsRow;

type FieldTypes = {
  string: string;
  number: number;
  boolean: boolean;
  null: null;
  array: unknown[];
  object: Record<string, unknown>;
};
type FieldSpec = keyof FieldTypes | `${keyof FieldTypes}|${string}`;
type Field<Spec extends string> = Spec extends `${infer Head}|${infer Rest}`
  ? Field<Head> | Field<Rest>
  : Spec extends keyof FieldTypes
    ? FieldTypes[Spec]
    : never;

function fields<const Contract extends Record<string, FieldSpec>>(
  value: unknown,
  contract: Contract,
): asserts value is { [Name in keyof Contract]: Field<Contract[Name]> } {
  assert.ok(isRecord(value));
  for (const [name, type] of Object.entries(contract)) {
    assert.ok(Object.hasOwn(value, name), `missing ${name}`);
    const field = value[name];
    const actual: string = Array.isArray(field) ? "array" : field === null ? "null" : typeof field;
    assert.ok(type.split("|").includes(actual), `${name}: expected ${type}, got ${actual}`);
  }
}

const albumIds = v.object({
  mbid: v.nullable(v.string()),
  releaseGroupMbid: v.nullable(v.string()),
});

async function call(
  route: string,
  {
    method = "GET",
    body,
    authenticated = true,
    status = 200,
  }: {
    method?: string;
    body?: Record<string, unknown>;
    authenticated?: boolean;
    status?: number;
  } = {},
) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      ...(authenticated && token && { Authorization: `Bearer ${token}` }),
      ...(body && { "Content-Type": "application/json" }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
  const payload: unknown = await response.json();
  assert.equal(response.status, status, `${method} ${route}`);
  return payload;
}

async function hold(trackName: string) {
  const stagingPath = path.join(state.baseDir, `${trackName}.flac`);
  await writeFile(stagingPath, "local review audio");
  const jobId = downloadTracker.addJob(
    { artistName: "Review Artist", trackName, albumName: "Review Album" },
    "library",
  );
  assert.ok(jobId != null);
  downloadTracker.setDownloading(jobId);
  downloadTracker.setBlocked(jobId, "Review required", stagingPath);
  return { jobId, stagingPath };
}

beforeAll(async () => {
  resetDatabase(db);
  metadataServer = await createMockHttpServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (requireFixture(request.url).startsWith("/v1/search/artist"))
      return response.end(JSON.stringify({ artists: [artistData] }));
    if (requireFixture(request.url).startsWith("/v1/search/album"))
      return response.end(
        JSON.stringify({
          albums: [{ ...albumData, artistId: artistMbid, artistName: artistData.name }],
        }),
      );
    if (requireFixture(request.url).startsWith("/v1/search"))
      return response.end(
        JSON.stringify({
          artists: [artistData],
          albums: [{ ...albumData, artistId: artistMbid, artistName: artistData.name }],
          tracks: [],
        }),
      );
    if (request.url === `/v1/artist/${artistMbid}`) return response.end(JSON.stringify(artistData));
    if (request.url === `/v1/album/${albumMbid}`) return response.end(JSON.stringify(albumData));
    response.writeHead(404).end(JSON.stringify({ error: "Unknown fixture" }));
  });
  dbOps.updateSettings({
    onboardingComplete: true,
    integrations: {
      general: { authUser: "test", authPassword: "password" },
      metadata: { baseUrl: metadataServer.url },
    },
    security: { localNetworkBypass: { enabled: false } },
  });
  user = userOps.createUser("test", hashPassword("password"), "admin");
  dbOps.updateDiscoveryCache({
    recommendations: [{ id: "discovery-fixture", name: "Discovery Artist", scoreTotal: 1 }],
    globalTop: [{ id: "trending-fixture", name: "Trending Artist" }],
    lastUpdated: new Date().toISOString(),
  });
  dbOps.updateDiscoveryCache(
    {
      recommendations: [{ id: "discovery-fixture", name: "Discovery Artist", scoreTotal: 1 }],
      lastUpdated: new Date().toISOString(),
    },
    getUserDiscoveryNamespace(requireFixture(user).id),
  );
  reloadDiscoveryPersistedCache();
  const chartSong = {
    key: "3135556",
    trackName: "Chart Song",
    artistName: "Chart Artist",
    albumName: "Chart Album",
    deezerAlbumId: "302127",
    durationMs: 180000,
    artworkUrl: "https://e-cdns-images.dzcdn.net/images/cover/1/250x250.jpg",
    largeArtworkUrl: "https://e-cdns-images.dzcdn.net/images/cover/1/1000x1000.jpg",
    preview_url: "/api/deezer/preview/3135556.mp3",
  };
  const saveChart = db.prepare<[string, string]>(
    "INSERT INTO trending_charts (chart, region, updated_at, data) VALUES (?, 'US', 1767225600000, ?)",
  );
  saveChart.run(
    "songs",
    JSON.stringify({ playlistId: "1313621735", playlistName: "Top USA", items: [chartSong] }),
  );
  saveChart.run(
    "albums",
    JSON.stringify({
      items: [
        {
          key: "1",
          name: "Chart Record",
          artistName: "Chart Artist",
          artworkUrl: null,
          releaseDate: "2026-01-01",
          genre: "Pop",
        },
      ],
    }),
  );
  saveChart.run(
    "artists",
    JSON.stringify({
      items: [{ key: "27", name: "Chart Artist", imageUrl: null, fans: 1000, mbid: null }],
    }),
  );
  saveChart.run("genre:132", JSON.stringify({ name: "Pop", items: [chartSong] }));
  artist = libraryStore.upsertLibraryArtist({
    identityKey: "contract:artist",
    mbid: artistMbid,
    name: artistData.name,
    metadata: { foreignArtistId: artistMbid, monitorNewItems: "all" },
  });
  album = libraryStore.upsertLibraryAlbum({
    identityKey: "contract:album",
    releaseGroupMbid: albumMbid,
    artistId: artist.id,
    title: albumData.title,
    metadata: { foreignAlbumId: albumMbid, foreignArtistId: artistMbid },
  });
  const track = libraryStore.upsertLibraryTrack({
    identityKey: "contract:track",
    mbid: trackMbid,
    title: "Contract Song",
    artistName: artist.name,
    metadata: { foreignTrackId: trackMbid },
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  const mediaPath = path.join(state.baseDir, "media", "Contract Song.flac");
  await mkdir(path.dirname(mediaPath), { recursive: true });
  await writeFile(mediaPath, "local owned audio");
  libraryStore.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "aurral",
    path: mediaPath,
  });
  setLibraryManagement({
    entityKind: "artist",
    entityId: artist.id,
    monitorMode: "none",
  });
  setLibraryManagement({
    entityKind: "album",
    entityId: album.id,
    monitorMode: "all",
  });
  server = await listen(app);
  baseUrl = `http://127.0.0.1:${listeningAddress(server).port}`;
  const login = await call("/api/auth/login", {
    method: "POST",
    body: { username: "test", password: "password" },
    authenticated: false,
  });
  fields(login, { token: "string", expiresAt: "number", user: "object" });
  fields(login.user, { id: "number", username: "string", role: "string", permissions: "object" });
  fields(login.user.permissions, { accessPlaylists: "boolean" });
  token = login.token;
});

afterAll(async () => {
  await downloadWorker.stopAndDrain();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await metadataServer?.close();
  await cleanupIsolatedState(state);
});

test("sign-in, bootstrap, and identity preserve their public response fields", async () => {
  const bootstrap = await call("/api/health/bootstrap", { authenticated: false });
  fields(bootstrap, {
    status: "string",
    authRequired: "boolean",
    onboardingRequired: "boolean",
    appVersion: "string",
    api: "object",
  });
  fields(bootstrap.api, { version: "number", features: "array" });
  const signedIn = await call("/api/health/bootstrap");
  fields(signedIn, { user: "object", api: "object" });
  fields(signedIn.user, {
    id: "number",
    username: "string",
    role: "string",
    permissions: "object",
  });
  assert.deepEqual(signedIn.api, bootstrap.api);
  const identity = await call("/api/auth/me");
  fields(identity, { user: "object", expiresAt: "number" });
  fields(identity.user, {
    id: "number",
    username: "string",
    role: "string",
    permissions: "object",
  });
  assert.deepEqual(identity.user.permissions, userOps.getDefaultPermissions());
  fields(
    await call("/api/auth/login", {
      method: "POST",
      body: { username: "test", password: "wrong" },
      authenticated: false,
      status: 401,
    }),
    { error: "string" },
  );
});

test("discovery, search, artist details, and release details preserve their public response fields", async () => {
  const discovery = await call("/api/discover?limit=10");
  fields(discovery, {
    recommendations: "array",
    recommendationCount: "number",
    globalTop: "array",
    basedOn: "array",
    topTags: "array",
    topGenres: "array",
    lastUpdated: "string|null",
    configured: "boolean",
    provider: "string",
  });
  assert.ok(discovery.recommendations.length);
  fields(discovery.recommendations[0], {
    id: "string|null",
    name: "string",
    type: "string",
    image: "string|null",
    tags: "array",
  });
  assert.ok(discovery.globalTop.length);
  fields(discovery.globalTop[0], {
    id: "string|null",
    name: "string",
    type: "string",
    image: "string|null",
    tags: "array",
  });
  const search = await call("/api/search?q=Contract&scope=artist");
  fields(search, {
    scope: "string",
    query: "string",
    count: "number",
    offset: "number",
    items: "array",
  });
  fields(search.items[0], {
    type: "string",
    id: "string",
    name: "string",
    image: "string|null",
    tags: "array",
    inLibrary: "boolean",
  });
  assert.equal(search.items[0].id, artistMbid);
  const albumSearch = await call("/api/search?q=Contract&scope=album");
  fields(albumSearch, {
    scope: "string",
    query: "string",
    count: "number",
    offset: "number",
    items: "array",
  });
  fields(albumSearch.items[0], {
    id: "string",
    title: "string",
    artistName: "string",
    type: "string",
    status: "string",
    inLibrary: "boolean",
  });
  const details = await call(`/api/artists/${artistMbid}?mode=core&artistName=Contract%20Artist`);
  fields(details, {
    id: "string",
    name: "string",
    tags: "array",
    genres: "array",
    "release-groups": "array",
    "appears-on-release-groups": "array",
  });
  assert.equal(details.id, artistMbid);
  fields(details["release-groups"][0], {
    id: "string",
    title: "string",
    "primary-type": "string",
    "secondary-types": "array",
    "first-release-date": "string|null",
  });
  assert.equal(details["release-groups"][0].id, albumMbid);
  const release = await call(`/api/artists/release-group/${albumMbid}`);
  fields(release, {
    id: "string",
    title: "string",
    "primary-type": "string",
    "secondary-types": "array",
    "first-release-date": "string|null",
    "artist-credit": "array",
    releases: "array",
    genres: "array",
    overview: "string",
    coverUrl: "string|null",
  });
  assert.equal(release.id, albumMbid);
  const imageMbid = "c0ffee00-0000-4000-8000-000000000001";
  dbOps.setImage(imageMbid, "https://assets.fanart.tv/fanart/contract-artist.jpg");
  const artistImage = `${baseUrl}/api/artists/${imageMbid}/image`;
  const thumbnail = await fetch(`${artistImage}?token=${token}&w=200`, { redirect: "manual" });
  assert.equal(thumbnail.status, 302);
  assert.equal(
    thumbnail.headers.get("location"),
    "https://assets.fanart.tv/preview/contract-artist.jpg",
  );
  const full = await fetch(`${artistImage}?token=${token}`, { redirect: "manual" });
  assert.equal(full.headers.get("location"), "https://assets.fanart.tv/fanart/contract-artist.jpg");
  assert.equal((await fetch(artistImage, { redirect: "manual" })).status, 401);
});

test("trending charts preserve their public response fields", async () => {
  const trending = await call("/api/discover/trending");
  fields(trending, {
    region: "string|null",
    updatedAt: "number|null",
    songs: "object|null",
    albums: "array|null",
    artists: "array|null",
    genreShare: "object|null",
    genres: "array",
  });
  fields(trending.songs, {
    playlistId: "string",
    playlistName: "string",
    libraryPlaylistId: "string|null",
    items: "array",
    spotlight: "object|null",
  });
  const song = {
    key: "string",
    position: "number",
    trackName: "string",
    artistName: "string",
    albumName: "string|null",
    durationMs: "number|null",
    artworkUrl: "string|null",
    preview_url: "string|null",
  } as const;
  fields(trending.songs.items[0], { ...song, movement: "number|string|null" });
  fields(requireFixture(trending.albums)[0], {
    key: "string",
    position: "number",
    name: "string",
    artistName: "string",
    artworkUrl: "string|null",
    releaseDate: "string|null",
    genre: "string|null",
  });
  fields(requireFixture(trending.artists)[0], {
    key: "string",
    position: "number",
    name: "string",
    imageUrl: "string|null",
    fans: "number|null",
    mbid: "string|null",
  });
  fields(trending.genreShare, { total: "number", other: "number", genres: "array" });
  fields(trending.genreShare.genres[0], { name: "string", count: "number" });
  fields(trending.genres[0], { id: "number", name: "string", covers: "array", artists: "array" });
  const genre = await call(`/api/discover/trending/genres/${trending.genres[0].id}`);
  fields(genre, {
    id: "number",
    name: "string",
    region: "string",
    updatedAt: "number",
    items: "array",
  });
  fields(genre.items[0], song);
  fields(await call("/api/discover/trending/genres/999", { status: 404 }), { error: "string" });
});

test("library pages, lookups, album requests, and track requests preserve their public response fields", async () => {
  const page = await call("/api/library?kind=tracks&pageSize=10&availableOnly=true");
  fields(page, {
    kind: "string",
    page: "number",
    pageSize: "number",
    total: "number",
    hasMore: "boolean",
    items: "array",
    artists: "array",
    albums: "array",
    tracks: "array",
    genres: "array",
  });
  assert.ok(page.items.length);
  fields(page.items[0], {
    id: "number",
    identityKey: "string",
    mbid: "string|null",
    title: "string",
    artistName: "string",
    files: "array",
  });
  assert.equal(page.items[0].mbid, trackMbid);
  assert.doesNotMatch(JSON.stringify(page), /foreign(Artist|Album|Track)Id|monitorNewItems/);
  for (const [kind, name] of [
    ["artists", "name"],
    ["albums", "title"],
  ] as const) {
    const collection = await call(`/api/library?kind=${kind}&pageSize=10&availableOnly=true`);
    fields(collection, {
      kind: "string",
      page: "number",
      pageSize: "number",
      total: "number",
      hasMore: "boolean",
      items: "array",
      artists: "array",
      albums: "array",
      tracks: "array",
      genres: "array",
    });
    fields(collection.items[0], { id: "number", identityKey: "string", [name]: "string" });
    assert.doesNotMatch(
      JSON.stringify(collection),
      /foreign(Artist|Album|Track)Id|monitorNewItems/,
    );
    if (kind === "albums") {
      const {
        items: [entry],
      } = v.parse(v.object({ items: v.tuple([albumIds]) }), collection);
      assert.deepEqual([entry.mbid, entry.releaseGroupMbid], [null, albumMbid]);
    }
  }
  fields(await call("/api/library?kind=genres&pageSize=10"), {
    kind: "string",
    page: "number",
    pageSize: "number",
    total: "number",
    hasMore: "boolean",
    items: "array",
    artists: "array",
    albums: "array",
    tracks: "array",
    genres: "array",
  });
  const lookup = await call(`/api/library/lookup/${artistMbid}`);
  fields(lookup, {
    exists: "boolean",
    artist: "object|null",
    albums: "array",
    fromLibraryIndex: "boolean",
    libraryArtistId: "string|null",
  });
  assert.equal(lookup.exists, true);
  const identified = v.parse(
    v.object({
      artist: v.object({ id: v.string() }),
      albums: v.array(v.object({ id: v.number(), ...albumIds.entries })),
    }),
    lookup,
  );
  assert.equal(identified.artist.id, String(artist.id));
  assert.deepEqual(
    identified.albums.map((entry) => [entry.id, entry.mbid, entry.releaseGroupMbid]),
    [[album.id, null, albumMbid]],
  );
  const artists = await call("/api/library/lookup/batch", {
    method: "POST",
    body: { mbids: [artistMbid, "absent"] },
  });
  assert.deepEqual(artists, { [artistMbid]: true, absent: false });
  const albums = await call("/api/library/albums/lookup/batch", {
    method: "POST",
    body: { mbids: [albumMbid] },
  });
  fields(albums, { [albumMbid]: "object" });
  fields(albums[albumMbid], {
    inLibrary: "boolean",
    fromLibraryIndex: "boolean",
    libraryAlbumId: "string|null",
    libraryArtistId: "string|null",
    status: "string",
    monitored: "boolean",
    trackCount: "number",
    trackFileCount: "number",
    ownedTrackMbids: "array",
  });
  assert.deepEqual(albums[albumMbid].ownedTrackMbids, [trackMbid]);
  const requested = await call("/api/library/albums/request", {
    method: "POST",
    status: 201,
    body: {
      albumMbid,
      albumName: album.title,
      artistMbid,
      artistName: artist.name,
      managed: true,
    },
  });
  fields(requested, {
    success: "boolean",
    artist: "object",
    album: "object",
    createdArtist: "boolean",
    createdAlbum: "boolean",
    status: "string",
    queued: "boolean",
  });
  assert.equal(requested.success, true);
  assert.equal(requested.queued, false);
  const owned = await call("/api/library/downloads/track", {
    method: "POST",
    body: { artistName: artist.name, trackName: "Contract Song", trackMbid },
  });
  assert.deepEqual(owned, { success: true, alreadyOwned: true, queued: false });
  const pendingId = downloadTracker.addJob(
    { artistName: "Pending Artist", trackName: "Pending Song" },
    "library",
  );
  const queued = await call("/api/library/downloads/track", {
    method: "POST",
    status: 202,
    body: { artistName: "Pending Artist", trackName: "Pending Song" },
  });
  fields(queued, {
    success: "boolean",
    queued: "boolean",
    jobId: "string",
    alreadyQueued: "boolean",
  });
  assert.equal(queued.jobId, pendingId);
});

test("flows, activity, and review preserve their public response fields and stored outcomes", async () => {
  const created = await call("/api/playlists/flows", {
    method: "POST",
    body: {
      name: "Contract Flow",
      size: 10,
      scheduleDays: [1],
      scheduleTime: "09:00",
      mix: { discover: 100, mix: 0, trending: 0, focus: 0 },
    },
  });
  fields(created, { success: "boolean", flow: "object" });
  fields(created.flow, {
    id: "string",
    name: "string",
    size: "number",
    enabled: "boolean",
    ownerUserId: "number",
    mix: "object",
  });
  const flowId = v.parse(v.string(), created.flow.id);
  const status = await call("/api/playlists/status");
  fields(status, {
    flows: "array",
    staticPlaylists: "array",
    stats: "object",
    flowStats: "object",
    worker: "object",
    hint: "object",
  });
  assert.ok(status.flows.some((flow) => isRecord(flow) && flow.id === flowId));
  downloadTracker.addJob({ artistName: "Flow Artist", trackName: "Flow Song", albumMbid }, flowId);
  downloadTracker.addJob({ artistName: "Flow Artist", trackName: "Loose Song" }, flowId);
  const ownedJobId = downloadTracker.addJob(
    { artistName: artist.name, trackName: "Contract Song", albumMbid },
    flowId,
  );
  assert.ok(ownedJobId != null);
  downloadTracker.setDone(ownedJobId, path.join(state.baseDir, "media", "Contract Song.flac"));
  const flowTracks = v.parse(
    v.array(v.object({ trackName: v.string(), artworkUrl: v.nullable(v.string()) })),
    await call(`/api/playlists/jobs/${flowId}`),
  );
  const artworkUrl = `/api/artists/release-group/${albumMbid}/cover/image`;
  const { "Contract Song": libraryCover, ...otherCovers } = Object.fromEntries(
    flowTracks.map((track) => [track.trackName, track.artworkUrl]),
  );
  assert.deepEqual(otherCovers, { "Flow Song": artworkUrl, "Loose Song": null });
  assert.match(String(libraryCover), new RegExp(`^/api/library/albums/${album.id}/cover\\?v=`));
  dbOps.setImage(`rg:${albumMbid}`, "https://images.example/contract.jpg");
  const cover = await fetch(`${baseUrl}${artworkUrl}?token=${token}`, { redirect: "manual" });
  assert.equal(cover.status, 302);
  assert.equal(cover.headers.get("location"), "https://images.example/contract.jpg");
  assert.equal((await fetch(`${baseUrl}${artworkUrl}`, { redirect: "manual" })).status, 401);
  const denied = await hold("Denied Song");
  const approved = await hold("Approved Song");
  const jobs = v.parse(
    v.array(v.looseObject({ id: v.string() })),
    await call("/api/playlists/jobs?status=blocked"),
  );
  assert.ok(jobs.some((job) => job.id === denied.jobId));
  fields(jobs[0], {
    id: "string",
    status: "string",
    artistName: "string",
    trackName: "string",
    playlistType: "string",
    streamFormat: "string|null",
  });
  const activity = v.parse(v.array(v.unknown()), await call("/api/requests?refresh=1"));
  assert.ok(activity.length);
  fields(activity[0], {
    id: "string",
    kind: "string|null",
    status: "string",
    title: "string",
    artistName: "string|null",
    trackName: "string|null",
    cause: "object|null",
  });
  const queue = v.parse(
    v.object({
      cause: v.string(),
      cancelable: v.number(),
      paused: v.boolean(),
      causes: v.array(v.looseObject({ key: v.string() })),
      items: v.array(v.object({ cause: v.record(v.string(), v.unknown()) })),
    }),
    await call(`/api/requests/page?view=queue&cause=flow:${flowId}`),
  );
  const flowCause = queue.causes.find((group) => group.key === queue.cause);
  assert.ok(flowCause);
  fields(flowCause, {
    key: "string",
    kind: "string",
    playlistId: "string",
    name: "string",
    syncedFrom: "null",
    count: "number",
    since: "string",
  });
  fields(requireFixture(queue.items[0]).cause, {
    kind: "string",
    playlistId: "string",
    name: "string",
  });
  v.parse(
    v.object({ success: v.literal(true) }),
    await call(`/api/playlists/jobs/${denied.jobId}/deny`, { method: "POST" }),
  );
  assert.equal(downloadTracker.getJob(denied.jobId)!.status, "pending");
  assert.equal(await stat(denied.stagingPath).catch(() => null), null);
  await downloadWorker.stopAndDrain();
  const approval = await call(`/api/playlists/jobs/${approved.jobId}/approve`, { method: "POST" });
  fields(approval, { success: "boolean", path: "string" });
  assert.equal(downloadTracker.getJob(approved.jobId)!.status, "done");
  assert.ok((await stat(approval.path)).isFile());
  fields(await call("/api/playlists/jobs/missing/approve", { method: "POST", status: 404 }), {
    error: "string",
  });
  const pause = async (paused: boolean) =>
    v.parse(
      v.looseObject({}),
      await call("/api/playlists/worker/settings", { method: "PUT", body: { paused } }),
    );
  const queuePaused = async () =>
    v.parse(v.object({ paused: v.boolean() }), await call("/api/requests/page?view=queue")).paused;
  fields(await pause(true), { success: "boolean", settings: "object" });
  assert.equal(await queuePaused(), true);
  fields(v.parse(v.looseObject({}), await call("/api/playlists/jobs/cancel", { method: "POST" })), {
    cancelled: "number",
    cleanupFailed: "boolean",
  });
  await pause(false);
  assert.equal(await queuePaused(), false);
});

test("POST /flows keeps a flow's favorites, and a PUT mix without it saves Favorites as 0", async () => {
  const mixOf = (response: unknown) =>
    v.parse(
      v.object({ flow: v.object({ id: v.string(), mix: v.record(v.string(), v.number()) }) }),
      response,
    ).flow;
  const created = mixOf(
    await call("/api/playlists/flows", {
      method: "POST",
      body: {
        name: "Favorites Flow",
        size: 40,
        scheduleDays: [1],
        scheduleTime: "09:00",
        mix: { favorites: 36, discover: 4 },
      },
    }),
  );
  const updated = mixOf(
    await call(`/api/playlists/flows/${created.id}`, {
      method: "PUT",
      body: { mix: { discover: 1 } },
    }),
  );
  assert.deepEqual(
    [created.mix.favorites, created.mix.discover, updated.mix.favorites],
    [90, 10, 0],
  );
});
