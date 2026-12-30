import "../helpers/unpacedMetadata.ts";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { seedPlaylistOwner, testUser } from "../helpers/userFixtures.ts";
import { parseSearchQuery } from "../../lib/searchText.ts";
import type { EditorialEntry } from "../../backend/services/providers/metadataMappers.ts";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { dbOps },
  playlistConfigModule,
  operationQueueModule,
  libraryStore,
  { getBrowseCover, getBrowsePlaylist, saveBrowsePlaylist },
  { catalogSearch, getArtistEditions, getCatalogShelf },
  { getExplorePage },
  { fnv1a32, buildEditorialProfile, isMostlyBlocked, scoreEditorialEntry },
  {
    clearEditorialImpressionCache,
    getUserEditorialImpressions,
    recordEditorialOpened,
    recordEditorialPlayed,
    recordEditorialShown,
  },
  { renderPlaylistCover },
  { clearMetadataProviderCaches, getMetadataBaseUrl },
  { blockTag },
  { addDiscoveryFeedback },
  { setTasteExclusion },
] = await setupIsolatedBackend(
  "editorial-v2",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/playlists/playlistOperationQueue.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/discovery/browsePlaylists.ts"),
  () => import("../../backend/services/discovery/catalogPlaylists.ts"),
  () => import("../../backend/services/discovery/explore.ts"),
  () => import("../../backend/services/discovery/editorialScoring.ts"),
  () => import("../../backend/services/discovery/editorialImpressions.ts"),
  () => import("../../backend/services/playlistCoverTemplates.ts"),
  () => import("../../backend/services/providers/metadataProvider.ts"),
  () => import("../../backend/services/discovery/blockedTags.ts"),
  () => import("../../backend/services/discovery/feedback.ts"),
  () => import("../../backend/services/tasteExclusions.ts"),
);

const { invalidateFlowPlaylistConfigCache } = playlistConfigModule;
const { playlistOperationQueue } = operationQueueModule;

const OWNER = testUser(7, { permissions: { accessPlaylists: true, addAlbum: true } });
const VERSION = "0123456789abcdef0";
const RADIOHEAD_MBID = "a74b1b7f-71a5-4011-9441-d0b5e4122711";
const SIMILAR_ARTIST_MBID = "65f4f0c5-ef9e-490c-aee3-909e7ae6b2ab";
const STRETCH_ARTIST_MBID = "b10bbbfc-cf9e-42e0-be17-e2c3e1d2600d";
const LABEL_MBID = "11111111-1111-4111-8111-111111111111";
const ALBUM_1_MBID = "22222222-2222-4222-8222-222222222221";
const ALBUM_2_MBID = "22222222-2222-4222-8222-222222222222";
const COMP_ALBUM_MBID = "22222222-2222-4222-8222-222222222223";
const REC_SEED_MBID = "33333333-3333-4333-8333-333333333331";

function makeTrack(index: number, artistId: string, artistName: string, genres: string[]) {
  return {
    recordingId: `44444444-4444-4444-8444-${String(index).padStart(12, "0")}`,
    title: `Track ${index}`,
    artistId,
    artistName,
    albumId: `55555555-5555-4555-8555-${String(index).padStart(12, "0")}`,
    albumTitle: `Album ${index}`,
    durationMs: 210_000,
    year: 1997,
    cover: null,
    genres,
  };
}

function buildEditorialFixture() {
  const radioheadHash = fnv1a32(RADIOHEAD_MBID);
  const similarHash = fnv1a32(SIMILAR_ARTIST_MBID);
  const stretchHash = fnv1a32(STRETCH_ARTIST_MBID);

  const playlists: EditorialEntry[] = [
    {
      id: "late-night-indie-drift",
      version: VERSION,
      name: "3AM Static & Velvet",
      description: "Shoegaze haze and Oxford art-rock for the quiet hours.",
      archetype: "mood",
      tier: 1,
      coverStyle: "mood",
      image: null,
      channels: ["indie-alt"],
      genres: ["alternative-rock", "shoegaze"],
      moods: ["nocturnal", "chill"],
      moments: ["late-night"],
      region: "Oxford",
      era: [1993, 2012],
      energy: 32,
      valence: 38,
      sigArtists: [radioheadHash],
      trackCount: 45,
    },
    {
      id: "morning-coffeehouse",
      version: VERSION,
      name: "First Pour Acoustic",
      description: "Warm acoustic indie for slow sunlit mornings.",
      archetype: "moment",
      tier: 1,
      coverStyle: "mood",
      image: null,
      channels: ["indie-alt"],
      genres: ["indie-folk"],
      moods: ["warm"],
      moments: ["morning", "coffeehouse"],
      energy: 42,
      valence: 72,
      sigArtists: [similarHash],
      trackCount: 35,
    },
    {
      id: "scene-bristol-fog",
      version: VERSION,
      name: "Bristol Rain & Sub-Bass",
      description: "Downtempo trip-hop shadows from 90s Bristol basements.",
      archetype: "scene",
      tier: 1,
      coverStyle: "scene",
      image: null,
      channels: ["electronic", "indie-alt"],
      genres: ["trip-hop", "downtempo"],
      moods: ["dark", "nocturnal"],
      moments: ["late-night"],
      region: "Bristol",
      era: [1991, 2002],
      sigArtists: [radioheadHash, similarHash],
      trackCount: 40,
    },
    {
      id: "scene-shoegaze-cathedral",
      version: VERSION,
      name: "Cathedral of Fuzz",
      description: "Wall-of-sound pedals and buried vocals from UK dream-pop.",
      archetype: "scene",
      tier: 2,
      coverStyle: "scene",
      image: null,
      channels: ["indie-alt"],
      genres: ["shoegaze", "dream-pop"],
      moods: ["chill"],
      moments: ["focus"],
      sigArtists: [similarHash],
      trackCount: 36,
    },
    {
      id: "label-warp-records",
      version: VERSION,
      name: "Sound of Warp Records",
      description: "Braindance, Sheffield bleep, and twisted electronics from Warp.",
      archetype: "label",
      tier: 1,
      coverStyle: "label",
      image: null,
      channels: ["electronic"],
      genres: ["idm", "electronic"],
      moods: ["dark"],
      moments: ["focus"],
      region: "Sheffield",
      sigArtists: [similarHash],
      trackCount: 40,
    },
    {
      id: "label-4ad",
      version: VERSION,
      name: "Sound of 4AD",
      description: "Ethereal post-punk and lush art-pop from London's 4AD.",
      archetype: "label",
      tier: 1,
      coverStyle: "label",
      image: null,
      channels: ["indie-alt"],
      genres: ["dream-pop", "post-punk"],
      moods: ["nocturnal"],
      moments: ["late-night"],
      sigArtists: [radioheadHash],
      trackCount: 38,
    },
    {
      id: "fresh-indie-alt",
      version: VERSION,
      name: "Fresh Indie & Alt",
      description: "Brand new releases shaking up indie and alternative.",
      archetype: "fresh",
      tier: 1,
      coverStyle: "chart",
      image: null,
      channels: ["indie-alt"],
      genres: ["indie-rock"],
      moods: ["upbeat"],
      moments: [],
      sigArtists: [radioheadHash],
      trackCount: 30,
    },
    {
      id: "stretch-tokyo-jazz",
      version: VERSION,
      name: "Midnight Jazz Kissa",
      description: "Smoky Tokyo vinyl rooms and hard bop classics.",
      archetype: "city",
      tier: 1,
      coverStyle: "scene",
      image: null,
      channels: ["jazz"],
      genres: ["hard-bop", "jazz"],
      moods: ["nocturnal"],
      moments: ["late-night"],
      region: "Tokyo",
      era: [1958, 1979],
      sigArtists: [stretchHash],
      trackCount: 36,
    },
    {
      id: "stretch-tier2-hiphop",
      version: VERSION,
      name: "Boom Bap Crate Diggers",
      description: "Dusty 90s East Coast drum breaks.",
      archetype: "scene",
      tier: 2,
      coverStyle: "scene",
      image: null,
      channels: ["hip-hop"],
      genres: ["boom-bap", "hip-hop"],
      moods: ["upbeat"],
      moments: [],
      sigArtists: [stretchHash],
      trackCount: 32,
    },
    {
      id: "vault-1990s-indie",
      version: VERSION,
      name: "90s Alternative Rock",
      description: "Reference vault for 90s alt-rock.",
      archetype: "decade",
      tier: 3,
      coverStyle: "era",
      image: null,
      channels: ["indie-alt"],
      genres: ["alternative-rock"],
      moods: [],
      moments: [],
      decade: 1990,
      era: [1990, 1999],
      sigArtists: [radioheadHash],
      trackCount: 50,
    },
  ];
  const index = {
    version: 2,
    channels: [
      { key: "indie-alt", name: "Indie & Alternative" },
      { key: "electronic", name: "Electronic" },
      { key: "jazz", name: "Jazz" },
      { key: "hip-hop", name: "Hip-Hop" },
    ],
    moods: ["nocturnal", "chill", "warm", "upbeat", "dark"],
    moments: ["late-night", "morning", "focus", "workout"],
    playlists,
  };

  const lateNightTracks = Array.from({ length: 45 }, (_, i) =>
    makeTrack(
      i + 1,
      i === 0 ? RADIOHEAD_MBID : `66666666-6666-4666-8666-${String(i).padStart(12, "0")}`,
      i === 0 ? "Radiohead" : `Band ${i + 1}`,
      i === 1 ? ["BlockedNoise"] : ["alternative-rock", "shoegaze"],
    ),
  );

  const lateNightEdition = {
    id: "late-night-indie-drift",
    version: VERSION,
    name: "3AM Static & Velvet",
    description: "Shoegaze haze and Oxford art-rock for the quiet hours.",
    relatedIds: ["scene-bristol-fog", "label-4ad"],
    tracks: lateNightTracks,
  };

  return { index, lateNightEdition };
}

function stubMetadata(routes: Record<string, { status?: number; body: unknown }>) {
  const requests: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    requests.push(`${url.pathname}${url.search}`);
    const route = routes[url.pathname];
    if (!route) return Response.json({ error: "Not found" }, { status: 404 });
    return Response.json(route.body, { status: route.status ?? 200 });
  });
  return requests;
}

function seedRadioheadListener(userId: number) {
  seedPlaylistOwner(db, userId);
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: RADIOHEAD_MBID,
    name: "Radiohead",
    mbid: RADIOHEAD_MBID,
    metadata: { genres: ["Alternative Rock", "Shoegaze"] },
  });
  libraryStore.upsertLibraryAlbum({
    identityKey: "ok-computer",
    artistId: artist.id,
    title: "OK Computer",
    releaseDate: "1997-05-21",
  });
  dbOps.updateDiscoveryCache(
    {
      basedOn: [{ name: "Radiohead", source: "local" }],
      topGenres: ["Alternative Rock"],
      recommendations: [
        { id: SIMILAR_ARTIST_MBID, name: "Portishead", genres: ["Trip Hop"], score: 0.9 },
      ],
    },
    `user:${userId}`,
  );
}

beforeEach(() => {
  resetDatabase(db);
  dbOps.updateSettings({
    integrations: {},
    onboardingComplete: true,
    flows: [],
    staticPlaylists: [],
  });
  invalidateFlowPlaylistConfigCache();
  clearMetadataProviderCaches();
  clearEditorialImpressionCache();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("fnv1a32 matches AurralBrainz Python hashes byte-for-byte", () => {
  assert.equal(fnv1a32(""), 2166136261);
  assert.equal(fnv1a32(RADIOHEAD_MBID), 2257795145);
  assert.equal(fnv1a32(SIMILAR_ARTIST_MBID), 2768576948);
  assert.equal(fnv1a32(STRETCH_ARTIST_MBID), 2904339403);
});

test("v2 Explore serves taste-envelope shelves, hides vault and non-prestige stretch, records impressions, and makes zero warm calls", async (t) => {
  seedRadioheadListener(7);
  t.onTestFinished(() => dbOps.invalidateDiscoveryCache("user:7"));
  const { index, lateNightEdition } = buildEditorialFixture();
  const requests = stubMetadata({
    "/v1/editorial": { body: index },
    "/v1/editorial/late-night-indie-drift/0": { body: lateNightEdition },
  });

  const home = await getExplorePage(7, "home", undefined, "UTC");
  assert.ok(home);
  assert.equal(home.hasEditorialCatalog, true);
  assert.ok(home.moods.length > 0);
  assert.ok(home.scenes.length > 0);
  assert.ok(home.labels.length > 0);

  const nowMoment = home.sections.find((s) => s.id === "now-moment");
  assert.ok(nowMoment);
  const lateNightCard = nowMoment.playlists.find((p) => p.id === "late-night-indie-drift");
  assert.equal(
    lateNightCard?.description,
    "Shoegaze haze and Oxford art-rock for the quiet hours.",
  );

  const homeIds = home.sections.flatMap((s) => s.playlists.map((p) => p.id));
  assert.ok(!homeIds.includes("vault-1990s-indie"));
  assert.ok(!homeIds.includes("stretch-tier2-hiphop"));

  const outside = home.sections.find((s) => s.id === "outside");
  assert.ok(outside?.playlists.some((p) => p.id === "stretch-tokyo-jazz"));
  assert.ok(!outside?.playlists.some((p) => p.id === "stretch-tier2-hiphop"));

  const impressions = getUserEditorialImpressions(7);
  assert.ok(impressions.size > 0);

  const beforeWarm = requests.length;
  const warmHome = await getExplorePage(7, "home", undefined, "UTC");
  assert.ok(warmHome);
  assert.equal(requests.length, beforeWarm);

  const moodsHub = await getExplorePage(7, "moods");
  assert.equal(moodsHub?.name, "Moods & Moments");
  assert.ok(moodsHub?.sections.length);

  const scenesHub = await getExplorePage(7, "scenes");
  assert.equal(scenesHub?.name, "Scenes & Places");
  assert.ok(scenesHub?.sections.some((s) => s.id === "micro-worlds"));

  const labelsHub = await getExplorePage(7, "labels");
  assert.equal(labelsHub?.name, "Record Labels");
  assert.ok(labelsHub?.sections[0]?.playlists.some((p) => p.id === "label-warp-records"));

  const channel = await getExplorePage(7, "channel-indie-alt");
  assert.equal(channel?.name, "Indie & Alternative");
  assert.ok(
    channel?.sections
      .find((s) => s.id === "vault")
      ?.playlists.some((p) => p.id === "vault-1990s-indie"),
  );

  const related = await getExplorePage(7, "playlist-late-night-indie-drift");
  assert.deepEqual(
    related?.sections.find((s) => s.id === "related")?.playlists.map((p) => p.id),
    ["scene-bristol-fog", "label-4ad"],
  );
});

test("canonical order is preserved for variable-length v2 editions while local blocks and exclusions apply", async (t) => {
  seedRadioheadListener(7);
  t.onTestFinished(() => dbOps.invalidateDiscoveryCache("user:7"));
  const { index, lateNightEdition } = buildEditorialFixture();
  stubMetadata({
    "/v1/editorial": { body: index },
    "/v1/editorial/late-night-indie-drift/0": { body: lateNightEdition },
  });

  const opened = await getBrowsePlaylist(OWNER, "discovery", "late-night-indie-drift");
  assert.equal(opened.tracks.length, 45);
  assert.equal(opened.tracks[0]?.artistName, "Radiohead");
  assert.equal(opened.tracks[44]?.trackName, "Track 45");
  assert.equal(opened.description, lateNightEdition.description);
  assert.equal(opened.updatedAt, null);
  assert.equal(opened.updateCadence, "monthly");

  const imp = getUserEditorialImpressions(7).get("late-night-indie-drift");
  assert.ok(imp && imp.lastOpenedAt > 0);

  blockTag(7, "BlockedNoise");
  const tagFiltered = await getBrowsePlaylist(OWNER, "discovery", "late-night-indie-drift");
  assert.equal(tagFiltered.tracks.length, 44);
  assert.ok(tagFiltered.tracks.every((track) => track.trackName !== "Track 2"));

  addDiscoveryFeedback(7, { action: "block_artist", artistName: "Band 3" });
  const artistFiltered = await getBrowsePlaylist(OWNER, "discovery", "late-night-indie-drift");
  assert.equal(artistFiltered.tracks.length, 43);
  assert.ok(artistFiltered.tracks.every((track) => track.artistName !== "Band 3"));

  setTasteExclusion(7, "discovery-playlist:late-night-indie-drift", true);
  await assert.rejects(getBrowsePlaylist(OWNER, "discovery", "late-night-indie-drift"), {
    statusCode: 404,
  });

  setTasteExclusion(7, "discovery-playlist:late-night-indie-drift", false);
  blockTag(7, "Alternative Rock");
  await assert.rejects(getBrowsePlaylist(OWNER, "discovery", "late-night-indie-drift"), {
    statusCode: 404,
  });
});

test("direct sigArtists MBIDs promote matching playlists into core ring regardless of genre", () => {
  seedPlaylistOwner(db, 7);
  dbOps.updateDiscoveryCache(
    {
      basedOn: [{ id: RADIOHEAD_MBID, name: "Radiohead", source: "local" }],
      topGenres: [],
    },
    "user:7",
  );
  const { index } = buildEditorialFixture();
  const baseEntry = index.playlists[0]!;
  const unmatchedGenreEntry = {
    ...baseEntry,
    id: "sig-only-match",
    channels: ["jazz"],
    genres: ["free-jazz"],
    sigArtists: [fnv1a32(RADIOHEAD_MBID)],
  };
  const now = Date.UTC(2026, 6, 1, 22, 0);
  const profile = buildEditorialProfile(
    7,
    {
      inspiration: new Map(),
      artistWeights: new Map([[`mbid:${RADIOHEAD_MBID}`, 5]]),
      recommendations: [],
      genres: new Map(),
      seeds: [RADIOHEAD_MBID],
      eras: [],
      blocked: new Set(),
      tags: new Set(),
    },
    now,
    "UTC",
  );
  const scored = scoreEditorialEntry(unmatchedGenreEntry, profile, now, 20635);
  assert.equal(scored?.ring, "core");
});

test("scoring adapts to clock period and cools down shown-unclicked playlists over 7 days", () => {
  seedRadioheadListener(7);
  const { index } = buildEditorialFixture();
  const lateNight = index.playlists[0]!;
  const morning = index.playlists[1]!;

  const morningTs = Date.UTC(2026, 6, 1, 8, 30);
  const nightTs = Date.UTC(2026, 6, 1, 23, 30);

  const morningProfile = buildEditorialProfile(7, null, morningTs, "UTC");
  const nightProfile = buildEditorialProfile(7, null, nightTs, "UTC");

  const morningScoreAtMorning = scoreEditorialEntry(morning, morningProfile, morningTs, 20635)!;
  const nightScoreAtMorning = scoreEditorialEntry(lateNight, morningProfile, morningTs, 20635)!;
  assert.ok(morningScoreAtMorning.score > nightScoreAtMorning.score);

  const morningScoreAtNight = scoreEditorialEntry(morning, nightProfile, nightTs, 20635)!;
  const nightScoreAtNight = scoreEditorialEntry(lateNight, nightProfile, nightTs, 20635)!;
  assert.ok(nightScoreAtNight.score > morningScoreAtNight.score);

  const baseScore = scoreEditorialEntry(lateNight, nightProfile, nightTs, 20635)!.score;
  recordEditorialShown(7, [lateNight.id], nightTs);
  const cooledProfile = buildEditorialProfile(7, null, nightTs + 1000, "UTC");
  const cooledScore = scoreEditorialEntry(lateNight, cooledProfile, nightTs + 1000, 20635)!.score;
  assert.ok(cooledScore < baseScore * 0.4);

  const recoveredProfile = buildEditorialProfile(7, null, nightTs + 8 * 86_400_000, "UTC");
  const recoveredScore = scoreEditorialEntry(
    lateNight,
    recoveredProfile,
    nightTs + 8 * 86_400_000,
    20635,
  )!.score;
  assert.ok(Math.abs(recoveredScore - baseScore) < 0.01);

  recordEditorialOpened(7, lateNight.id, nightTs + 2000);
  recordEditorialPlayed(7, lateNight.id, nightTs + 3000);
  const playedImp = getUserEditorialImpressions(7).get(lateNight.id);
  assert.ok(playedImp && playedImp.lastPlayedAt === nightTs + 3000);
});

test("v2 catalogSearch matches descriptions, regions, moods and channels", async (t) => {
  seedRadioheadListener(7);
  t.onTestFinished(() => dbOps.invalidateDiscoveryCache("user:7"));
  const { index } = buildEditorialFixture();
  stubMetadata({ "/v1/editorial": { body: index } });

  const requireQuery = (text: string) => {
    const q = parseSearchQuery(text);
    assert.ok(q);
    return q;
  };
  const byRegion = await catalogSearch(7, requireQuery("Bristol"), 10);
  assert.equal(byRegion[0]?.id, "scene-bristol-fog");

  const byDesc = await catalogSearch(7, requireQuery("Braindance"), 10);
  assert.equal(byDesc[0]?.id, "label-warp-records");

  const byMood = await catalogSearch(7, requireQuery("nocturnal"), 10);
  assert.ok(byMood.some((p) => p.id === "late-night-indie-drift"));

  const shelf = await getCatalogShelf(7);
  assert.ok(shelf.forYou.length > 0);
  assert.ok(shelf.categories.some((c) => c.id === "channel-indie-alt"));
});

test("artist page membership uses v1/editorial-artists when editorial catalog is present", async () => {
  const { index } = buildEditorialFixture();
  const requests = stubMetadata({
    [`/v1/artist/${RADIOHEAD_MBID}`]: {
      body: {
        id: RADIOHEAD_MBID,
        name: "Radiohead",
        genres: ["Alternative Rock"],
        topTracks: Array.from({ length: 6 }, (_, i) => ({
          recordingId: `77777777-7777-4777-8777-${String(i).padStart(12, "0")}`,
          title: `Radiohead Track ${i + 1}`,
          albumId: ALBUM_1_MBID,
          albumTitle: "OK Computer",
          durationMs: 240_000,
        })),
      },
    },
    "/v1/editorial": { body: index },
    "/v1/editorial-artists/a7": {
      body: {
        artists: {
          [RADIOHEAD_MBID]: {
            "late-night-indie-drift": VERSION,
            "scene-bristol-fog": VERSION,
            "stale-id": "11111111111111111",
          },
        },
      },
    },
  });

  const editions = await getArtistEditions(7, RADIOHEAD_MBID);
  assert.deepEqual(
    editions.map((e) => e.id),
    [`artist-${RADIOHEAD_MBID}`, "late-night-indie-drift", "scene-bristol-fog"],
  );
  assert.ok(!requests.includes("/v1/playlists"));
});

test("on-demand label-<uuid> and upgraded more-like-<artistMbid> build playable playlists", async () => {
  seedPlaylistOwner(db, 7);
  vi.spyOn(playlistOperationQueue, "enqueuePayload").mockResolvedValue({
    queued: true,
    operationId: 1,
  });

  stubMetadata({
    [`/v1/label/${LABEL_MBID}`]: {
      body: {
        id: LABEL_MBID,
        name: "Warp Records",
        releases: [
          {
            id: ALBUM_1_MBID,
            title: "Selected Ambient Works",
            artistId: SIMILAR_ARTIST_MBID,
            artistName: "Aphex Twin",
            secondaryTypes: [],
            cover: null,
          },
          {
            id: COMP_ALBUM_MBID,
            title: "Warp Hits Compilation",
            artistId: SIMILAR_ARTIST_MBID,
            artistName: "Aphex Twin",
            secondaryTypes: ["Compilation"],
            cover: null,
          },
          {
            id: ALBUM_2_MBID,
            title: "Music Has the Right to Children",
            artistId: STRETCH_ARTIST_MBID,
            artistName: "Boards of Canada",
            secondaryTypes: [],
            cover: null,
          },
        ],
      },
    },
    [`/v1/album/${ALBUM_1_MBID}`]: {
      body: {
        id: ALBUM_1_MBID,
        title: "Selected Ambient Works",
        artistId: SIMILAR_ARTIST_MBID,
        artists: [{ id: SIMILAR_ARTIST_MBID, name: "Aphex Twin" }],
        genres: ["Electronic"],
        releases: [
          {
            id: "rel-1",
            tracks: [
              {
                recordingId: "88888888-8888-4888-8888-000000000001",
                title: "Xtal",
                popular: true,
                durationMs: 291_000,
              },
              {
                recordingId: "88888888-8888-4888-8888-000000000002",
                title: "Tha",
                popular: false,
                durationMs: 546_000,
              },
            ],
          },
        ],
      },
    },
    [`/v1/album/${ALBUM_2_MBID}`]: {
      body: {
        id: ALBUM_2_MBID,
        title: "Music Has the Right to Children",
        artistId: STRETCH_ARTIST_MBID,
        artists: [{ id: STRETCH_ARTIST_MBID, name: "Boards of Canada" }],
        genres: ["IDM"],
        releases: [
          {
            id: "rel-2",
            tracks: [
              {
                recordingId: "88888888-8888-4888-8888-000000000003",
                title: "Roygbiv",
                popular: true,
                durationMs: 151_000,
              },
            ],
          },
        ],
      },
    },
    [`/v1/artist/${RADIOHEAD_MBID}`]: {
      body: {
        id: RADIOHEAD_MBID,
        name: "Radiohead",
        genres: ["Alternative Rock"],
        topTracks: [
          {
            recordingId: REC_SEED_MBID,
            title: "Paranoid Android",
            albumId: ALBUM_1_MBID,
            albumTitle: "OK Computer",
            durationMs: 387_000,
          },
        ],
        similar: [{ id: SIMILAR_ARTIST_MBID, name: "Portishead", score: 0.9 }],
      },
    },
    [`/v1/recording/${REC_SEED_MBID}/similar`]: {
      body: {
        tracks: [
          {
            recordingId: "99999999-9999-4999-8999-000000000001",
            title: "Glory Box",
            artistId: SIMILAR_ARTIST_MBID,
            artistName: "Portishead",
            albumId: ALBUM_1_MBID,
            albumTitle: "Dummy",
            durationMs: 306_000,
            cover: null,
            genres: ["trip-hop"],
          },
          {
            recordingId: "99999999-9999-4999-8999-000000000002",
            title: "Karma Police",
            artistId: RADIOHEAD_MBID,
            artistName: "Radiohead",
            albumId: ALBUM_1_MBID,
            albumTitle: "OK Computer",
            durationMs: 264_000,
            cover: null,
            genres: ["alternative-rock"],
          },
        ],
      },
    },
  });

  const labelPlaylist = await getBrowsePlaylist(OWNER, "discovery", `label-${LABEL_MBID}`);
  assert.equal(labelPlaylist.name, "Sound of Warp Records");
  assert.deepEqual(
    labelPlaylist.tracks.map((t) => t.trackName),
    ["Xtal", "Roygbiv"],
  );
  const labelCover = await getBrowseCover(OWNER, "discovery", `label-${LABEL_MBID}`);
  assert.equal(labelCover?.layout, "sleeve");

  const saved = await saveBrowsePlaylist(OWNER, "discovery", `label-${LABEL_MBID}`);
  assert.ok(saved.playlistId);

  const now = Date.now();
  await dbOps.setMetadataResponseAsync(
    `${getMetadataBaseUrl()}/v1/artist/${SIMILAR_ARTIST_MBID}:{}`,
    {
      value: {
        id: SIMILAR_ARTIST_MBID,
        name: "Portishead",
        genres: ["Trip Hop"],
        topTracks: [
          {
            recordingId: "99999999-9999-4999-8999-000000000003",
            title: "Sour Times",
            albumId: ALBUM_1_MBID,
            albumTitle: "Dummy",
            durationMs: 251_000,
          },
        ],
      },
      freshUntil: now + 86_400_000,
      staleUntil: now + 172_800_000,
    },
  );

  const moreLike = await getBrowsePlaylist(OWNER, "discovery", `more-like-${RADIOHEAD_MBID}`);
  assert.equal(moreLike.name, "More Like Radiohead");
  assert.ok(moreLike.tracks.some((t) => t.trackName === "Glory Box"));
  assert.ok(moreLike.tracks.some((t) => t.trackName === "Sour Times"));
  assert.ok(moreLike.tracks.every((t) => t.artistName !== "Radiohead"));
});

test("More Like changes gradually each week and favors artists you haven't played", async () => {
  seedPlaylistOwner(db, 7);
  const artistId = (index: number) => `77777777-7777-4777-8777-${String(index).padStart(12, "0")}`;
  const trackId = (index: number) => `66666666-6666-4666-8666-${String(index).padStart(12, "0")}`;
  const seeds = [1, 2, 3].map((n) => `55555555-5555-4555-8555-${String(n).padStart(12, "0")}`);
  const heard = new Set(Array.from({ length: 30 }, (_, index) => `Related ${index * 2}`));
  stubMetadata({
    [`/v1/artist/${RADIOHEAD_MBID}`]: {
      body: {
        id: RADIOHEAD_MBID,
        name: "Radiohead",
        genres: ["Alternative Rock"],
        topTracks: seeds.map((recordingId) => ({ recordingId, title: recordingId })),
      },
    },
    ...Object.fromEntries(
      seeds.map((seed, list) => [
        `/v1/recording/${seed}/similar`,
        {
          body: {
            tracks: Array.from({ length: 20 }, (_, slot) => ({
              recordingId: trackId(slot * 3 + list),
              title: `Song ${slot * 3 + list}`,
              artistId: artistId(slot * 3 + list),
              artistName: `Related ${slot * 3 + list}`,
              albumId: ALBUM_1_MBID,
              albumTitle: "Album",
              durationMs: 200_000,
              cover: null,
              genres: ["alternative-rock"],
            })),
          },
        },
      ]),
    ),
  });
  const insertPlay = db.prepare(
    "INSERT INTO play_events (user_id, track_id, artist, title, played_at, source, created_at) VALUES (7, ?, ?, 'Song', ?, 'test', 0)",
  );
  for (const name of heard) insertPlay.run(`history:${name}`, name, Date.now() - 1000);

  const week = 7 * 86_400_000;
  const start = Date.now();
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  try {
    const open = async (at: number) => {
      vi.setSystemTime(at);
      const { tracks } = await getBrowsePlaylist(OWNER, "discovery", `more-like-${RADIOHEAD_MBID}`);
      return tracks.map((track) => track.artistName);
    };
    const first = await open(start);
    assert.equal(first.length, 30);
    assert.deepEqual(await open(start), first);
    const unheard = first.filter((name) => !heard.has(name)).length;
    assert.ok(unheard >= 18, `expected mostly unheard artists, got ${unheard}/30`);
    const later = await open(start + week);
    const kept = later.filter((name) => first.includes(name)).length;
    assert.ok(kept < 30 && kept >= 15, `expected a gradual change, kept ${kept}/30`);
  } finally {
    vi.useRealTimers();
  }
});

test("More Like adds For You picks that this artist led to", async () => {
  seedPlaylistOwner(db, 7);
  const artistId = (index: number) => `77777777-7777-4777-8777-${String(index).padStart(12, "0")}`;
  const pick = (index: number, name: string, sourceArtists: string[], tags: string[]) => ({
    id: artistId(index),
    name,
    sourceArtists,
    tags,
    scoreTotal: 100 - index,
  });
  dbOps.updateDiscoveryCache(
    {
      recommendations: [
        pick(1, "Led Here", ["Björk", "Radiohead"], ["alternative rock"]),
        pick(2, "Led Elsewhere", ["Björk", "Beck", "Radiohead"], ["alternative rock"]),
        pick(3, "Other Genre", ["Radiohead"], ["country"]),
        pick(4, "Similar Too", ["Björk"], ["trip hop"]),
      ],
      basedOn: [{ name: "Radiohead", source: "local" }],
    },
    "user:7",
  );
  const requests = stubMetadata({
    [`/v1/artist/${RADIOHEAD_MBID}`]: {
      body: {
        id: RADIOHEAD_MBID,
        name: "Radiohead",
        genres: ["Alternative Rock"],
        topTracks: [{ recordingId: REC_SEED_MBID, title: "Paranoid Android" }],
        similar: [{ id: artistId(4), name: "Similar Too", score: 0.9 }],
      },
    },
    [`/v1/recording/${REC_SEED_MBID}/similar`]: { body: { tracks: [] } },
    ...Object.fromEntries(
      [1, 2, 3, 4].map((index) => [
        `/v1/artist/${artistId(index)}`,
        {
          body: {
            id: artistId(index),
            name: `Artist ${index}`,
            topTracks: [{ recordingId: artistId(index + 100), title: `Song ${index}` }],
          },
        },
      ]),
    ),
  });
  const open = async () => {
    const { tracks } = await getBrowsePlaylist(OWNER, "discovery", `more-like-${RADIOHEAD_MBID}`);
    return tracks.map(({ trackName }) => trackName).sort();
  };
  assert.deepEqual(await open(), ["Song 1", "Song 4"]);
  const first = requests.length;
  assert.deepEqual(await open(), ["Song 1", "Song 4"]);
  assert.deepEqual(
    requests.slice(first).filter((path) => path.startsWith("/v1/artist/")),
    [],
  );
});

test("blocking one artist keeps the playlists they share with others", () => {
  const entry = { sigArtists: [1, 2, 3, 4, 5, 6] } as EditorialEntry;
  assert.equal(isMostlyBlocked(entry, new Set([1])), false);
  assert.equal(isMostlyBlocked(entry, new Set([1, 2, 3, 4])), true);
  assert.equal(isMostlyBlocked({ ...entry, sigArtists: [1] }, new Set([1])), true);
});

test("all 6 editorial cover layouts render valid WebP buffers", async () => {
  const sampleImage = await sharp({
    create: { width: 64, height: 64, channels: 3, background: { r: 90, g: 120, b: 170 } },
  })
    .png()
    .toBuffer();

  for (const layout of ["duotone", "sleeve", "archive", "poster", "portrait", "cover"] as const) {
    const out = await renderPlaylistCover({
      title: `Test ${layout}`,
      imageBuffer: sampleImage,
      layout,
      color: 2,
    });
    assert.ok(out.byteLength > 100, `layout ${layout} returned empty image`);
    assert.equal(out.subarray(0, 4).toString("ascii"), "RIFF");
    assert.equal(out.subarray(8, 12).toString("ascii"), "WEBP");
  }
});
