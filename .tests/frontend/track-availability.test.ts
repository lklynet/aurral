import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import {
  getTrackAvailability,
  withSyncedPreviews,
  getTrackSearchAction,
  playlistPlaybackCounts,
  playlistQueue,
  flowPlaybackCounts,
  flowLibraryFile,
} from "../../frontend/src/utils/trackAvailability.ts";

test("availability counts playable completed tracks, including tracks reused from another playlist", () => {
  const tracks: (Parameters<typeof getTrackAvailability>[0] & { playlistType?: string })[] = [
    { id: "track", status: "done", streamUrl: "/stream/1" },
    { id: "track", status: "done", streamUrl: "/stream/2", playlistType: "another-playlist" },
    { id: "track", status: "done" },
    { id: "track", status: "downloading" },
    { id: "track", status: "pending" },
    { id: "track", status: "failed" },
    { id: "track", status: "blocked" },
    { id: "track", status: "saved" },
  ];
  assert.deepEqual(playlistPlaybackCounts(tracks), { full: 2, previews: 0, unavailable: 6 });
  assert.deepEqual(playlistPlaybackCounts([]), { full: 0, previews: 0, unavailable: 0 });
  assert.deepEqual(flowPlaybackCounts({ total: 10, done: 0, saved: 10 }), {
    full: 0,
    previews: 10,
    unavailable: 0,
  });
  assert.deepEqual(flowPlaybackCounts({ total: 8, done: 2 }), playlistPlaybackCounts(tracks));
  const mixed: typeof tracks = [
    ...tracks.slice(0, 2),
    { id: "clip", status: "done", isPreview: true, streamUrl: "/p.mp3" },
    { id: "saved", status: "saved", streamUrl: "/playlists/stream/1" },
    { id: "unavailable", status: "done", isPreview: true },
    { id: "pending", status: "pending", streamUrl: "/not-ready" },
  ];
  assert.deepEqual(playlistQueue(mixed), mixed.slice(0, 4));
  assert.deepEqual(
    playlistQueue(mixed, "previews").map(({ id }) => id),
    ["clip", "saved"],
  );
  assert.deepEqual(playlistQueue(mixed, "owned"), tracks.slice(0, 2));
  assert.deepEqual(playlistPlaybackCounts(mixed), { full: 2, previews: 2, unavailable: 2 });
  assert.deepEqual(
    tracks.map((track) => getTrackAvailability(track).label),
    [
      "Available",
      "Available",
      "Missing",
      "Downloading",
      "Queued",
      "Missing",
      "Needs review",
      "Not downloaded",
    ],
  );
  tracks[3] = { id: "track", status: "done", streamUrl: "/stream/3" };
  assert.deepEqual(playlistPlaybackCounts(tracks), { full: 3, previews: 0, unavailable: 5 });
});

test("sync mixes previews and finished downloads in playlist order", () => {
  const song = { artistName: "AC/DC", trackName: "Back In Black", durationMs: 255000 };
  const jobs = [
    { ...song, id: "first", status: "pending" },
    { ...song, id: "second", status: "done", streamUrl: "/stream" },
    { ...song, id: "third", status: "failed" },
    { ...song, id: "fourth", status: "blocked" },
    { ...song, id: "fifth", status: "failed", trackName: "" },
  ] as const;
  const tracks = withSyncedPreviews(jobs, (path) => path);
  assert.deepEqual(
    playlistQueue(tracks).map((track) => track.id),
    ["first", "second", "third"],
  );
  assert.deepEqual(
    playlistQueue(tracks, "previews").map((track) => track.id),
    ["first", "third"],
  );
  assert.equal(tracks[0]?.status, "pending");
  assert.match(
    tracks[0]?.streamUrl ?? "",
    /artist=AC%2FDC&track=Back\+In\+Black&durationMs=255000/,
  );
  assert.deepEqual(playlistPlaybackCounts(tracks), { full: 1, previews: 2, unavailable: 2 });
});

test("a Deezer track without a preview says so instead of looking queued", () => {
  assert.equal(
    getTrackAvailability({ id: "track", status: "done", isPreview: true }).label,
    "No preview",
  );
  assert.equal(
    getTrackAvailability({ id: "track", status: "done", isPreview: true, streamUrl: "/p.mp3" })
      .label,
    "Available",
  );
});

test("completed tracks without a stream URL offer a fresh search", () => {
  for (const streamUrl of [undefined, null, ""]) {
    for (const qualityState of ["preferred", "upgrade"]) {
      const track = {
        id: "track",
        status: "done" as const,
        streamUrl,
        qualityOwned: true,
        qualityState,
      };
      assert.equal(getTrackAvailability(track).label, "Missing");
      assert.equal(getTrackSearchAction(track), "research");
    }
  }
});

test("playlist search actions preserve upgrades and skip previews and active jobs", () => {
  assert.equal(getTrackSearchAction({ id: "track", status: "failed" }), "research");
  assert.equal(getTrackSearchAction({ id: "track", status: "done", isPreview: true }), null);
  assert.equal(getTrackSearchAction({ id: "track", status: "cancelled" }), "research");
  for (const status of ["pending", "downloading", "blocked"] as const) {
    assert.equal(getTrackSearchAction({ id: "track", status }), null);
  }
  assert.equal(
    getTrackSearchAction({
      id: "track",
      status: "done",
      streamUrl: "/stream/1",
      qualityOwned: true,
      qualityState: "upgrade",
    }),
    "upgrade",
  );
});

test("a flow row that plays a Library file takes the Library's actions, not Search for upgrade", () => {
  const row = {
    id: "track",
    status: "done" as const,
    streamUrl: "/stream/1",
    qualityOwned: true,
    qualityState: "upgrade",
    libraryTrackId: 7,
    libraryAlbumId: 3,
  };
  assert.equal(getTrackSearchAction(row, "flow"), null);
  assert.deepEqual(flowLibraryFile(row, "flow"), { trackId: 7, albumId: 3 });

  assert.equal(getTrackSearchAction(row, "playlist"), "upgrade");
  assert.equal(flowLibraryFile(row, "playlist"), null);
  const flowFile = { ...row, libraryTrackId: null, libraryAlbumId: null };
  assert.equal(getTrackSearchAction(flowFile, "flow"), "upgrade");
  assert.equal(flowLibraryFile(flowFile, "flow"), null);
  assert.equal(flowLibraryFile({ ...row, qualityOwned: false }, "flow"), null);
  assert.equal(flowLibraryFile({ ...row, status: "failed" }, "flow"), null);
});

test("existing flow searches retain their upgrade eligibility rules", () => {
  assert.equal(getTrackSearchAction({ id: "track", status: "failed" }), "research");
  assert.equal(
    getTrackSearchAction(
      {
        id: "track",
        status: "done",
        qualityOwned: true,
        qualityState: "upgrade",
      },
      "flow",
    ),
    "upgrade",
  );
  assert.equal(
    getTrackSearchAction(
      {
        id: "track",
        status: "done",
        qualityOwned: true,
        qualityState: "preferred",
      },
      "flow",
    ),
    null,
  );
  assert.equal(
    getTrackSearchAction(
      {
        id: "track",
        status: "done",
        qualityOwned: false,
        qualityState: "upgrade",
      },
      "flow",
    ),
    null,
  );
});
