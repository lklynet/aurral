import assert from "node:assert/strict";
import { afterAll, beforeEach, test, vi } from "vite-plus/test";
import { testClient } from "hono/testing";
import {
  cleanupIsolatedState,
  createMockHttpServer,
  setupIsolatedBackend,
} from "./helpers/backendTestHarness.ts";
import { requireFixture } from "./playlists/fixtures.ts";
import { stubFetch, stubMissingMusicbrainz } from "./helpers/stubFetch.ts";
import { http } from "../lib/http.ts";

const mbid = "11111111-1111-4111-8111-111111111111";
const missingMbid = "22222222-2222-4222-8222-222222222222";
const replies = new Map<string, { status: number; body: unknown }>();
let itunesResults: unknown[] = [];
const requests: string[] = [];
let itunesUnavailable = false;
const providerServer = await createMockHttpServer((request, response) => {
  const pathname = new URL(request.url || "/", "http://localhost").pathname;
  requests.push(pathname);
  const reply = replies.get(pathname);
  response.statusCode = reply?.status ?? 404;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(reply?.body ?? {}));
});
process.env.METADATA_BASE_URL = providerServer.url;

const [
  isolatedState,
  { dbOps },
  { clearMetadataProviderCaches },
  { fetchReleaseGroupCoverUrl, withCoverUrls },
  { buildStableImageProxyUrl },
  { default: releaseGroupRoutes },
  { toArtistTopTracks },
  { clearItunesCaches },
  { resumePausedServices },
] = await setupIsolatedBackend(
  "release-group-cover-failures",
  () => import("../backend/db/helpers/index.ts"),
  () => import("../backend/services/providers/metadataProvider.ts"),
  () => import("../backend/services/releaseGroupCoverService.ts"),
  () => import("../backend/services/imageProxyService.ts"),
  () => import("../backend/routes/artists/handlers/releaseGroup.ts"),
  () => import("../backend/routes/artists/shared/transform.ts"),
  () => import("../backend/services/apiClients/itunes.ts"),
  () => import("../backend/services/apiClients/outagePause.ts"),
);

beforeEach(() => {
  const get = http.get.bind(http);
  vi.spyOn(http, "get").mockImplementation(async (url, options) => {
    if (!url.startsWith("https://itunes.apple.com/")) return get(url, options);
    if (itunesUnavailable) throw new Error("iTunes unavailable");
    return { status: 200, statusText: "OK", headers: {}, data: { results: itunesResults } };
  });
  clearMetadataProviderCaches();
  clearItunesCaches();
  resumePausedServices();
  dbOps.deleteImage(`rg:${mbid}`);
  replies.clear();
  itunesResults = [];
  itunesUnavailable = false;
  requests.length = 0;
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
  await providerServer.close();
  delete process.env.METADATA_BASE_URL;
});

test("a cover two callers want at once is asked for once and saved", async () => {
  const cover = "https://images.example/shared.jpg";
  replies.set(`/v1/album/${mbid}`, {
    status: 200,
    body: { id: mbid, images: [{ kind: "Cover", url: cover }] },
  });

  const [result, sameTime] = await Promise.all([
    fetchReleaseGroupCoverUrl(mbid),
    fetchReleaseGroupCoverUrl(mbid),
  ]);

  assert.equal(result.imageUrl, buildStableImageProxyUrl(cover));
  assert.deepEqual(sameTime, result);
  assert.deepEqual(requests, [`/v1/album/${mbid}`]);
  assert.equal(dbOps.getImage(`rg:${mbid}`)?.imageUrl, buildStableImageProxyUrl(cover));
});

test("failed cover metadata requests log the MBID and remain retryable", async () => {
  replies.set(`/v1/album/${mbid}`, { status: 503, body: {} });
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});

  const result = await fetchReleaseGroupCoverUrl(mbid);

  assert.equal(result.imageUrl, null);
  assert.equal(result.notFound, false);
  assert.equal(result.transientError, true);
  assert.equal(dbOps.getImage(`rg:${mbid}`), null);
  assert.equal(warnings.mock.calls.length, 1);
  assert.match(String(requireFixture(warnings.mock.calls[0])[1]), /cover metadata lookup failed/);
  assert.deepEqual(warnings.mock.calls[0]?.[2], {
    releaseGroupMbid: mbid,
    reason: `Request to ${new URL(providerServer.url).host} failed with status code 503`,
  });

  const cover = "https://images.example/recovered.jpg";
  replies.set(`/v1/album/${mbid}`, {
    status: 200,
    body: { id: mbid, images: [{ kind: "Cover", url: cover }] },
  });
  const retried = await fetchReleaseGroupCoverUrl(mbid);

  assert.equal(retried.transientError, false);
  assert.equal(retried.imageUrl, buildStableImageProxyUrl(cover));
  assert.equal(dbOps.getImage(`rg:${mbid}`)?.imageUrl, buildStableImageProxyUrl(cover));
});

test("confirmed missing metadata is cached as missing artwork without a warning", async (t) => {
  stubMissingMusicbrainz(t);
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});

  const result = await fetchReleaseGroupCoverUrl(mbid);
  await fetchReleaseGroupCoverUrl(mbid);

  assert.equal(result.notFound, true);
  assert.equal(result.transientError, false);
  assert.equal(dbOps.getImage(`rg:${mbid}`)?.imageUrl, "NOT_FOUND");
  assert.deepEqual(requests, [`/v1/album/${mbid}`]);
  assert.equal(warnings.mock.calls.length, 0);
});

test("a failed iTunes fallback leaves an album cover retryable", async () => {
  replies.set(`/v1/album/${mbid}`, {
    status: 200,
    body: { id: mbid, title: "Album", artists: [{ id: mbid, name: "Artist" }] },
  });
  itunesUnavailable = true;

  const cover = await fetchReleaseGroupCoverUrl(mbid);
  assert.equal(cover.transientError, true);
  assert.equal(cover.notFound, false);
  assert.equal(dbOps.getImage(`rg:${mbid}`), null);
});

test("an album metadata has no cover for takes iTunes's without asking metadata again", async () => {
  replies.set(`/v1/album/${mbid}`, {
    status: 200,
    body: { id: mbid, images: [{ kind: "Disc", url: "https://images.example/disc.png" }] },
  });
  const rawCover = "https://is1-ssl.mzstatic.com/image/thumb/Music/v4/11/22/100x100bb.jpg";
  const cover = "https://is1-ssl.mzstatic.com/image/thumb/Music/v4/11/22/600x600bb.jpg";
  itunesResults = [
    {
      collectionId: 9,
      collectionName: "Covered",
      artistName: "Cover Artist",
      artworkUrl100: rawCover,
    },
  ];

  const result = await fetchReleaseGroupCoverUrl(mbid, {
    artistName: "Cover Artist",
    albumTitle: "Covered",
  });

  assert.equal(result.imageUrl, cover);
  assert.deepEqual(requests, [`/v1/album/${mbid}`]);
  assert.equal(dbOps.getImage(`rg:${mbid}`), null);

  requests.length = 0;
  const rows = withCoverUrls([{ id: mbid, title: "Covered" }], ({ title }) => ({
    artistName: "Cover Artist",
    albumTitle: title,
  }));
  assert.equal(
    rows[0]?.coverUrl,
    `/api/artists/release-group/${mbid}/cover/image?artist=Cover+Artist&title=Covered`,
  );
  const listed = await testClient(releaseGroupRoutes).artists["release-group"][
    ":mbid"
  ].cover.image.$get({ param: { mbid }, query: { artist: "Cover Artist", title: "Covered" } });
  assert.equal(listed.headers.get("location"), cover);
  assert.deepEqual(requests, []);

  const own = "https://images.example/own.jpg";
  clearMetadataProviderCaches();
  replies.set(`/v1/album/${mbid}`, {
    status: 200,
    body: { id: mbid, images: [{ kind: "Cover", url: own }] },
  });
  const mislisted = await fetchReleaseGroupCoverUrl(mbid, {
    artistName: "Cover Artist",
    albumTitle: "Not On iTunes",
    listedWithoutCover: true,
  });
  assert.equal(mislisted.imageUrl, buildStableImageProxyUrl(own));
  assert.deepEqual(requests, [`/v1/album/${mbid}`]);
});

test("a refresh swaps a cover link that no longer loads for iTunes's on the album page too, and keeps it when iTunes has none", async (t) => {
  const dead = "https://images.example/dead.jpg";
  const rawCover = "https://is1-ssl.mzstatic.com/image/thumb/Music/v4/33/44/100x100bb.jpg";
  const cover = "https://is1-ssl.mzstatic.com/image/thumb/Music/v4/33/44/600x600bb.jpg";
  replies.set(`/v1/album/${mbid}`, {
    status: 200,
    body: { id: mbid, images: [{ kind: "Cover", url: dead }] },
  });
  itunesResults = [
    {
      collectionId: 10,
      collectionName: "Swapped",
      artistName: "Swap Artist",
      artworkUrl100: rawCover,
    },
  ];
  const realFetch = globalThis.fetch;
  stubFetch(t, (url, init) =>
    url.href === dead ? new Response(null, { status: 404 }) : realFetch(url, init),
  );
  await fetchReleaseGroupCoverUrl(mbid);

  const unmatched = await fetchReleaseGroupCoverUrl(mbid, {
    artistName: "Swap Artist",
    albumTitle: "Something Else",
    bypassCache: true,
  });
  assert.equal(unmatched.imageUrl, dead);

  const swapped = await fetchReleaseGroupCoverUrl(mbid, {
    artistName: "Swap Artist",
    albumTitle: "Swapped",
    bypassCache: true,
  });
  assert.equal(swapped.imageUrl, cover);
  assert.equal(dbOps.getImage(`rg:${mbid}`)?.imageUrl, cover);
  assert.equal((await fetchReleaseGroupCoverUrl(mbid)).imageUrl, cover);
  const details = await testClient(releaseGroupRoutes).artists["release-group"][":mbid"].$get({
    param: { mbid },
  });
  const album = await details.json();
  assert.equal("coverUrl" in album && album.coverUrl, cover);
});

test("every release group carries a cover URL that needs no metadata lookup", () => {
  const cachedImage = "https://coverartarchive.org/release-group/cached/front-500.jpg";
  dbOps.setImage(`rg:${mbid}`, cachedImage);
  dbOps.setImage(`rg:${missingMbid}`, "NOT_FOUND");
  const unknownMbid = "33333333-3333-4333-8333-333333333333";
  const providerCover = "https://images.example/provider.jpg";

  const covered = withCoverUrls([
    { id: mbid },
    { id: missingMbid },
    { id: unknownMbid },
    { id: "44444444-4444-4444-8444-444444444444", coverUrl: providerCover },
    { id: null },
  ]);

  assert.deepEqual(
    covered.map(({ coverUrl }) => coverUrl),
    [
      buildStableImageProxyUrl(cachedImage),
      null,
      `/api/artists/release-group/${unknownMbid}/cover/image`,
      providerCover,
      null,
    ],
  );
  assert.deepEqual(requests, []);
});

test("loading album details heals a stale NOT_FOUND cover cache entry", async () => {
  const cover = "https://images.example/healed.jpg";
  dbOps.setImage(`rg:${mbid}`, "NOT_FOUND");
  replies.set(`/v1/album/${mbid}`, {
    status: 200,
    body: { id: mbid, title: "Easy/Splenetic", cover },
  });

  const details = await testClient(releaseGroupRoutes).artists["release-group"][":mbid"].$get({
    param: { mbid },
  });
  const album = await details.json();
  assert.equal("coverUrl" in album && album.coverUrl, buildStableImageProxyUrl(cover));

  const coverRes = await testClient(releaseGroupRoutes).artists["release-group"][
    ":mbid"
  ].cover.image.$get({ param: { mbid }, query: {} });
  assert.equal(coverRes.status, 302);
  assert.equal(coverRes.headers.get("location"), buildStableImageProxyUrl(cover));
});

test("top tracks reuse cached covers, omit cached NOT_FOUND covers, and pass artist and title on uncached covers", () => {
  const cachedImage = "https://coverartarchive.org/release-group/cached/front-500.jpg";
  const uncachedMbid = "55555555-5555-4555-8555-555555555555";
  dbOps.setImage(`rg:${mbid}`, cachedImage);
  dbOps.setImage(`rg:${missingMbid}`, "NOT_FOUND");

  const albumFixture = (id: string, title: string, type: string) => ({
    id,
    title,
    type,
    typeKnown: true,
    secondaryTypes: [],
    releaseStatuses: [],
    firstReleaseDate: null,
    rating: null,
    cover: null,
    trackCount: null,
    listeners: 0,
  });

  const tracks = toArtistTopTracks({
    id: "903ff483-2a41-4246-ac6f-3949a0dd6a4a",
    name: "Like Roses",
    sortName: "Like Roses",
    disambiguation: "",
    type: "Group",
    status: null,
    overview: "",
    genres: [],
    aliases: [],
    links: [],
    images: [],
    rating: null,
    listeners: 700,
    similar: [],
    appearsOn: [],
    albums: [
      albumFixture(mbid, "After It Ends", "EP"),
      albumFixture(missingMbid, "Easy/Splenetic", "Single"),
      albumFixture(uncachedMbid, "Stuck", "EP"),
    ],
    topTracks: [
      { recordingId: "r1", title: "Wrist", albumId: mbid, durationMs: 202000, listeners: 100 },
      { recordingId: "r2", title: "Easy", albumId: missingMbid, durationMs: 192000, listeners: 90 },
      {
        recordingId: "r3",
        title: "Stuck",
        albumId: uncachedMbid,
        durationMs: 191000,
        listeners: 80,
      },
    ],
  });

  assert.deepEqual(
    tracks.map((track) => track.artworkUrl),
    [
      buildStableImageProxyUrl(cachedImage),
      null,
      `/api/artists/release-group/${uncachedMbid}/cover/image?artist=Like+Roses&title=Stuck`,
    ],
  );
});

test("release-group cover image honors width query and rewrites CAA to the CDN", async () => {
  const releaseMbid = "66666666-6666-4666-8666-666666666666";
  const caaCover = `https://coverartarchive.org/release/${releaseMbid}/123456-1200.jpg`;
  dbOps.setImage(`rg:${mbid}`, caaCover);

  const small = await testClient(releaseGroupRoutes).artists["release-group"][
    ":mbid"
  ].cover.image.$get({ param: { mbid }, query: { w: "200" } });
  assert.equal(small.status, 302);
  assert.equal(
    small.headers.get("location"),
    `https://caa.aurral.org/release/${releaseMbid}/123456-250.jpg`,
  );

  const full = await testClient(releaseGroupRoutes).artists["release-group"][
    ":mbid"
  ].cover.image.$get({ param: { mbid }, query: {} });
  assert.equal(full.status, 302);
  assert.equal(
    full.headers.get("location"),
    `https://caa.aurral.org/release/${releaseMbid}/123456-1200.jpg`,
  );
});
