import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { releasePlaylistTrack } from "../../frontend/src/utils/releasePlaylistTracks.ts";
import type { ReleaseGroupTrack } from "../../frontend/src/utils/api/endpoints/artists.ts";

const release = { id: "group-1", title: "Dopamine", "first-release-date": "2024-02-09" };
const track = (fields: Partial<ReleaseGroupTrack>) =>
  ({
    id: "recording-1",
    mbid: "recording-1",
    title: "Hourglass",
    trackNumber: 8,
    discNumber: 1,
    length: 200_000,
    releaseMbid: "release-1",
    ...fields,
  }) as ReleaseGroupTrack;

test("an album track keeps its album, edition and place when saved to a playlist", () => {
  const saved = releasePlaylistTrack(release, track({}), "Normandie", "artist-1");
  assert.deepEqual(
    [saved.albumName, saved.albumMbid, saved.releaseMbid, saved.releaseYear, saved.trackMbid],
    ["Dopamine", "group-1", "release-1", "2024", "recording-1"],
  );
  assert.deepEqual([saved.discNumber, saved.trackNumber, saved.durationMs], [1, 8, 200_000]);
  assert.equal(saved.artistName, "Normandie");
});

test("a compilation track is saved under its performer", () => {
  const saved = releasePlaylistTrack(
    release,
    track({ credits: [{ name: "Normandie", mbid: "artist-1", joinPhrase: "" }] }),
    "Various Artists",
    "89ad4ac3-39f7-470e-963a-56509c546377",
  );
  assert.equal(saved.artistName, "Normandie");
});
