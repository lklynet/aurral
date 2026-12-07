import assert from "node:assert/strict";
import { test, afterAll } from "vite-plus/test";

import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { requireFixture } from "../playlists/fixtures.ts";

const [state, { api }, store] = await setupIsolatedBackend(
  "tracks-query",
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
);

const app = signedInAs(undefined).route("/", api);

afterAll(() => cleanupIsolatedState(state));

test("a repeated albumId or releaseGroupMbid is rejected", async () => {
  for (const query of ["albumId=1&albumId=2", "releaseGroupMbid=a&releaseGroupMbid=b"]) {
    const response = await app.request(`/library/tracks?${query}`);
    assert.equal(response.status, 400);
  }
});

test("a single albumId with no matching album lists no tracks", async () => {
  const response = await app.request("/library/tracks?albumId=999");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), []);
});

test("a library album track without a file previews the copy of its own length", async () => {
  const artist = store.upsertLibraryArtist({
    identityKey: "mbid:74444444-4444-4444-8444-444444444444",
    mbid: "74444444-4444-4444-8444-444444444444",
    name: "Plan B",
  });
  const album = store.upsertLibraryAlbum({
    identityKey: "release-group:75555555-5555-4555-8555-555555555555",
    mbid: "75555555-5555-4555-8555-555555555555",
    releaseGroupMbid: "75555555-5555-4555-8555-555555555555",
    artistId: artist.id,
    title: "The Defamation of Strickland Banks",
    albumArtist: "Plan B",
  });
  const track = store.upsertLibraryTrack({
    identityKey: "recording:76666666-6666-4666-8666-666666666666",
    mbid: "76666666-6666-4666-8666-666666666666",
    title: "More Is Enough",
    artistName: "Plan B",
    metadata: { durationMs: 242_000 },
  });
  store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });

  const response = await app.request(
    `/library/tracks?${new URLSearchParams({ albumId: String(album.id), artistName: "Plan B" })}`,
  );
  const [listed] = (await response.json()) as { preview_url: string }[];

  assert.equal(
    requireFixture(listed).preview_url,
    "/api/deezer/preview?artist=Plan+B&track=More+Is+Enough&durationMs=242000",
  );
});
