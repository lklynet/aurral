import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  artistPlayback,
  artistFiles,
  resolvePopularTracks,
} from "../../frontend/src/pages/ArtistDetails/popularTracks.ts";
import type { OwnedTrack } from "../../frontend/src/pages/ArtistDetails/hooks/useArtistDetails.ts";
import type { ArtistPreviewTrack } from "../../frontend/src/pages/ArtistDetails/hooks/usePreviewPlayer.ts";

const owned = (
  id: number,
  title: string,
  {
    artist = "Thunder Jackson",
    artistMbid = "artist-1",
    album = "Thunder Jackson",
    albumMbid = "rg-main",
    trackMbid = null,
    libraryAlbumId = 10,
    durationMs = 215_000,
    artworkUrl = `/api/library/albums/${libraryAlbumId}/cover?v=1`,
  }: {
    artist?: string;
    artistMbid?: string | null;
    album?: string;
    albumMbid?: string | null;
    trackMbid?: string | null;
    libraryAlbumId?: number;
    durationMs?: number | null;
    artworkUrl?: string | null;
  } = {},
): OwnedTrack => ({
  id: String(id),
  title,
  artist,
  album,
  streamPath: `/library/stream/${libraryAlbumId}/${id}`,
  streamFormat: "flac",
  quality: "FLAC",
  durationMs,
  artistMbid,
  albumMbid,
  trackMbid,
  libraryTrackId: id,
  libraryAlbumId,
  libraryArtistId: artistMbid ? 1 : null,
  artworkUrl,
  artworkSource: "album",
});

const popular = (
  id: string,
  title: string,
  {
    album = "Thunder Jackson",
    albumMbid = "rg-main",
    trackMbid = null,
    preview_url = `/api/deezer/preview?artist=Thunder+Jackson&track=${encodeURIComponent(title)}`,
  }: {
    album?: string | null;
    albumMbid?: string | null;
    trackMbid?: string | null;
    preview_url?: string | null;
  } = {},
): ArtistPreviewTrack => ({
  id,
  title,
  duration_ms: 210_000,
  album,
  albumMbid,
  trackMbid,
  artworkUrl: "/api/artists/release-group/rg-main/cover/image",
  preview_url,
});

test("popular tracks match Library files by recording MBID first, then by normalized title", () => {
  const ownedTracks = [
    owned(1, "Love Sick Doctor (2020 Remaster)", { trackMbid: "rec-lsd" }),
    owned(2, "Guilty Party", { trackMbid: "rec-album-version" }),
    owned(3, "Cafe Society", { album: "Single", albumMbid: "rg-single", libraryAlbumId: 20 }),
    owned(4, "Cafe Society", {
      album: "Thunder Jackson",
      albumMbid: "rg-main",
      libraryAlbumId: 10,
    }),
  ];

  const resolved = resolvePopularTracks(
    [
      popular("rec-lsd", "Love Sick Doctor", { trackMbid: "rec-lsd", preview_url: null }),
      popular("rec-single-version", "Guilty Party", { trackMbid: "rec-single-version" }),
      popular("deezer-3", "Café Society!", { trackMbid: null, albumMbid: "rg-main" }),
      popular("rec-missing", "Not In Library", { trackMbid: "rec-missing" }),
      popular("rec-silent", "No Preview Either", { trackMbid: "rec-silent", preview_url: null }),
    ],
    ownedTracks,
    { mbid: "artist-1", artistName: "Thunder Jackson" },
  );

  assert.deepEqual(
    resolved.map((entry) => ({
      ownedId: entry.owned?.libraryTrackId ?? null,
      previewOnly: entry.previewOnly,
      isPreview: entry.queueTrack?.isPreview ?? null,
      recordHistory: entry.queueTrack?.recordHistory ?? null,
      src: entry.queueTrack?.src ?? null,
    })),
    [
      {
        ownedId: 1,
        previewOnly: false,
        isPreview: false,
        recordHistory: true,
        src: "/api/library/stream/10/1",
      },
      {
        ownedId: 2,
        previewOnly: false,
        isPreview: false,
        recordHistory: true,
        src: "/api/library/stream/10/2",
      },
      {
        ownedId: 4,
        previewOnly: false,
        isPreview: false,
        recordHistory: true,
        src: "/api/library/stream/10/4",
      },
      {
        ownedId: null,
        previewOnly: true,
        isPreview: true,
        recordHistory: true,
        src: "/api/deezer/preview?artist=Thunder+Jackson&track=Not%20In%20Library",
      },
      {
        ownedId: null,
        previewOnly: true,
        isPreview: true,
        recordHistory: true,
        src: "/api/deezer/preview?artist=Thunder+Jackson&track=No+Preview+Either&durationMs=210000",
      },
    ],
  );
});

test("title fallback checks performer attribution while recording MBID matches across scoped files", () => {
  const ownedTracks = [
    owned(1, "Intro", { artist: "Chairlift", artistMbid: null, album: "Split", libraryAlbumId: 2 }),
    owned(2, "Interlude", {
      artist: "Guest Only",
      artistMbid: null,
      album: "Moon Safari",
      libraryAlbumId: 3,
    }),
    owned(3, "All I Need", {
      artist: "Air feat. Beth Hirsch",
      artistMbid: null,
      album: "Moon Safari",
      libraryAlbumId: 3,
    }),
    owned(4, "Kelly Watch the Stars", {
      artist: "Other Credit",
      artistMbid: null,
      trackMbid: "rec-kelly",
      album: "Split",
      libraryAlbumId: 2,
    }),
  ];

  const resolved = resolvePopularTracks(
    [
      popular("p1", "Intro"),
      popular("p2", "Interlude"),
      popular("p3", "All I Need"),
      popular("rec-kelly", "Kelly Watch the Stars", { trackMbid: "rec-kelly" }),
    ],
    ownedTracks,
    { mbid: "air-mbid", artistName: "Air" },
  );

  assert.deepEqual(
    resolved.map((entry) => entry.owned?.libraryTrackId ?? null),
    [null, null, 3, 4],
  );
});

test("duplicate Popular rows get unique playback IDs and wait while the Library lookup is pending", () => {
  const ownedTracks = [
    owned(7, "[untitled]", { album: "Album A", albumMbid: "rg-a", libraryAlbumId: 1 }),
    owned(7, "[untitled]", { album: "Album B", albumMbid: "rg-b", libraryAlbumId: 2 }),
  ];
  const tracks = [
    popular("dup", "[untitled]", { album: "Album A", albumMbid: "rg-a" }),
    popular("dup", "[untitled]", { album: "Album B", albumMbid: "rg-b" }),
  ];

  const pending = resolvePopularTracks(tracks, [], {
    mbid: "artist-1",
    artistName: "Aphex Twin",
    libraryPending: true,
  });
  assert.deepEqual(
    pending.map(({ queueTrack, previewOnly }) => ({ queueTrack, previewOnly })),
    [
      { queueTrack: null, previewOnly: false },
      { queueTrack: null, previewOnly: false },
    ],
  );

  const settled = resolvePopularTracks(tracks, ownedTracks, {
    mbid: "artist-1",
    artistName: "Aphex Twin",
  });
  const asPreviews = resolvePopularTracks(tracks, [], {
    mbid: "artist-1",
    artistName: "Aphex Twin",
  });
  assert.notEqual(settled[0]?.queueTrack?.id, settled[1]?.queueTrack?.id);
  assert.notEqual(settled[0]?.queueTrack?.id, asPreviews[0]?.queueTrack?.id);
  assert.deepEqual(
    settled.map(({ queueTrack }) => ({
      libraryTrackId: queueTrack?.libraryTrackId,
      libraryAlbumId: queueTrack?.libraryAlbumId,
      src: queueTrack?.src,
    })),
    [
      { libraryTrackId: 7, libraryAlbumId: 1, src: "/api/library/stream/1/7" },
      { libraryTrackId: 7, libraryAlbumId: 2, src: "/api/library/stream/2/7" },
    ],
  );
});

test("artist playback keeps deep cuts and includes unowned Popular tracks once", () => {
  const files = artistFiles(
    [
      owned(1, "First"),
      {
        ...owned(2, "Deep cut", { artist: "Various Artists", artistMbid: "artist-2" }),
        artistMbids: ["artist-1", "artist-2"],
      },
      owned(3, "Unrelated track", { artist: "Someone Else", artistMbid: "artist-2" }),
      owned(4, "Same name", { artistMbid: "artist-3" }),
    ],
    "artist-1",
    "Thunder Jackson",
  );
  const songs = [
    popular("a", "Sample"),
    popular("b", "First"),
    popular("c", "No clip", { preview_url: null }),
  ];
  const artist = { mbid: "artist-1", artistName: "Thunder Jackson" };
  const mixed = artistPlayback(resolvePopularTracks(songs, files, artist), files);
  assert.deepEqual(
    mixed.playAll.map((track) => track.title),
    ["First", "Deep cut", "Sample", "No clip"],
  );
  assert.deepEqual(
    mixed.previews.map((track) => track.title),
    ["Sample", "No clip"],
  );
  const fresh = artistPlayback(resolvePopularTracks(songs, [], artist), []);
  assert.deepEqual(
    fresh.playAll.map((track) => track.title),
    ["Sample", "First", "No clip"],
  );
  assert.ok(fresh.playAll.every((track) => track.isPreview));
  assert.deepEqual(
    artistPlayback([], files).playAll.map((track) => track.title),
    ["First", "Deep cut"],
  );
});
