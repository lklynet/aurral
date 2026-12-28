import { describe, test } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  buildSearchSections,
  getAlbumCardLink,
  getArtistCardPath,
  getTrackAlbumLink,
  getTrackArtistLink,
  type SearchItem,
} from "../../frontend/src/utils/searchNavigation.ts";
import { dedupeAlbums, getSearchAlbumState } from "../../frontend/src/pages/searchPageUtils.ts";
import { isSearchAlbum } from "../../frontend/src/components/SearchAlbumResults.tsx";
import {
  filterPluginSearchResults,
  pluginQueueTrack,
  type PluginSearchResultItem,
} from "../../frontend/src/components/PluginSearchResults.tsx";
import { fullPreviewUrl, previewClips } from "../../frontend/src/utils/previewPlayback.ts";
import { hasUnifiedResults } from "../../frontend/src/pages/SearchUnifiedResults.tsx";

const libraryAlbum = {
  type: "album",
  source: "library",
  id: "rg-ok",
  key: "library-album:1",
  title: "OK Computer",
  artistName: "Radiohead",
  status: "available",
  inLibrary: true,
};
const catalogAlbum = (id: string, title: string, primaryType = "Album") => ({
  type: "album",
  source: "metadata",
  id,
  key: id,
  title,
  artistName: "Radiohead",
  primaryType,
  inLibrary: false,
});
const track = (overrides: Record<string, unknown>) => ({
  type: "track",
  title: "Creep",
  artistName: "Radiohead",
  albumTitle: "Pablo Honey",
  inLibrary: false,
  ...overrides,
});

const song: Extract<PluginSearchResultItem, { type: "track" }> = {
  type: "track",
  id: "live",
  pluginId: "archive",
  pluginName: "Archive",
  sourceLabel: "Archive",
  title: "Creep",
  artist: "Radiohead",
  album: null,
  durationMs: 245000,
  mbid: null,
  artistMbid: null,
  albumMbid: null,
  trackId: null,
  artworkUrl: null,
  previewUrl: null,
  owned: null,
};

test("plugin songs preview like catalog songs unless the plugin has its own preview", () => {
  const found = pluginQueueTrack(song);
  assert.ok(found?.src);
  assert.match(fullPreviewUrl(found) ?? "", /\/previews\?artistName=Radiohead&trackName=Creep/);
  assert.match(previewClips(found, found.src, true).src, /deezer\/preview\?artist=Radiohead/);

  const src = "https://archive.example/creep-live.mp3";
  const own = pluginQueueTrack({ ...song, previewUrl: src });
  assert.ok(own);
  assert.equal(own.src, src);
  assert.equal(fullPreviewUrl(own), undefined);
  assert.deepEqual(previewClips(own, src, true), { src });
});

test("plugin songs fill gaps in native results without hiding other recordings", () => {
  const songs = [
    track({ durationMs: 238000, trackMbid: "studio" }),
    track({ title: "Airbag", source: "library", id: "42" }),
  ];
  const results = filterPluginSearchResults(
    [
      { ...song, id: "library", trackId: 42 },
      { ...song, id: "catalog", mbid: "STUDIO", title: "Alternate spelling" },
      { ...song, id: "same-length", artist: "RADIOHEAD", durationMs: 238350 },
      song,
      { ...song, pluginId: "other", title: "CREEP" },
      { ...song, id: "different-recording", durationMs: 238000, mbid: "remix" },
      { ...song, id: "unknown-length", durationMs: null },
    ],
    "tracks",
    { songs, artists: [], albums: [] },
  );
  assert.deepEqual(
    results.map((item) => item.id),
    ["live", "different-recording", "unknown-length"],
  );
});

describe("buildSearchSections", () => {
  test("lists Library copies first and fills their gaps from the catalog copy", () => {
    const sections = buildSearchSections<SearchItem>({
      library: { albums: [libraryAlbum] },
      catalog: {
        albums: [catalogAlbum("rg-kid", "Kid A"), catalogAlbum("rg-ok", "OK Computer")],
      },
    });
    assert.deepEqual(
      sections.albums.map((album) => [album.title, album.source, album.primaryType]),
      [
        ["OK Computer", "library", "Album"],
        ["Kid A", "metadata", "Album"],
      ],
    );
  });

  test("splits singles and EPs from albums", () => {
    const sections = buildSearchSections<SearchItem>({
      catalog: {
        albums: [
          catalogAlbum("rg-creep", "Creep", "Single"),
          catalogAlbum("rg-lung", "My Iron Lung", "EP"),
          catalogAlbum("rg-kid", "Kid A"),
        ],
      },
    });
    assert.deepEqual(
      sections.albums.map((album) => album.title),
      ["Kid A"],
    );
    assert.deepEqual(
      sections.singles.map((album) => album.title),
      ["Creep", "My Iron Lung"],
    );
  });

  test.each([
    {
      name: "the same recording MBID",
      owned: { trackMbid: "rec-1", albumTitle: "Pablo Honey (Deluxe)" },
      found: { trackMbid: "rec-1" },
      merged: true,
    },
    {
      name: "the same artist, title, and album",
      owned: {},
      found: { title: "Creep (Remastered)" },
      merged: true,
    },
    {
      name: "the same title on another album",
      owned: {},
      found: { albumTitle: "Creep (Live)" },
      merged: false,
    },
  ])("merges an owned song with a catalog song on $name: $merged", ({ owned, found, merged }) => {
    const sections = buildSearchSections<SearchItem>({
      library: { tracks: [track({ id: "1", source: "library", inLibrary: true, ...owned })] },
      catalog: { tracks: [track({ id: "deezer:9", source: "deezer", ...found })] },
    });
    assert.deepEqual(
      sections.songs.map((song) => song.source),
      merged ? ["library"] : ["library", "deezer"],
    );
  });

  test("keeps distinct MusicBrainz recordings separate even when stripped titles match on the same album", () => {
    const sections = buildSearchSections<SearchItem>({
      query: "More Is Enough",
      catalog: {
        tracks: [
          track({
            id: "rec-main",
            key: "rec-main",
            source: "metadata",
            trackMbid: "rec-main",
            artistName: "Plan B",
            title: "More Is Enough",
            albumTitle: "Who Needs Actions When You Got Words",
          }),
          track({
            id: "rec-remix",
            key: "rec-remix",
            source: "metadata",
            trackMbid: "rec-remix",
            artistName: "Plan B",
            title: "More Is Enough (Sinden remix)",
            albumTitle: "Who Needs Actions When You Got Words",
          }),
          track({
            id: "rec-edit",
            key: "rec-edit",
            source: "metadata",
            trackMbid: "rec-edit",
            artistName: "Plan B",
            title: "More Is Enough",
            albumTitle: "Who Needs Actions When You Got Words",
          }),
        ],
      },
    });
    assert.deepEqual(
      sections.songs.map((song) => song.trackMbid),
      ["rec-main", "rec-edit", "rec-remix"],
    );
  });

  test("marks the top result owned when the Library has it", () => {
    const top = {
      type: "artist",
      id: "mbid-radiohead",
      name: "Radiohead",
      source: "metadata",
      inLibrary: false,
    };
    const sections = buildSearchSections<SearchItem>({
      library: {
        artists: [{ ...top, source: "library", libraryId: "4", inLibrary: true }],
      },
      catalog: { top, artists: [top] },
    });
    assert.equal(sections.top?.inLibrary, true);
    assert.equal(sections.top?.libraryId, "4");
    assert.deepEqual(sections.ranked, [sections.top]);
  });

  test("ranks an exact title before a familiar partial match and uses the listener’s history to break ties", () => {
    const other = track({ key: "other", title: "Creep", artistName: "TLC", inLibrary: true });
    const familiar = track({ key: "familiar", title: "Creep", inLibrary: true, recentPlays: 3 });
    const partial = track({
      key: "partial",
      title: "Creeping Death",
      inLibrary: true,
      recentPlays: 20,
    });
    const local = buildSearchSections<SearchItem>({
      query: "creep",
      library: { tracks: [partial, other, familiar] },
    });
    assert.equal(local.top?.key, "familiar");
    assert.deepEqual(
      local.songs.map((song) => song.key),
      ["familiar", "other", "partial"],
    );
    const exact = track({ key: "exact", artistName: "Stone Temple Pilots" });
    const remote = buildSearchSections<SearchItem>({
      query: "Creep",
      library: { tracks: [partial] },
      catalog: { top: partial, tracks: [exact] },
    });
    assert.equal(remote.top?.key, "exact");
    assert.deepEqual(
      remote.ranked.map((item) => item.key),
      ["exact", "partial"],
    );
  });

  test("keeps only matching suggestions as a query grows and drops them when it changes", () => {
    const artist = { type: "artist", name: "Radiohead" };
    const library = { query: "rad", artists: [artist, { type: "artist", name: "Radical Face" }] };
    const catalog = {
      query: "ra",
      top: { type: "artist", name: "Rage Against the Machine" },
      tracks: [track({ title: "Creep" })],
    };
    const results = (query: string) =>
      buildSearchSections<SearchItem>({ query, library, catalog }).ranked;
    assert.deepEqual(
      results("Radioh").map((item) => item.name ?? item.title),
      ["Radiohead", "Creep"],
    );
    assert.deepEqual(results("Creep"), []);
    assert.deepEqual(results("Radiohead In Rainbows"), []);
  });

  test("keeps a playable copy and distinct media types when their IDs coincide", () => {
    const owned = track({
      source: "library",
      id: "7",
      key: "library-track:7",
      inLibrary: true,
      streamPath: "/library/stream/1/7",
    });
    const remote = track({
      source: "metadata",
      id: "rec-7",
      key: "track:rec-7",
      libraryTrackId: "7",
      albumTitle: null,
    });
    const result = buildSearchSections<SearchItem>({
      query: "Creep",
      library: { tracks: [owned], artists: [{ type: "artist", id: "7", name: "Creeper" }] },
      catalog: { top: remote, tracks: [remote] },
    });
    assert.equal(result.top?.streamPath, "/library/stream/1/7");
    assert.deepEqual(
      result.ranked.map((item) => item.type),
      ["track", "artist"],
    );
  });
});

describe("getSearchAlbumState", () => {
  test.each([
    { album: { status: "available" }, downloading: false, kind: "complete" },
    { album: { status: "searching" }, downloading: false, kind: "active", label: "Searching" },
    { album: { status: "processing" }, downloading: false, kind: "active", label: "Queued" },
    { album: { status: "partial", trackFileCount: 3 }, downloading: true, kind: "active" },
    { album: { status: "partial", trackFileCount: 3 }, downloading: false, kind: "partial" },
    { album: { status: "partial", trackFileCount: 0 }, downloading: false, kind: "available" },
    {
      album: { managed: true, monitored: true, trackFileCount: 0, releaseDate: "2999-03-06" },
      downloading: false,
      kind: "waiting",
    },
    { album: {}, downloading: false, kind: "available" },
  ])("$album with downloading $downloading is $kind", ({ album, downloading, kind, label }) => {
    const state = getSearchAlbumState(album, downloading);
    assert.equal(state.kind, kind);
    if (label) assert.deepEqual(state, { kind, label });
  });
});

describe("song artist and album links", () => {
  test.each([
    { song: track({ source: "deezer", artistMbid: "a-rh" }), to: "/artist/a-rh" },
    { song: track({ source: "deezer" }), to: "/go/artist?name=Radiohead" },
    { song: track({ source: "library" }), to: "/go/library-artist?name=Radiohead" },
  ])("$song.source artist $song.artistMbid opens $to", ({ song, to }) => {
    assert.equal(getTrackArtistLink(song)?.to, to);
  });

  test.each([
    { song: track({ source: "library", libraryAlbumId: "7" }), to: "/album/7" },
    {
      song: track({ source: "deezer", artistMbid: "a-rh", albumMbid: "rg-ph", trackMbid: "t-1" }),
      to: "/album/rg-ph?track=t-1",
    },
    {
      song: track({ source: "deezer", deezerAlbumId: "9" }),
      to: "/go/album?artist=Radiohead&name=Pablo+Honey&deezer=9&track=Creep",
    },
  ])("$song.source album opens $to", ({ song, to }) => {
    assert.equal(getTrackAlbumLink(song)?.to, to);
  });
});

describe("album and artist card links", () => {
  const ownedAlbum = { ...libraryAlbum, libraryId: "7" };
  const catalogCopy = { ...catalogAlbum("rg-ok", "OK Computer"), artistMbid: "a-rh" };
  const ownedArtist = { type: "artist", source: "library", libraryId: "4", name: "Radiohead" };

  test.each([
    { name: "a Library album with no artist MBID", album: ownedAlbum, to: "/album/rg-ok" },
    {
      name: "a Library album with no MusicBrainz IDs at all",
      album: {
        ...ownedAlbum,
        id: null,
        artistMbid: null,
        libraryId: "42",
        key: "library-album:42",
        title: "Local Tape",
      },
      to: "/album/42",
    },
    {
      name: "a Library album with no artist MBID that the catalog also found",
      album: buildSearchSections<SearchItem>({
        library: { albums: [{ ...ownedAlbum, artistMbid: null }] },
        catalog: { albums: [catalogCopy] },
      }).albums[0],
      to: "/album/rg-ok",
    },
    {
      name: "a Library album with an artist MBID",
      album: { ...ownedAlbum, artistMbid: "a-rh" },
      to: "/album/rg-ok",
      releaseGroup: "rg-ok",
    },
    {
      name: "a catalog album",
      album: catalogCopy,
      to: "/album/rg-ok",
      releaseGroup: "rg-ok",
    },
    {
      name: "a catalog album with no artist MBID",
      album: catalogAlbum("rg-ok", "OK Computer"),
      to: undefined,
    },
  ])("$name opens $to", ({ album, to, releaseGroup }) => {
    assert.ok(album);
    const link = getAlbumCardLink(album);
    assert.equal(link?.to, to);
    const state = link?.state;
    assert.equal(
      state && "focusReleaseGroup" in state ? state.focusReleaseGroup.id : undefined,
      releaseGroup,
    );
  });

  test.each([
    {
      name: "a Library artist with no MBID",
      artist: { ...ownedArtist, id: "4", hasMbid: false },
      to: "/library/artist/4",
    },
    {
      name: "a Library artist with an MBID",
      artist: { ...ownedArtist, id: "a-rh", hasMbid: true },
      to: "/artist/a-rh",
    },
    {
      name: "a catalog artist",
      artist: { id: "a-rh", type: "artist", source: "metadata", hasMbid: true },
      to: "/artist/a-rh",
    },
    {
      name: "a tag search artist",
      artist: { id: "a-rh", type: "artist" },
      to: "/artist/a-rh",
    },
  ])("$name opens $to", ({ artist, to }) => {
    assert.equal(getArtistCardPath(artist), to);
  });
});

describe("Library albums without MusicBrainz IDs", () => {
  const localAlbum = (libraryId: string, title: string): SearchItem => ({
    type: "album",
    source: "library",
    id: null,
    libraryId,
    key: `library-album:${libraryId}`,
    title,
    artistName: "Local Artist",
    artistMbid: null,
    status: "available",
    inLibrary: true,
  });

  test("pass isSearchAlbum, dedupe by libraryId, and stay distinct in buildSearchSections", () => {
    const first = localAlbum("42", "Live (1999)");
    const second = localAlbum("43", "Live (2001)");
    assert.equal(isSearchAlbum(first), true);
    assert.equal(isSearchAlbum({ id: null, title: "Missing id" }), false);
    assert.equal(isSearchAlbum({ id: "", title: "Empty id" }), false);

    assert.deepEqual(
      dedupeAlbums([first, { ...first }, second]).map((album) => album.libraryId),
      ["42", "43"],
    );

    const sections = buildSearchSections<SearchItem>({
      library: { albums: [first, second] },
      catalog: null,
    });
    assert.deepEqual(
      sections.albums.filter(isSearchAlbum).map((album) => album.libraryId),
      ["42", "43"],
    );
    assert.equal(hasUnifiedResults(sections, "all"), true);
    assert.equal(hasUnifiedResults(sections, "albums"), true);

    const unrenderable = buildSearchSections<SearchItem>({
      library: { albums: [{ type: "album", source: "metadata", id: null, title: "Broken" }] },
      catalog: null,
    });
    assert.equal(hasUnifiedResults(unrenderable, "albums"), false);

    const labelOnly = buildSearchSections<SearchItem>({
      library: null,
      catalog: {
        labels: [
          {
            type: "label",
            source: "metadata",
            id: "46f0f4cd-8aab-4b33-b698-f459faf64190",
            key: "label:46f0f4cd-8aab-4b33-b698-f459faf64190",
            name: "Warp Records",
            country: "GB",
            releaseCount: 412,
          },
        ],
      },
    });
    assert.equal(hasUnifiedResults(labelOnly, "all"), true);
    assert.equal(labelOnly.labels.length, 1);
  });
});
