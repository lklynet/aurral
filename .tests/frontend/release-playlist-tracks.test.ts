import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  releasePlaylistTrack,
  releaseTrackFavorite,
  releaseTrackPayload,
} from "../../frontend/src/utils/releasePlaylistTracks.ts";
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

test("a favorite credits the song's performer, not the album's artist", () => {
  const performer = { name: "Sweet", mbid: "77777777-7777-4777-8777-777777777777" };
  const favorite = (albumArtist: string, mbid: string, credits: ReleaseGroupTrack["credits"]) => {
    const song = track({ mbid: "66666666-6666-4666-8666-666666666666", credits });
    return releaseTrackFavorite(song, releaseTrackPayload(release, song, albumArtist, mbid));
  };
  const various = "89ad4ac3-39f7-470e-963a-56509c546377";
  const composer = "99999999-9999-4999-8999-999999999999";
  const solo = [{ ...performer, joinPhrase: "" }];
  for (const song of [
    favorite("Various Artists", various, solo),
    favorite("Tyler Bates", composer, solo),
  ])
    assert.deepEqual([song?.artistName, song?.artistId], [performer.name, performer.mbid]);
  const uncredited = favorite("Tyler Bates", composer, []);
  assert.deepEqual([uncredited?.artistName, uncredited?.artistId], ["Tyler Bates", composer]);
  assert.equal(favorite("Various Artists", various, [])?.artistId, null);
});
