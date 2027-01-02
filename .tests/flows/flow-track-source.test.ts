import { afterEach, beforeEach, test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import {
  FlowTrackSource,
  type LastRunTrack,
} from "../../backend/services/flows/flowTrackSource.ts";
import { seededRandom } from "../../lib/shuffle.ts";
import { favoriteSongKey } from "../../backend/services/flows/favoriteTracks.ts";

type DeezerArtist = {
  id: number;
  name: string;
  albums: { id: number; title: string; release_date: string; record_type?: string }[];
  albumTracks?: Record<number, { id: number; title: string; rank: number; duration: number }[]>;
};

const deezerArtists = new Map<string, DeezerArtist>();

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

const respond = (url: URL) => {
  if (url.pathname === "/search/artist") {
    const artist = deezerArtists.get(url.searchParams.get("q") ?? "");
    return json({ data: artist ? [{ id: artist.id, name: artist.name }] : [] });
  }
  const artist = [...deezerArtists.values()].find(
    (entry) => url.pathname === `/artist/${entry.id}/albums`,
  );
  if (artist) {
    return json({
      data: artist.albums.map((album) => ({ record_type: "album", ...album })),
    });
  }
  const albumId = Number(url.pathname.match(/^\/album\/(\d+)\/tracks$/)?.[1]);
  const tracks = [...deezerArtists.values()].find((entry) => entry.albumTracks?.[albumId])
    ?.albumTracks?.[albumId];
  return json(tracks ? { data: tracks } : { error: { code: 800 } });
};

beforeEach(() => {
  deezerArtists.clear();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setTimerTickMode("nextTimerAsync");
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
    respond(new URL(String(input))),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const candidate = (source: FlowTrackSource, artistName: string) => {
  const track = source._buildTrackEntry({ artistName, trackName: `${artistName} Song` });
  assert.ok(track);
  return track;
};

const topTrack = (
  name: string,
  albumName: string,
  options: { albumMbid?: string | null; mbid?: string | null; popularity?: number } = {},
): Awaited<ReturnType<FlowTrackSource["_getArtistTopTrackList"]>>[number] => ({
  name,
  albumName,
  albumMbid: options.albumMbid,
  mbid: options.mbid ?? null,
  durationMs: null,
  popularity: options.popularity ?? 0,
});

type MetadataTrack = Awaited<ReturnType<FlowTrackSource["_getMetadataAlbumTrackList"]>>[number];

const metadataTrack = (
  title: string,
  options: { popular?: boolean; recordingId?: string } = {},
): MetadataTrack => ({
  id: `${title}-id`,
  recordingId: options.recordingId ?? `${title}-recording`,
  oldRecordingIds: [],
  title,
  trackNumber: 1,
  trackPosition: 1,
  mediumNumber: 1,
  durationMs: 180000,
  artistId: null,
  releaseMbid: null,
  discTitle: null,
  ...(options.popular && { popular: true }),
});

const yearRelease = (
  title: string,
  albumMbid: string,
  year: number,
  options: { listeners?: number; type?: string; secondaryTypes?: string[] } = {},
) => ({
  albumMbid,
  deezerId: null,
  title,
  year,
  listeners: options.listeners ?? 0,
  type: options.type ?? "Album",
  secondaryTypes: options.secondaryTypes ?? [],
});

const useMetadataYearReleases = (
  source: FlowTrackSource,
  releases: ReturnType<typeof yearRelease>[],
  topTracks: Awaited<ReturnType<FlowTrackSource["_getArtistTopTrackList"]>>,
  tracks: Record<string, MetadataTrack[]>,
) => {
  source._collectYearReleases = async () => releases;
  source._getArtistTopTrackList = async () => topTracks;
  source._getMetadataAlbumTrackList = async (albumMbid) => tracks[albumMbid] ?? [];
};

const years = (source: FlowTrackSource, yearFrom: number, yearTo: number) => ({
  ...source._buildFilters({}, new Set()),
  yearFrom,
  yearTo,
});

test("fills a Flow in candidate order without waiting for unused lookups", async () => {
  const source = new FlowTrackSource();
  const trailing = Promise.withResolvers<null>();
  const first = Promise.withResolvers<{ trackName: string; albumName: null }>();
  let completed: string[] | undefined;
  const plan = source
    ._harvestArtists(
      ["First", "Second", "Unused"].map((name) => ({ name, reason: "Focus" })),
      2,
      {
        filters: source._buildFilters({}, new Set()),
        excludeArtistKeys: new Set(),
        pick: async (_artist, name) => {
          if (name === "First") return first.promise;
          if (name === "Unused") return trailing.promise;
          return { trackName: "Second song", albumName: null };
        },
      },
    )
    .then((tracks) => {
      completed = tracks.map(({ artistName }) => artistName);
    });
  try {
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(completed, undefined);
    first.resolve({ trackName: "First song", albumName: null });
    await vi.advanceTimersByTimeAsync(0);
    assert.deepEqual(completed, ["First", "Second"]);
  } finally {
    first.resolve({ trackName: "First song", albumName: null });
    trailing.resolve(null);
    await plan;
  }
});

test("year range matching accepts bounds and rejects unknown years when set", () => {
  const source = new FlowTrackSource();
  assert.equal(source._matchesYearRange("1985", null, null), true);
  assert.equal(source._matchesYearRange("1985", 1980, 1989), true);
  assert.equal(source._matchesYearRange("1979", 1980, 1989), false);
  assert.equal(source._matchesYearRange("1990", 1980, 1989), false);
  assert.equal(source._matchesYearRange("2024", 2020, null), true);
  assert.equal(source._matchesYearRange("2019", 2020, null), false);
  assert.equal(source._matchesYearRange(null, 2020, 2026), false);
  assert.equal(source._matchesYearRange(null, null, 2000), false);
  assert.equal(source._matchesYearRange(null, null, null), true);
});

test("a plan fills each source's share, then backfills without repeating an artist", () => {
  const source = new FlowTrackSource();
  const plan = source._assembleFlowPlan({
    candidateMap: {
      discover: [candidate(source, "Shared"), candidate(source, "Discover")],
      mix: [candidate(source, "Shared")],
      trending: [],
      focus: [],
      newReleases: [],
      favorites: [],
    },
    excludeArtistKeys: new Set(),
    targetSize: 3,
    sourceTargets: { discover: 1, mix: 1, trending: 1, focus: 0, newReleases: 0, favorites: 0 },
  });
  assert.deepEqual(
    plan.primaryTracks.map((track) => track.artistName),
    ["Shared", "Discover"],
  );
});

test("a short flow backfills with every source's new artists before last run's", () => {
  const source = new FlowTrackSource();
  const plan = source._assembleFlowPlan({
    candidateMap: {
      discover: [],
      mix: [candidate(source, "Library Fresh")],
      trending: [],
      focus: [candidate(source, "Focus Fresh"), candidate(source, "Focus Again")],
      newReleases: [],
      favorites: [],
    },
    excludeArtistKeys: new Set(),
    lastRunArtistKeys: new Set(["name:focus again"]),
    targetSize: 2,
    sourceTargets: { discover: 0, mix: 0, trending: 0, focus: 1, newReleases: 1, favorites: 0 },
  });
  assert.deepEqual(
    plan.primaryTracks.map((track) => track.artistName),
    ["Focus Fresh", "Library Fresh"],
  );
});

test("a source can fill the whole flow when another source comes up empty", async () => {
  const source = new FlowTrackSource();
  source._getLibraryArtistKeySet = async () => new Set<string>();
  source.getMixTracks = async () => [];
  source.getDiscoverTracks = async (limit) =>
    Array.from({ length: Math.min(limit, 40) }, (_, index) => candidate(source, `Artist ${index}`));

  const plan = await source.buildFlowRunPlan({ size: 30, mix: { discover: 1, mix: 29 } });

  assert.equal(plan.primaryTracks.length, 30);
});

type PlanTrack = ReturnType<typeof candidate> & { libraryFile?: object };
type Pools = Partial<Record<keyof typeof SOURCE_METHODS, PlanTrack[] | Error>>;

const SOURCE_METHODS = {
  discover: "getDiscoverTracks",
  mix: "getMixTracks",
  trending: "getTrendingTracks",
  focus: "getFocusTracks",
  newReleases: "getNewReleaseTracks",
  favorites: "getFavoriteTracks",
} as const;

const song = (artistName: string, trackName: string, artistMbid: string | null = null) => {
  const track = new FlowTrackSource()._buildTrackEntry({ artistName, trackName, artistMbid });
  assert.ok(track);
  return track;
};

const favorite = (artistName: string, trackName: string, artistMbid: string | null = null) => ({
  ...song(artistName, trackName, artistMbid),
  libraryFile: { path: `/music/${artistName}/${trackName}.flac`, readOnly: false },
});

const songs = (prefix: string, count: number): PlanTrack[] =>
  Array.from({ length: count }, (_, index) =>
    (prefix === "Fav" ? favorite : song)(`${prefix} ${index}`, `${prefix} Song ${index}`),
  );

async function stubbedPlan(
  flow: Parameters<FlowTrackSource["buildFlowRunPlan"]>[0],
  pools: Pools,
  lastRun: Parameters<FlowTrackSource["buildFlowRunPlan"]>[1] = [],
) {
  const source = new FlowTrackSource();
  source._getLibraryArtistKeySet = async () => new Set<string>();
  const asked: Record<string, number[]> = {};
  const contexts: Record<string, { lastRunSongKeys?: ReadonlySet<string> }> = {};
  for (const [name, method] of Object.entries(SOURCE_METHODS)) {
    Object.assign(source, {
      [method]: async (limit: number, context: { lastRunSongKeys?: ReadonlySet<string> }) => {
        (asked[name] ??= []).push(limit);
        contexts[name] = context;
        const pool = pools[name as keyof typeof SOURCE_METHODS] ?? [];
        if (pool instanceof Error) throw pool;
        return pool;
      },
    });
  }
  const tracks: PlanTrack[] = (await source.buildFlowRunPlan(flow, lastRun)).primaryTracks;
  return { tracks, asked, contexts };
}

const runs = (names: string[]) =>
  names
    .reduce<[string, number][]>((out, name) => {
      const last = out.at(-1);
      if (last?.[0] === name) last[1] += 1;
      else out.push([name, 1]);
      return out;
    }, [])
    .map(([name, count]) => (count > 1 ? `${name}×${count}` : name))
    .join(" ");

test("Favorites takes exactly its share, the other selected sources fill its gap, and an unselected source is never asked", async () => {
  const nineToOne = (size: number) => ({ size, mix: { favorites: 9, discover: 1 } });
  const noRecommendations = new Error("No discovery recommendations available.");
  const rows: [Parameters<typeof stubbedPlan>[0], Pools, string][] = [
    [
      nineToOne(40),
      { favorites: songs("Fav", 36), discover: songs("Disc", 10) },
      "Fav×5 Disc Fav×9 Disc Fav×9 Disc Fav×9 Disc Fav×4 | asked discover,favorites | 36",
    ],
    [
      nineToOne(40),
      { favorites: songs("Fav", 30), discover: songs("Disc", 12) },
      "Disc×10 Fav×30 | asked discover,favorites | 36",
    ],
    [
      nineToOne(10),
      { favorites: songs("Fav", 12), discover: noRecommendations },
      "Fav×9 | asked discover,favorites | 9",
    ],
    [
      { size: 10, mix: { favorites: 1 } },
      { favorites: songs("Fav", 5), discover: songs("Disc", 10) },
      "Fav×5 | asked favorites | 10",
    ],
    [
      { size: 6 },
      { discover: songs("Disc", 3), mix: songs("Lib", 3), trending: songs("Trend", 3) },
      "Lib×2 Disc×2 Trend×2 | asked discover,mix,trending | -",
    ],
  ];
  for (const [index, [flow, pools, expected]] of rows.entries()) {
    const { tracks, asked } = await stubbedPlan(flow, pools);
    const names = tracks.map((track) => track.artistName.split(" ")[0] ?? "");
    const order = index === 0 || index === 4 ? names : [...names].sort();
    const askedFavorites = asked.favorites?.join(",") ?? "-";
    assert.equal(
      `${runs(order)} | asked ${Object.keys(asked).sort()} | ${askedFavorites}`,
      expected,
    );
  }

  const lastRun = [{ artistName: "Old Band", trackName: "Old Song" }];
  const { contexts } = await stubbedPlan({ size: 10, mix: { favorites: 1 } }, {}, lastRun);
  assert.deepEqual(
    [...(contexts.favorites?.lastRunSongKeys ?? [])],
    [favoriteSongKey("Old Band", "Old Song")],
  );
});

test("another source fills its exact share beside Favorites, sharing its artists but never its songs", async () => {
  const mbid = "77777777-7777-4777-8777-777777777777";
  const bands = Array.from({ length: 50 }, (_, index) => `Band ${index}`);
  const favorites = [
    favorite("Name Band", "Hit One"),
    favorite("Mbid Band", "Hit Two", mbid),
    favorite("Remaster Band", "Hit Three"),
  ];
  const sameSongs = [
    song("name band", "Hit One"),
    song("Renamed Band", "Hit Two", mbid),
    song("Remaster Band", "Hit Three - 2011 Remaster"),
  ];
  const otherSongs = [
    song("Name Band", "Other One"),
    song("Mbid Band", "Other Two", mbid),
    song("Remaster Band", "Other Three"),
  ];
  const rows: [Parameters<typeof stubbedPlan>[0], Pools, string][] = [
    [
      { size: 100, mix: { favorites: 1, newReleases: 1 } },
      {
        favorites: bands.map((band) => favorite(band, "Old Song")),
        newReleases: [0, 1, 2].flatMap((n) =>
          bands.map((band, index) => song(band, `New ${n * 50 + index}`)),
        ),
      },
      "50 + 50 artists: New×50",
    ],
    [
      { size: 6, mix: { favorites: 1, newReleases: 1 } },
      { favorites, newReleases: [...sameSongs, ...otherSongs] },
      "3 + 3 artists: Other One Other Three Other Two",
    ],
    [
      { size: 6, mix: { favorites: 3, discover: 2, mix: 1 } },
      { favorites, mix: [song("Lib Band", "Lib Song"), ...sameSongs, ...otherSongs] },
      "3 + 3 artists: Lib Song Other One Other Two",
    ],
  ];
  for (const [flow, pools, expected] of rows) {
    const { tracks } = await stubbedPlan(flow, pools);
    const fresh = tracks.filter((track) => !("libraryFile" in track));
    const artists = new Set(fresh.map((track) => track.artistName)).size;
    const titles = fresh.map((track) => track.trackName.replace(/ \d+$/, "")).sort();
    assert.equal(`${tracks.length - fresh.length} + ${artists} artists: ${runs(titles)}`, expected);
  }
});

test("Library can fill a large flow on its own", async () => {
  const source = new FlowTrackSource();
  source._getLibraryArtists = () =>
    Array.from({ length: 120 }, (_, index) => ({ id: index + 1, name: `Owned ${index}` }));
  source._getLibraryOwnership = async () => ({ ownedTitles: new Set(), ownedAlbums: new Set() });
  source._pickTrack = async (name) => ({ trackName: `${name} Song` });

  const tracks = await source.getMixTracks(100);

  assert.equal(tracks.length, 100);
});

test("a flow run puts the last run's artists at the back of the line, except Trending", async () => {
  const againMbid = "44444444-4444-4444-8444-444444444444";
  const source = new FlowTrackSource();
  source._getLibraryArtistKeySet = async () => new Set<string>();
  source._getRecommendations = () => [
    { name: "Discover Again", matchPercent: 90 },
    { name: "Discover Fresh", matchPercent: 80 },
  ];
  source._getLibraryArtists = () => [
    { id: 1, name: "Owned Again", artistMbid: againMbid },
    { id: 2, name: "Owned Fresh" },
  ];
  source._getLibraryOwnership = async () => ({ ownedTitles: new Set(), ownedAlbums: new Set() });
  source._getSimilarArtists = async () =>
    [
      { name: "Similar Again", mbid: "55555555-5555-4555-8555-555555555555" },
      { name: "Similar Fresh", mbid: null },
    ].map((artist) => ({ ...artist, match: 1, image: null }));
  source._getTrendingChart = async () => [
    { artistName: "Chart Again", trackName: "Hit", albumName: null, durationMs: null },
    { artistName: "Chart Fresh", trackName: "Hit", albumName: null, durationMs: null },
  ];
  source._pickTrack = async (name) => ({ trackName: `${name} Song` });
  const lastRunArtists = [
    { artistName: "Discover Again" },
    { artistName: "Renamed In Library", artistMbid: againMbid },
    { id: "66666666-6666-4666-8666-666666666666", artistName: "Similar Again", artistMbid: null },
    { artistName: "Chart Again" },
    { artistName: "Seed" },
  ];
  const plan = (size: number) =>
    source.buildFlowRunPlan(
      {
        size,
        relatedArtists: ["Seed"],
        mix: { discover: 1, mix: 1, focus: 1, trending: 1 },
      },
      lastRunArtists,
    );
  const artists = async (size: number) =>
    (await plan(size)).primaryTracks.map((track) => track.artistName).sort();

  assert.deepEqual(await artists(4), [
    "Chart Again",
    "Discover Fresh",
    "Owned Fresh",
    "Similar Fresh",
  ]);
  assert.deepEqual(await artists(8), [
    "Chart Again",
    "Chart Fresh",
    "Discover Again",
    "Discover Fresh",
    "Owned Again",
    "Owned Fresh",
    "Seed",
    "Similar Fresh",
  ]);
});

test("a year range picks a popular track from a release first out in that range", async () => {
  deezerArtists.set("Year Band", {
    id: 101,
    name: "Year Band",
    albums: [
      { id: 1011, title: "Old Album", release_date: "2019-05-01" },
      { id: 1012, title: "Old Album (Remastered)", release_date: "2025-02-01" },
      { id: 1013, title: "New Album", release_date: "2025-09-01" },
    ],
  });
  const source = new FlowTrackSource();
  source._getArtistTopTrackList = async () => [
    topTrack("Old Hit", "Old Album (Remastered)"),
    topTrack("New Hit", "New Album"),
  ];

  const pick = await source._pickTrackInYears("Year Band", years(source, 2025, 2026), false);

  assert.equal(pick?.trackName, "New Hit");
  assert.equal(pick?.releaseYear, "2025");
});

test("a year range falls back to the best track of an in-range release", async () => {
  deezerArtists.set("Deep Band", {
    id: 102,
    name: "Deep Band",
    albums: [
      { id: 1021, title: "Classic", release_date: "2001-01-01" },
      { id: 1022, title: "Comeback", release_date: "2026-03-01" },
    ],
    albumTracks: {
      1022: [
        { id: 1, title: "Intro", rank: 10, duration: 60 },
        { id: 2, title: "Single", rank: 900, duration: 200 },
        { id: 3, title: "Outro", rank: 40, duration: 90 },
      ],
    },
  });
  const source = new FlowTrackSource();
  source._getArtistTopTrackList = async () => [topTrack("Classic Hit", "Classic")];

  const pick = await source._pickTrackInYears("Deep Band", years(source, 2025, 2026), false);

  assert.equal(pick?.trackName, "Single");
  assert.equal(pick?.albumName, "Comeback");
  assert.equal(pick?.durationMs, 200000);
});

test("a Deezer fallback checks top-track titles before its rank order", async () => {
  deezerArtists.set("Deezer Band", {
    id: 110,
    name: "Deezer Band",
    albums: [{ id: 1101, title: "In Range", release_date: "1985-01-01" }],
    albumTracks: {
      1101: [
        { id: 1, title: "Known Song", rank: 10, duration: 180 },
        { id: 2, title: "Highest Rank", rank: 900, duration: 200 },
      ],
    },
  });
  const source = new FlowTrackSource();
  source._getArtistTopTrackList = async () => [topTrack("Known Song", "Out of Range Compilation")];

  const pick = await source._pickTrackInYears("Deezer Band", years(source, 1980, 1989), false);

  assert.equal(pick?.trackName, "Known Song");
});

test("year fallback finds a top track listed on an out-of-range compilation", async () => {
  const source = new FlowTrackSource();
  useMetadataYearReleases(
    source,
    [
      yearRelease("Out of Range Compilation", "compilation-id", 1978, {
        type: "Compilation",
      }),
      yearRelease("In Range Album", "album-id", 1985),
    ],
    [
      topTrack("Original Song", "Out of Range Compilation", {
        albumMbid: "compilation-id",
        mbid: "recording-id",
      }),
    ],
    { "album-id": [metadataTrack("Different Album Title", { recordingId: "recording-id" })] },
  );

  const pick = await source._pickTrackInYears("Band", years(source, 1980, 1989), false);

  assert.deepEqual([pick?.trackName, pick?.albumName], ["Different Album Title", "In Range Album"]);
});

test("a top track on another in-range release beats a popular fallback track", async () => {
  const source = new FlowTrackSource();
  useMetadataYearReleases(
    source,
    [
      yearRelease("Popular Album", "popular-id", 1984, { listeners: 10000 }),
      yearRelease("Top Track Album", "top-id", 1985, { listeners: 10 }),
    ],
    [topTrack("Known Song", "Out of Range Compilation")],
    {
      "popular-id": [metadataTrack("Popular Song", { popular: true })],
      "top-id": [metadataTrack("Known Song")],
    },
  );
  const random = vi.spyOn(Math, "random").mockReturnValue(0.99);

  const pick = await source._pickTrackInYears("Band", years(source, 1980, 1989), false);

  random.mockRestore();
  assert.deepEqual([pick?.trackName, pick?.albumName], ["Known Song", "Top Track Album"]);
});

test("a popular album track beats an otherwise unranked fallback track", async () => {
  const source = new FlowTrackSource();
  useMetadataYearReleases(
    source,
    [
      yearRelease("Ordinary Album", "ordinary-id", 1984, { listeners: 10000 }),
      yearRelease("Popular Album", "popular-id", 1985, { listeners: 10 }),
    ],
    [topTrack("Song from a Compilation", "Out of Range Compilation")],
    {
      "ordinary-id": [metadataTrack("Ordinary Song")],
      "popular-id": [metadataTrack("Popular Song", { popular: true })],
    },
  );
  const random = vi.spyOn(Math, "random").mockReturnValue(0.99);

  const pick = await source._pickTrackInYears("Band", years(source, 1980, 1989), false);

  random.mockRestore();
  assert.deepEqual([pick?.trackName, pick?.albumName], ["Popular Song", "Popular Album"]);
});

test("a studio album beats live albums and compilations in year fallback", async () => {
  const source = new FlowTrackSource();
  useMetadataYearReleases(
    source,
    [
      yearRelease("Live Album", "live-id", 1984, { listeners: 10000, secondaryTypes: ["Live"] }),
      yearRelease("Compilation", "compilation-id", 1985, {
        listeners: 50000,
        type: "Compilation",
      }),
      yearRelease("Studio Album", "studio-id", 1986, { listeners: 10 }),
      yearRelease("Listener Favorite Studio", "listener-favorite-id", 1987, { listeners: 500 }),
    ],
    [topTrack("Unmatched Song", "Out of Range Compilation")],
    {
      "live-id": [metadataTrack("Live Cut")],
      "compilation-id": [metadataTrack("Compilation Cut")],
      "studio-id": [metadataTrack("Studio Cut")],
      "listener-favorite-id": [metadataTrack("Listener Favorite Cut")],
    },
  );
  const random = vi.spyOn(Math, "random").mockReturnValue(0.99);

  const pick = await source._pickTrackInYears("Band", years(source, 1980, 1989), false);

  random.mockRestore();
  assert.deepEqual(
    [pick?.trackName, pick?.albumName],
    ["Listener Favorite Cut", "Listener Favorite Studio"],
  );
});

test("an empty release moves on to the next release", async () => {
  const source = new FlowTrackSource();
  useMetadataYearReleases(
    source,
    [
      yearRelease("Empty Album", "empty-id", 1984, { listeners: 10000 }),
      yearRelease("Playable Album", "playable-id", 1985, { listeners: 100 }),
    ],
    [topTrack("Unmatched Song", "Out of Range Compilation")],
    { "playable-id": [metadataTrack("Playable Cut")] },
  );
  const random = vi.spyOn(Math, "random").mockReturnValue(0.99);

  const pick = await source._pickTrackInYears("Band", years(source, 1980, 1989), false);

  random.mockRestore();
  assert.deepEqual([pick?.trackName, pick?.albumName], ["Playable Cut", "Playable Album"]);
});

test("Deeper cuts keeps random fallback tracks", async () => {
  const source = new FlowTrackSource();
  useMetadataYearReleases(
    source,
    [yearRelease("Deep Album", "deep-id", 1985)],
    [topTrack("Popular Song", "Out of Range Compilation")],
    {
      "deep-id": [metadataTrack("Popular Song", { popular: true }), metadataTrack("Deep Cut")],
    },
  );
  const random = vi.spyOn(Math, "random");

  random.mockReturnValue(0);
  const first = await source._pickTrackInYears("Band", years(source, 1980, 1989), true);
  random.mockReturnValue(0.99);
  const second = await source._pickTrackInYears("Band", years(source, 1980, 1989), true);

  random.mockRestore();
  assert.notEqual(first?.trackName, second?.trackName);
});

test("a year range reads artist releases and album tracks from data.aurral.org when an MBID is known", async () => {
  const artistMbid = "11111111-1111-4111-8111-111111111111";
  const albumMbid = "22222222-2222-4222-8222-222222222222";
  const recordingMbid = "33333333-3333-4333-8333-333333333333";
  const hosts: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    hosts.push(url.hostname);
    if (url.hostname === "data.aurral.org" && url.pathname === `/v1/artist/${artistMbid}`) {
      return json({
        id: artistMbid,
        name: "Metadata Band",
        albums: [
          { id: "old-album", title: "Old Record", type: "Album", firstReleaseDate: "2018-04-01" },
          { id: albumMbid, title: "Comeback LP", type: "Album", firstReleaseDate: "2025-08-15" },
        ],
        topTracks: [],
      });
    }
    if (url.hostname === "data.aurral.org" && url.pathname === `/v1/album/${albumMbid}`) {
      return json({
        id: albumMbid,
        title: "Comeback LP",
        releases: [
          {
            id: "rel-1",
            status: "Official",
            tracks: [
              {
                id: "t-1",
                recordingId: recordingMbid,
                title: "Fresh Cut",
                trackPosition: 1,
                mediumNumber: 1,
                durationMs: 215000,
              },
            ],
          },
        ],
      });
    }
    return json({ error: "unexpected" });
  });
  const source = new FlowTrackSource();
  source._getArtistTopTrackList = async () => [topTrack("Old Hit", "Old Record")];

  const pick = await source._pickTrackInYears(
    "Metadata Band",
    years(source, 2025, 2026),
    false,
    null,
    artistMbid,
  );

  assert.deepEqual(pick, {
    trackName: "Fresh Cut",
    albumName: "Comeback LP",
    albumMbid,
    trackMbid: recordingMbid,
    durationMs: 215000,
    releaseYear: "2025",
  });
  assert.deepEqual([...new Set(hosts)], ["data.aurral.org"]);
});

test("tags filter trending artists and match spelling variants", async () => {
  const source = new FlowTrackSource();
  const chartTrack = (artistName: string) => ({
    artistName,
    trackName: `${artistName} Song`,
    albumName: null,
    durationMs: null,
  });
  source._getTrendingChart = async () => [chartTrack("Pop Star"), chartTrack("Rapper")];
  source._getArtistTopTagLists = async (artists) =>
    artists.map((artist) => (artist.name === "Rapper" ? ["Hip-Hop"] : ["pop"]));

  const tracks = await source.getTrendingTracks(2, {
    filters: source._buildFilters({ tags: ["hip hop"] }, new Set()),
  });

  assert.deepEqual(
    tracks.map((track) => [track.artistName, track.reason]),
    [["Rapper", "Trending this week"]],
  );
});

test("trending picks keep the chart's track length, with and without a year range", async () => {
  const source = new FlowTrackSource();
  source._getTrendingChart = async () => [
    { artistName: "Chart Act", trackName: "Hit", albumName: "Debut", durationMs: 201000 },
  ];
  source._releasesInYears = async () => [
    {
      albumMbid: null,
      deezerId: null,
      title: "Debut",
      year: 2026,
      listeners: null,
      type: null,
      secondaryTypes: [],
    },
  ];

  const plain = await source.getTrendingTracks(1);
  const inYears = await source.getTrendingTracks(1, { filters: years(source, 2025, 2026) });

  assert.deepEqual(
    [...plain, ...inYears].map((track) => track.durationMs),
    [201000, 201000],
  );
});

test("excluded tags drop matching artists from Library and match spelling variants", async () => {
  const source = new FlowTrackSource();
  source._getLibraryArtists = () => [
    { id: 1, name: "Carol Singer" },
    { id: 2, name: "Rapper" },
  ];
  source._getLibraryOwnership = async () => ({ ownedTitles: new Set(), ownedAlbums: new Set() });
  source._pickTrack = async (name) => ({ trackName: `${name} Song` });
  source._getArtistTopTagLists = async (artists) =>
    artists.map((artist) =>
      artist.name === "Carol Singer" ? ["pop", "Singer/Songwriter"] : ["rap"],
    );

  const tracks = await source.getMixTracks(2, {
    filters: source._buildFilters({ excludeTags: ["singer-songwriter"] }, new Set()),
  });

  assert.deepEqual(
    tracks.map((track) => track.artistName),
    ["Rapper"],
  );
});

test("discover says why it picked an artist", async () => {
  const source = new FlowTrackSource();
  source._getRecommendations = () => [
    { name: "First", matchPercent: 90, supportingSeeds: [{ artistName: "Seed One" }] },
    { name: "Second", matchPercent: 80, sourceArtists: ["Seed Two"] },
    { name: "Third", matchPercent: 70 },
  ];
  source._getArtistTopTrackList = async (name) => [topTrack(`${name} Song`, `${name} Album`)];

  const tracks = await source.getDiscoverTracks(3);

  assert.deepEqual(tracks.map((track) => [track.artistName, track.reason]).sort(), [
    ["First", "Similar to Seed One"],
    ["Second", "Similar to Seed Two"],
    ["Third", "Recommended for you"],
  ]);
});

test("discover leans to the best recommendations and still reaches further down", async () => {
  vi.spyOn(Math, "random").mockImplementation(seededRandom("discover"));
  const source = new FlowTrackSource();
  source._getRecommendations = () =>
    Array.from({ length: 400 }, (_, place) => ({ name: `Artist ${place}`, matchPercent: 90 }));
  source._pickTrack = async (name) => ({ trackName: `${name} Song` });

  const places = (await source.getDiscoverTracks(30)).map((track) =>
    Number(track.artistName.slice("Artist ".length)),
  );

  assert.ok(places.filter((place) => place < 60).length >= 20, String(places));
  assert.ok(
    places.some((place) => place >= 60),
    String(places),
  );
});

test("a flow leads with an artist's best-known songs and skips the last run's", async () => {
  vi.spyOn(Math, "random").mockImplementation(seededRandom("songs"));
  const source = new FlowTrackSource();
  source._getLibraryArtistKeySet = async () => new Set<string>();
  source._getRecommendations = () =>
    Array.from({ length: 100 }, (_, place) => ({ name: `Artist ${place}`, matchPercent: 90 }));
  source._getArtistTopTrackList = async () =>
    Array.from({ length: 20 }, (_, place) => topTrack(`Song ${place + 1}`, `Album ${place + 1}`));
  const titles = async (lastRun: LastRunTrack[] = []) => {
    const { primaryTracks } = await source.buildFlowRunPlan(
      { size: 100, mix: { discover: 100 } },
      lastRun,
    );
    return Map.groupBy(primaryTracks, (track) => track.trackName);
  };

  const first = await titles();
  const hits = Array.from({ length: 100 }, (_, place) => ({
    artistName: `Artist ${place}`,
    trackName: "Song 1",
  }));
  const second = await titles(hits);

  assert.ok((first.get("Song 1")?.length ?? 0) >= 35);
  assert.ok(first.size > 5);
  assert.equal(second.has("Song 1"), false);
  assert.ok((second.get("Song 2")?.length ?? 0) >= 35);
});

test("a flow picks the song by an artist that suits someone, unless deeper cuts are on", async () => {
  const source = new FlowTrackSource();
  source._getArtistTopTrackList = async () =>
    Array.from({ length: 12 }, (_, place) => ({
      ...topTrack(`Song ${place}`, "Album"),
      mbid: `recording-${place}`,
    }));
  const songFit = (id?: string | null) => (id === "recording-4" ? 5 : 0);
  const pick = (deepDive: boolean) =>
    source._pickTrack("Artist", source._buildFilters({}, new Set()), deepDive, null, null, {
      heardSongKeys: new Set(),
      songFit,
    });

  assert.equal((await pick(false))?.trackName, "Song 4");
  assert.match((await pick(true))?.trackName ?? "", /^Song (9|10|11)$/);
});

test("a song heard lately is still picked when the Library owns the artist's other albums", async () => {
  const source = new FlowTrackSource();
  source._getArtistTopTrackList = async () => [
    topTrack("Heard", "Missing Album"),
    topTrack("Unheard", "Owned Album"),
  ];

  const pick = await source._pickTrack(
    "Artist",
    source._buildFilters({}, new Set()),
    false,
    { ownedTitles: new Set(), ownedAlbums: new Set(["owned album"]) },
    null,
    { heardSongKeys: new Set([favoriteSongKey("Artist", "Heard")]), songFit: null },
  );

  assert.equal(pick?.trackName, "Heard");
});

test("trending puts the chart's best fits for someone first", async () => {
  const source = new FlowTrackSource();
  source._getTrendingChart = async () =>
    Array.from({ length: 60 }, (_, place) => ({
      artistName: `Chart ${place}`,
      trackName: "Hit",
      albumName: null,
      durationMs: null,
    }));
  source._getRecommendations = () => [
    { name: "Chart 50", matchPercent: 90 },
    { name: "Elsewhere", matchPercent: 80 },
  ];

  const tracks = await source.getTrendingTracks(3);

  assert.deepEqual(
    tracks.map((track) => track.artistName),
    ["Chart 50", "Chart 0", "Chart 1"],
  );
});

test("discover filters by an artist's own tags, not tags borrowed from its seeds", async () => {
  const source = new FlowTrackSource();
  const looked: (string | null | undefined)[] = [];
  source._getRecommendations = () => [
    {
      name: "Pop Act",
      matchPercent: 90,
      tags: ["hip hop"],
      candidateTagsHydrated: true,
      tagSource: "inherited",
    },
    {
      name: "Rapper",
      matchPercent: 80,
      tags: ["Hip-Hop"],
      candidateTagsHydrated: true,
      tagSource: "artist",
    },
  ];
  source._getArtistTopTagLists = async (artists) => {
    looked.push(...artists.map((artist) => artist.name));
    return artists.map(() => ["pop"]);
  };
  source._getArtistTopTrackList = async (name) => [topTrack(`${name} Song`, `${name} Album`)];

  const tracks = await source.getDiscoverTracks(2, {
    filters: source._buildFilters({ tags: ["hip hop"] }, new Set()),
  });

  assert.deepEqual(looked, ["Pop Act"]);
  assert.deepEqual(
    tracks.map((track) => track.artistName),
    ["Rapper"],
  );
});

test("discover skips an artist whose own tags include a blocked genre", async () => {
  const source = new FlowTrackSource();
  source._getRecommendations = () => [
    {
      name: "Country Rapper",
      matchPercent: 90,
      tags: ["country", "rap"],
      candidateTagsHydrated: true,
    },
    { name: "Rapper", matchPercent: 80, tags: ["rap"], candidateTagsHydrated: true },
  ];
  source._getArtistTopTrackList = async (name) => [topTrack(`${name} Song`, `${name} Album`)];

  const tracks = await source.getDiscoverTracks(2, {
    filters: source._buildFilters({ tags: ["rap"] }, new Set()),
    blockedTags: new Set(["country"]),
  });

  assert.deepEqual(
    tracks.map((track) => track.artistName),
    ["Rapper"],
  );
});

test("a flow whose every tag is blocked does not fall back to unfiltered picks", async () => {
  const source = new FlowTrackSource();
  const blockedTags = new Set(["rap"]);
  source._getRecommendations = () => [
    { name: "Pop Act", matchPercent: 90, tags: ["pop"], candidateTagsHydrated: true },
    { name: "Rapper", matchPercent: 80, tags: ["rap"], candidateTagsHydrated: true },
  ];
  source._getArtistTopTrackList = async (name) => [topTrack(`${name} Song`, `${name} Album`)];

  const tracks = await source.getDiscoverTracks(2, {
    filters: source._buildFilters({ tags: ["rap"] }, blockedTags),
    blockedTags,
  });

  assert.deepEqual(tracks, []);
});

test("a year range tells apart releases with non-Latin titles", async () => {
  deezerArtists.set("Kanji Band", {
    id: 104,
    name: "Kanji Band",
    albums: [
      { id: 1041, title: "初恋", release_date: "2018-04-01" },
      { id: 1042, title: "新世界", release_date: "2025-08-01" },
    ],
  });
  const source = new FlowTrackSource();
  source._getArtistTopTrackList = async () => [
    topTrack("Old Hit", "初恋"),
    topTrack("New Hit", "新世界"),
  ];

  const pick = await source._pickTrackInYears("Kanji Band", years(source, 2025, 2026), false);

  assert.equal(pick?.trackName, "New Hit");
  assert.equal(pick?.releaseYear, "2025");
});

test("Deep Dive with a year range keeps preferring tracks ranked 10 to 25", async () => {
  deezerArtists.set("Dive Band", {
    id: 103,
    name: "Dive Band",
    albums: [
      { id: 1031, title: "Old Album", release_date: "2010-01-01" },
      { id: 1032, title: "New Album", release_date: "2025-06-01" },
    ],
  });
  const source = new FlowTrackSource();
  source._getArtistTopTrackList = async () =>
    Array.from({ length: 16 }, (_, rank) =>
      topTrack(`Track ${rank}`, rank === 0 || rank === 12 ? "New Album" : "Old Album"),
    );

  const pick = await source._pickTrackInYears("Dive Band", years(source, 2025, 2026), true);

  assert.equal(pick?.trackName, "Track 12");
});

test("year releases retain metadata type, secondary types, and listeners", async () => {
  const artistMbid = "77777777-7777-4777-8777-777777777777";
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "data.aurral.org" && url.pathname === `/v1/artist/${artistMbid}`) {
      return json({
        id: artistMbid,
        name: "Release Band",
        albums: [
          {
            id: "live-release",
            title: "Live Release",
            type: "Album",
            secondaryTypes: ["Live"],
            firstReleaseDate: "1985-06-01",
            listeners: 4321,
          },
        ],
        topTracks: [],
      });
    }
    return json({ error: "unexpected" });
  });
  const source = new FlowTrackSource();

  const releases = await source._collectYearReleases("Release Band", artistMbid);

  assert.deepEqual(
    releases.map(({ type, secondaryTypes, listeners }) => ({ type, secondaryTypes, listeners })),
    [{ type: "Album", secondaryTypes: ["Live"], listeners: 4321 }],
  );
});

test("new releases try an artist's older release when the newest has no usable track, and keep a namesake apart", async () => {
  const source = new FlowTrackSource();
  const band = "00000000-0000-4000-8000-0000000000a1";
  const namesake = "00000000-0000-4000-8000-0000000000a2";
  const release = (albumName: string, releaseDate: string, artistMbid = band) => ({
    artistName: "Band",
    artistMbid,
    releaseDate,
    albumName,
    releaseGroupMbid: "",
  });
  source._getRecentReleases = async () => [
    release("Newest", "2026-03-01"),
    release("Namesake EP", "2026-02-01", namesake),
    release("Older", "2026-01-01"),
  ];
  source._pickTrackFromRelease = async ({ albumTitle }) =>
    albumTitle === "Newest" ? null : { trackName: `${albumTitle} Single`, albumName: albumTitle };

  const tracks = await source.getNewReleaseTracks(5);

  assert.deepEqual(
    tracks.map((track) => [track.trackName, track.artistMbid]),
    [
      ["Older Single", band],
      ["Namesake EP Single", namesake],
    ],
  );
});

test("flow picks carry the release group from the catalogue track", async () => {
  const source = new FlowTrackSource();
  source._getArtistTopTrackList = async () => [
    { ...topTrack("Single", "Single Album"), albumMbid: "single-group" },
  ];

  assert.equal(
    (await source._pickTrack("Artist", source._buildFilters({}, new Set()), false))?.albumMbid,
    "single-group",
  );
});

test.each([
  { deepDive: false, picked: ["Track 1", "Track 3", "Track 5", "Track 7", "Track 9"] },
  {
    deepDive: true,
    picked: ["Track 9", "Track 11", "Track 13", "Track 15", "Track 17", "Track 19"],
  },
])(
  "a flow picks any track with an album in its range (deeper cuts: $deepDive)",
  async ({ deepDive, picked }) => {
    const source = new FlowTrackSource();
    source._getArtistTopTrackList = async () =>
      Array.from({ length: 20 }, (_, rank) => ({
        ...topTrack(`Track ${rank}`, rank % 2 ? "Album" : ""),
        popularity: 100 - rank,
      }));
    const random = vi.spyOn(Math, "random").mockImplementation(seededRandom("album range"));
    const names = new Set<string | undefined>();
    for (let step = 0; step < 100; step += 1) {
      names.add(
        (await source._pickTrack("Artist", source._buildFilters({}, new Set()), deepDive))
          ?.trackName,
      );
    }
    random.mockRestore();

    assert.ok(names.size > 1);
    assert.ok([...names].every((name) => name && picked.includes(name)));
  },
);

test("mix album pick skips tracks and albums the Library already owns", () => {
  const source = new FlowTrackSource();
  const ownedTitles = new Set(["owned track"]);
  const ownedAlbums = new Set(["owned album"]);
  const trackList = [topTrack("Owned Track", "Owned Album"), topTrack("Fresh Track", "New Album")];
  const picked = source._pickTrackFromRangesWithOwnedAlbums(trackList, ownedTitles, ownedAlbums, [
    { start: 0, end: 5 },
  ]);
  assert.equal(picked?.pick?.name, "Fresh Track");
  assert.equal(picked?.albumName, "New Album");
});

test("new releases pick a release track from metadata", async () => {
  const source = new FlowTrackSource();
  source._getMetadataAlbumTrackList = async () => [
    {
      id: "track-id",
      title: "Opening Track",
      trackNumber: 1,
      trackPosition: 1,
      mediumNumber: 1,
      recordingId: "recording-mbid",
      oldRecordingIds: [],
      durationMs: 185000,
      artistId: null,
      releaseMbid: null,
      discTitle: null,
    },
  ];

  const track = await source._pickTrackFromRelease({
    artistName: "Library Artist",
    albumTitle: "New Album",
    albumMbid: "album-mbid",
    releaseYear: "2026",
  });

  assert.equal(track?.trackName, "Opening Track");
  assert.equal(track?.albumName, "New Album");
  assert.equal(track?.trackMbid, "recording-mbid");
  assert.equal(track?.durationMs, 185000);
});

test("new releases lead with the song people play instead of an album's intro", async () => {
  const source = new FlowTrackSource();
  source._getMetadataAlbumTrackList = async () => [
    { ...metadataTrack("Intro"), durationMs: 40_000 },
    metadataTrack("Second Song"),
    metadataTrack("Single", { popular: true }),
  ];

  const track = await source._pickTrackFromRelease({
    artistName: "Library Artist",
    albumTitle: "New Album",
    albumMbid: "album-mbid",
  });

  assert.equal(track?.trackName, "Single");
});

test("new releases do not substitute an unrelated artist top track", async () => {
  const source = new FlowTrackSource();
  source._getMetadataAlbumTrackList = async () => [];
  source._getArtistTopTrackList = async () => [
    topTrack("Sober to Death", "Twin Fantasy (Face to Face)"),
  ];

  const track = await source._pickTrackFromRelease({
    artistName: "Car Seat Headrest",
    albumTitle: "Teen of Denial (Joe's Story)",
    albumMbid: "album-mbid",
    releaseYear: "2026",
  });

  assert.equal(track, null);
});

test("new releases accept an artist top track only when the album matches", async () => {
  const source = new FlowTrackSource();
  source._getMetadataAlbumTrackList = async () => [];
  source._getArtistTopTrackList = async () => [
    topTrack("Sober to Death", "Twin Fantasy (Face to Face)"),
    topTrack("Joe Gets Kicked", "Teen of Denial (Joe's Story)"),
  ];

  const track = await source._pickTrackFromRelease({
    artistName: "Car Seat Headrest",
    albumTitle: "Teen of Denial (Joe's Story)",
    albumMbid: "album-mbid",
    releaseYear: "2026",
  });

  assert.equal(track?.trackName, "Joe Gets Kicked");
  assert.equal(track?.albumName, "Teen of Denial (Joe's Story)");
});

test("the focus pool favors close and shared similar artists", async () => {
  const source = new FlowTrackSource();
  const names = (prefix: string) => Array.from({ length: 20 }, (_, index) => `${prefix}${index}`);
  const lists: Record<string, string[]> = { a: names("A"), b: names("B") };
  lists.a![2] = "Shared";
  lists.b![2] = "Shared";
  source._getSimilarArtists = async (seed: string) =>
    lists[seed]!.map((name) => ({ name, mbid: null, match: 0, image: null }));

  const filters = source._buildFilters({}, new Set());
  const pool = await source._buildFocusArtistPool(["a", "b"], 10, filters);

  assert.deepEqual(
    pool.slice(0, 5).map((artist) => artist.name),
    ["Shared", "A0", "B0", "A1", "B1"],
  );
  assert.equal(pool.filter((artist) => artist.name === "Shared").length, 1);

  const singleListPool = await source._buildFocusArtistPool(["a"], 10, filters);
  assert.deepEqual(
    singleListPool.slice(0, 5).map((artist) => artist.name),
    ["A0", "A1", "Shared", "A3", "A4"],
  );
});

test("the focus pool leans to someone's recommendations and adds the ones with a chosen tag", async () => {
  const source = new FlowTrackSource();
  source._getTagArtists = async () =>
    ["Famous", "Known", "Fits"].map((name) => ({ name, mbid: "", image: null }));
  const own = { matchPercent: 90, candidateTagsHydrated: true, tagSource: "artist" };

  const pool = await source._buildFocusArtistPool(
    [],
    10,
    source._buildFilters({ tags: ["shoegaze"] }, new Set()),
    [
      { ...own, name: "Fits", tags: ["Shoegaze"] },
      { ...own, name: "Lesser Known", tags: ["shoegaze"] },
      { ...own, name: "Off Topic", tags: ["pop"] },
    ],
  );

  assert.deepEqual(
    pool.map((artist) => [artist.name, artist.reason]),
    [
      ["Fits", "Tagged shoegaze"],
      ["Lesser Known", "Tagged shoegaze"],
      ["Famous", "Tagged shoegaze"],
      ["Known", "Tagged shoegaze"],
    ],
  );
});

test("a name-only match does not combine distinct artists in a flow", async () => {
  const source = new FlowTrackSource();
  const first = "11111111-1111-4111-8111-111111111111";
  const second = "22222222-2222-4222-8222-222222222222";
  const unmatched = "33333333-3333-4333-8333-333333333333";
  source._getSimilarArtists = async (seed) => [
    { name: "Atlas", mbid: seed === unmatched ? null : seed, match: 1, image: null },
  ];
  source._pickTrack = async (name) => ({ trackName: `${name} Song` });

  const tracks = await source.getFocusTracks(2, { relatedArtists: [first, unmatched, second] });

  assert.deepEqual(
    tracks.map((track) => track.artistMbid),
    [first, second],
  );
});

test("artists added to a flow can appear with a song the Library does not own", async () => {
  const source = new FlowTrackSource();
  const owned = ["Seed Own", "Seed Full", "Owned Neighbor"].map((name, index) => ({
    id: index + 1,
    artistName: name,
    name,
  }));
  source._getLibraryArtists = () => owned;
  source._getLibraryArtistKeySet = async () =>
    new Set(["name:seed own", "name:seed full", "name:owned neighbor"]);
  source._getLibraryOwnership = async (id) => ({
    ownedTitles: new Set(id === 1 ? ["old hit"] : ["old hit", "new hit"]),
    ownedAlbums: new Set(),
  });
  source._getSimilarArtists = async () =>
    ["Neighbor", "Owned Neighbor"].map((name) => ({ name, mbid: null, match: 1, image: null }));
  source._getArtistTopTrackList = async () => [
    topTrack("Old Hit", "Old Album"),
    topTrack("New Hit", "New Album"),
  ];

  const plan = await source.buildFlowRunPlan({
    size: 4,
    mix: { focus: 100 },
    relatedArtists: ["seed own", "Seed Full", "Seed Elsewhere"],
  });
  const picks = new Map(plan.primaryTracks.map((track) => [track.artistName, track]));

  assert.equal(picks.get("Seed Own")?.trackName, "New Hit");
  assert.ok(picks.has("Seed Elsewhere"));
  assert.ok(picks.has("Neighbor"));
  assert.equal(picks.has("Seed Full"), false);
  assert.equal(picks.has("Owned Neighbor"), false);
});
