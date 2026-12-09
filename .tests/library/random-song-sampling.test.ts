import assert from "node:assert/strict";
import { afterAll, beforeAll, test, vi } from "vite-plus/test";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [isolatedState, { db }, queryService, libraryStore] = await setupIsolatedBackend(
  "random-song-sampling",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/libraryQueryService.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
);

beforeAll(() => {
  resetDatabase(db);
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("random songs are sampled across the library instead of one id block", () => {
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "random-scatter:artist",
    name: "Random Scatter Artist",
  });
  const addAlbum = (name: string) => {
    const album = libraryStore.upsertLibraryAlbum({
      identityKey: `random-scatter:album:${name}`,
      artistId: artist.id,
      title: `Random Scatter ${name}`,
    });
    for (let index = 0; index < 40; index += 1) {
      const track = libraryStore.upsertLibraryTrack({
        identityKey: `random-scatter:${name}:${index}`,
        title: `Random Scatter ${name} ${String(index).padStart(2, "0")}`,
        artistName: artist.name,
      });
      libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id });
      libraryStore.upsertLibraryMediaFile({
        trackId: track.id,
        albumId: album.id,
        source: "aurral",
        path: `/tmp/random-scatter/${name}/${index}.flac`,
      });
    }
    return album;
  };
  addAlbum("A");
  addAlbum("B");

  // The first draw lands at track id 1. With one pivot, the old code read the
  // next 20 ids in order, which are all from album A.
  const random = vi.spyOn(Math, "random").mockReturnValueOnce(0);
  let seed = 7;
  random.mockImplementation(() => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  });

  const prepare = vi.spyOn(db, "prepare");
  const tracks = queryService.getLibraryTrackPage({
    availableOnly: true,
    random: true,
    limit: 20,
  }).tracks;
  random.mockRestore();
  const ranFallbackScan = prepare.mock.calls.some(([sql]) => /ORDER BY random\(\)/i.test(sql));
  prepare.mockRestore();

  assert.equal(ranFallbackScan, false);
  assert.equal(tracks.length, 20);
  assert.equal(new Set(tracks.map((track) => track.id)).size, 20);
  const albums = new Set(tracks.flatMap((track) => track.albums.map((entry) => entry.albumId)));
  assert.ok(
    albums.size > 1,
    `expected songs from more than one album, got ${[...albums].join(", ")}`,
  );
});
