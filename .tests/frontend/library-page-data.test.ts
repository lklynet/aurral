import { libraryAlbum, libraryTrack, libraryFile } from "./fixtures.ts";
import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { idFor } from "../../backend/services/subsonicLibraryService.ts";

const {
  albumCardMeta,
  canRemoveLibraryTrack,
  favoriteId,
  canRemoveLibraryAlbum,
  getCachedAlbumTracks,
  mergeAlbumTrackPageIntoLibrary,
  newestReleaseFirst,
  releaseTypeOf,
} = await import("../../frontend/src/utils/libraryPageData.ts");
const { queryClient, queryKeys } = await import("../../frontend/src/queryClient.ts");

test("a managed album backed only by read-only files has no delete action", () => {
  const canRemove = (sources: string[], managed = true) =>
    canRemoveLibraryAlbum(libraryAlbum({ managed, sources }));
  assert.equal(canRemove(["readonly"]), false);
  assert.equal(canRemove(["readonly", "friend"]), false);
  assert.equal(canRemove(["readonly", "aurral"]), true);
  assert.equal(canRemove(["aurral"]), true);
  assert.equal(canRemove([]), true);
  assert.equal(canRemove(["aurral"], false), false);
});

test("album track hydration does not rewrite unchanged library state", () => {
  const album = libraryAlbum({ id: 7, trackCount: 0, availableTrackCount: 0 });
  const track = libraryTrack({ id: 8, files: [libraryFile()] });
  const current = { genres: [], artists: [], albums: [album], tracks: [track] };
  const page = { artists: [], albums: [album], tracks: [track] };

  const hydrated = mergeAlbumTrackPageIntoLibrary(current, page, album.id, [track]);
  assert.notStrictEqual(hydrated, current);
  assert.equal(hydrated.albums[0]?.trackCount, 1);
  assert.equal(hydrated.albums[0]?.availableTrackCount, 1);
  assert.strictEqual(mergeAlbumTrackPageIntoLibrary(hydrated, page, album.id, [track]), hydrated);

  const laterPage = libraryTrack({ id: 9, files: [libraryFile()] });
  const full = mergeAlbumTrackPageIntoLibrary(hydrated, page, album.id, [track, laterPage]);
  assert.deepEqual(
    full.tracks.map((entry) => entry.id),
    [8, 9],
  );
});

test("invalidated album track caches fall back to the current library tracks", (t: import("vite-plus/test").TestContext) => {
  t.onTestFinished(() => queryClient.clear());
  const album = libraryAlbum({ id: 7, trackIds: [8, 9] });
  const tracksById = new Map([
    ["8", libraryTrack({ id: 8 })],
    ["9", libraryTrack({ id: 9 })],
  ]);
  const queryKey = queryKeys.libraryAlbumTracks("7", null);
  queryClient.setQueryData(queryKey, { tracks: [{ id: 8 }, { id: 9 }] });

  void queryClient.invalidateQueries({ queryKey, refetchType: "none" });
  tracksById.delete("9");

  assert.deepEqual(getCachedAlbumTracks(album, tracksById), [tracksById.get("8")]);
});

test("favorite ids match the ids the favorites endpoint returns", () => {
  const entities = [
    ["artist", { identityKey: "mbid:artist:4a3c2f0e-0000-4000-8000-000000000000" }],
    ["album", { identityKey: "name:album:sol:the album" }],
    ["song", { identityKey: "name:track:name album:1:1:sol" }],
  ] as const;

  for (const [kind, entity] of entities) {
    assert.equal(favoriteId(kind, entity), idFor(kind, entity.identityKey));
  }
});

test("album cards tell an artist's same-titled releases apart", () => {
  const blue = libraryAlbum({
    title: "Weezer",
    releaseDate: "1994-05-10",
    metadata: { tags: { releasetype: ["album"] } },
  });
  const green = libraryAlbum({
    title: "Weezer",
    releaseDate: "2001-05-15",
    metadata: { albumType: "Album" },
  });
  const single = libraryAlbum({
    title: "Island in the Sun",
    releaseDate: "2001",
    metadata: { tags: { releasetype: ["single"] } },
  });
  const ep = libraryAlbum({ title: "Weezer", metadata: { albumType: "EP" } });

  assert.deepEqual(albumCardMeta(blue, { available: 10, total: 10 }), {
    details: "1994",
    count: "10 tracks",
    partial: false,
  });
  assert.deepEqual(albumCardMeta(green, { available: 9, total: 10 }), {
    details: "2001",
    count: "9/10 tracks",
    partial: true,
  });
  assert.deepEqual(albumCardMeta(single, { available: 1, total: 1 }), {
    details: "Single · 2001",
    count: "1 track",
    partial: false,
  });
  assert.deepEqual(albumCardMeta(ep, { available: 0, total: 0 }), {
    details: "EP",
    count: "0 tracks",
    partial: false,
  });
});

test("release types come from known labels, not built-in object keys", () => {
  assert.equal(releaseTypeOf(libraryAlbum({ metadata: { albumType: "EP" } })), "EP");
  assert.equal(releaseTypeOf(libraryAlbum({ metadata: { releaseType: " Single " } })), "Single");
  assert.equal(releaseTypeOf(libraryAlbum({ metadata: { albumType: "constructor" } })), null);
  assert.equal(releaseTypeOf(libraryAlbum({ metadata: { albumType: "toString" } })), null);
  assert.equal(releaseTypeOf(libraryAlbum({ metadata: { albumType: "Album" } })), null);
});

test("albums without a release year sort after dated albums, newest first", () => {
  const albums = [null, "Unknown", "2011-08-30", "[2011]", "2026-10-01", "30/08/2011", "1998"].map(
    (releaseDate, id) => libraryAlbum({ id, releaseDate }),
  );
  assert.deepEqual(
    albums.toSorted(newestReleaseFirst).map((album) => album.releaseDate),
    ["2026-10-01", "2011-08-30", "1998", null, "Unknown", "[2011]", "30/08/2011"],
  );
});

test("only a missing managed file can be removed until a read-only copy is available", () => {
  const missing = libraryFile({ source: "aurral", available: false });
  const copy = libraryFile({ source: "readonly" });
  assert.equal(canRemoveLibraryTrack(libraryTrack({ files: [missing, copy] })), false);
  assert.equal(canRemoveLibraryTrack(libraryTrack({ files: [missing] })), true);
  assert.equal(
    canRemoveLibraryTrack(libraryTrack({ files: [libraryFile({ source: "aurral" }), copy] })),
    true,
  );
});
