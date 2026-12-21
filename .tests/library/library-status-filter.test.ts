import assert from "node:assert/strict";
import { test, afterAll } from "vite-plus/test";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { isUnreleased } from "../../lib/releaseDate.ts";
import type { LibraryStatus } from "../../lib/libraryStatus.ts";

const [
  state,
  { db },
  store,
  { setLibraryManagement },
  { getLibraryPage, getLibraryTrackQueueIds, LIBRARY_VIEW },
] = await setupIsolatedBackend(
  "library-status-filter",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/libraryManagementStore.ts"),
  () => import("../../backend/services/libraryQueryService.ts"),
);
afterAll(() => cleanupIsolatedState(state));

const addAlbum = (
  artistId: number,
  title: string,
  {
    tracks,
    files,
    managed = null,
    metadata = null,
    releaseDate = null,
  }: {
    tracks: number;
    files: number;
    managed?: string | null;
    metadata?: Record<string, unknown> | null;
    releaseDate?: string | null;
  },
) => {
  const album = store.upsertLibraryAlbum({
    identityKey: `status:${title}`,
    artistId,
    title,
    releaseDate,
    metadata,
  });
  for (let index = 0; index < tracks; index += 1) {
    const track = store.upsertLibraryTrack({
      identityKey: `status:${title}:${index}`,
      title: `${title} ${index}`,
    });
    store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });
    if (index < files) {
      store.upsertLibraryMediaFile({
        trackId: track.id,
        albumId: album.id,
        source: "aurral",
        path: `/status/${title}/${index}.flac`,
      });
    }
  }
  if (managed)
    setLibraryManagement({ entityKind: "album", entityId: album.id, monitorMode: managed });
  return album;
};

test("status filters split albums and artists by monitoring and by the partial count cards show", () => {
  const followed = store.upsertLibraryArtist({ identityKey: "status:followed", name: "Followed" });
  setLibraryManagement({
    entityKind: "artist",
    entityId: followed.id,
    monitorRules: { default: true },
  });
  const imported = store.upsertLibraryArtist({ identityKey: "status:imported", name: "Imported" });
  const finished = store.upsertLibraryArtist({ identityKey: "status:finished", name: "Finished" });

  const monitored = { monitored: true, librarySource: "aurral" };
  addAlbum(followed.id, "Complete", {
    tracks: 2,
    files: 2,
    managed: "monitored",
    metadata: monitored,
  });
  addAlbum(followed.id, "Partial", {
    tracks: 3,
    files: 1,
    managed: "monitored",
    metadata: monitored,
  });
  // A single that came out ahead of the album: the Library lists albums once they have a file.
  addAlbum(followed.id, "Upcoming", {
    tracks: 2,
    files: 1,
    managed: "monitored",
    metadata: monitored,
    releaseDate: "2999-01-01",
  });
  const inherited = addAlbum(followed.id, "Inherited", {
    tracks: 1,
    files: 1,
    metadata: monitored,
  });
  setLibraryManagement({ entityKind: "album", entityId: inherited.id });
  addAlbum(imported.id, "Loose", { tracks: 2, files: 1 });
  addAlbum(imported.id, "Paused", {
    tracks: 1,
    files: 1,
    managed: "unmonitored",
    metadata: { monitored: true },
  });
  addAlbum(finished.id, "Whole", { tracks: 1, files: 1 });
  addAlbum(finished.id, "Dropped", { tracks: 1, files: 1, metadata: monitored });
  addAlbum(finished.id, "Untagged", { tracks: 1, files: 1, managed: "monitored", metadata: {} });

  const titles = (status?: LibraryStatus) =>
    getLibraryPage({ kind: "albums", availableOnly: LIBRARY_VIEW, pageSize: 100, status })
      .items.map((album) => album.title)
      .sort();
  const names = (status?: LibraryStatus) =>
    getLibraryPage({ kind: "artists", availableOnly: LIBRARY_VIEW, pageSize: 100, status })
      .items.map((artist) => artist.name)
      .sort();

  assert.deepEqual(titles("monitored"), ["Complete", "Inherited", "Partial", "Upcoming"]);
  assert.deepEqual(titles("unmonitored"), ["Dropped", "Loose", "Paused", "Untagged", "Whole"]);
  assert.deepEqual(
    getLibraryPage({ kind: "albums", availableOnly: LIBRARY_VIEW, pageSize: 100 })
      .items.filter((album) => album.monitored)
      .map((album) => album.title)
      .sort(),
    titles("monitored"),
  );
  assert.deepEqual(titles("missing"), ["Loose", "Partial"]);
  assert.deepEqual(
    titles("missing"),
    getLibraryPage({ kind: "albums", availableOnly: LIBRARY_VIEW, pageSize: 100 })
      .items.filter(
        (album) =>
          album.availableTrackCount < album.trackCount &&
          !(album.managed && isUnreleased(album.releaseDate)),
      )
      .map((album) => album.title)
      .sort(),
  );

  assert.deepEqual(names("monitored"), ["Followed"]);
  assert.deepEqual(names("unmonitored"), ["Finished", "Imported"]);
  assert.deepEqual(names("missing"), ["Followed", "Imported"]);
  assert.deepEqual(names(), ["Finished", "Followed", "Imported"]);
});

test("track status filters check track monitoring instead of album monitoring", () => {
  resetDatabase(db);
  const artist = store.upsertLibraryArtist({ identityKey: "track-status:artist", name: "Artist" });

  const watchedAlbum = store.upsertLibraryAlbum({
    identityKey: "track-status:watched-album",
    artistId: artist.id,
    title: "Watched Album",
    metadata: { monitored: true, librarySource: "aurral" },
  });
  setLibraryManagement({
    entityKind: "album",
    entityId: watchedAlbum.id,
    monitorMode: "monitored",
  });

  const unwatchedAlbum = store.upsertLibraryAlbum({
    identityKey: "track-status:unwatched-album",
    artistId: artist.id,
    title: "Unwatched Album",
    metadata: { monitored: false },
  });
  setLibraryManagement({ entityKind: "album", entityId: unwatchedAlbum.id });

  const addTrack = (
    albumId: number,
    title: string,
    {
      monitored,
      hasFile = true,
      source = "aurral",
    }: { monitored: boolean; hasFile?: boolean; source?: string },
  ) => {
    const track = store.upsertLibraryTrack({
      identityKey: `track-status:${title}`,
      title,
      monitored,
    });
    store.linkLibraryAlbumTrack({ albumId, trackId: track.id });
    if (hasFile) {
      store.upsertLibraryMediaFile({
        trackId: track.id,
        albumId,
        source,
        path: `/track-status/${title}.flac`,
      });
    }
    return track;
  };

  const watchedOnWatched = addTrack(watchedAlbum.id, "Watched On Watched", { monitored: true });
  const unwatchedOnWatched = addTrack(watchedAlbum.id, "Unwatched On Watched", {
    monitored: false,
  });
  const watchedOnUnwatched = addTrack(unwatchedAlbum.id, "Watched On Unwatched", {
    monitored: true,
  });
  addTrack(unwatchedAlbum.id, "Missing On Unwatched", { monitored: false, hasFile: false });
  const unwatchedOnUnwatched = addTrack(unwatchedAlbum.id, "Unwatched On Unwatched", {
    monitored: false,
  });
  const sharedWatched = addTrack(watchedAlbum.id, "Shared Watched", { monitored: true });
  store.linkLibraryAlbumTrack({ albumId: unwatchedAlbum.id, trackId: sharedWatched.id });

  const trackTitles = (status?: LibraryStatus) =>
    getLibraryPage({ kind: "tracks", availableOnly: LIBRARY_VIEW, pageSize: 100, status })
      .items.map((track) => track.title)
      .sort();

  assert.deepEqual(trackTitles("monitored"), [
    "Shared Watched",
    "Watched On Unwatched",
    "Watched On Watched",
  ]);
  assert.deepEqual(trackTitles("unmonitored"), ["Unwatched On Unwatched", "Unwatched On Watched"]);
  assert.deepEqual(trackTitles("missing"), [
    "Shared Watched",
    "Unwatched On Unwatched",
    "Watched On Unwatched",
  ]);

  assert.deepEqual(
    getLibraryTrackQueueIds({ kind: "tracks", status: "monitored", limit: 100 }).trackIds.sort(
      (a, b) => a - b,
    ),
    [watchedOnWatched.id, watchedOnUnwatched.id, sharedWatched.id].sort((a, b) => a - b),
  );
  assert.deepEqual(
    getLibraryTrackQueueIds({ kind: "tracks", status: "unmonitored", limit: 100 }).trackIds.sort(
      (a, b) => a - b,
    ),
    [unwatchedOnWatched.id, unwatchedOnUnwatched.id].sort((a, b) => a - b),
  );
  assert.deepEqual(
    getLibraryTrackQueueIds({ kind: "albums", status: "monitored", limit: 100 }).trackIds.sort(
      (a, b) => a - b,
    ),
    [watchedOnWatched.id, unwatchedOnWatched.id, sharedWatched.id].sort((a, b) => a - b),
  );

  db.prepare(
    "UPDATE library_album_tracks SET monitored = 0 WHERE album_id = ? AND track_id = ?",
  ).run(unwatchedAlbum.id, sharedWatched.id);

  assert.deepEqual(trackTitles("monitored"), [
    "Shared Watched",
    "Watched On Unwatched",
    "Watched On Watched",
  ]);
  assert.deepEqual(trackTitles("unmonitored"), ["Unwatched On Unwatched", "Unwatched On Watched"]);
  assert.deepEqual(
    getLibraryPage({
      kind: "tracks",
      availableOnly: LIBRARY_VIEW,
      pageSize: 100,
      albumId: watchedAlbum.id,
      status: "monitored",
    })
      .items.map((track) => track.title)
      .sort(),
    ["Shared Watched", "Watched On Watched"],
  );
  assert.deepEqual(
    getLibraryPage({
      kind: "tracks",
      availableOnly: LIBRARY_VIEW,
      pageSize: 100,
      albumId: unwatchedAlbum.id,
      status: "unmonitored",
    })
      .items.map((track) => track.title)
      .sort(),
    ["Missing On Unwatched", "Shared Watched", "Unwatched On Unwatched"],
  );
});
