import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { setupIsolatedBackend } from "../helpers/backendTestHarness.ts";

const [, store, { toQueueTracks }] = await setupIsolatedBackend(
  "library-queue-tracks",
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/queueTracks.ts"),
);

test("queue tracks link to the library artist and its MBID only when the track is credited to them", () => {
  const artist = store.upsertLibraryArtist({
    identityKey: "artist:Massive Attack",
    name: "Massive Attack",
    mbid: "10adbe5e-a2c0-4bf3-8249-2b4cbf6e6ca8",
  });
  const album = store.upsertLibraryAlbum({
    identityKey: "album:Mezzanine",
    artistId: artist.id,
    title: "Mezzanine",
  });
  const [own, guest] = ["massive attack", "Elizabeth Fraser"].map((artistName, index) => {
    const track = store.upsertLibraryTrack({
      identityKey: `track:${index}`,
      title: `Track ${index}`,
      artistName,
    });
    store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: index + 1 });
    store.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path: `/music/${index}.flac`,
      format: "flac",
    });
    return track;
  });

  const tracks = toQueueTracks([own!.id, guest!.id]);

  assert.deepEqual(
    tracks.map((track) => [track.libraryArtistId, track.artistMbid]),
    [
      [artist.id, artist.mbid],
      [null, null],
    ],
  );
});

test("compilation and featured tracks keep their own artist MBID and resolve libraryArtistId when owned", async () => {
  const va = store.upsertLibraryArtist({
    identityKey: "mbid:89ad4ac3-39f7-470e-963a-56509c546377",
    name: "Various Artists",
    mbid: "89ad4ac3-39f7-470e-963a-56509c546377",
  });
  const compilation = store.upsertLibraryAlbum({
    identityKey: "release-group:11111111-1111-4111-8111-111111111111",
    artistId: va.id,
    title: "Grand Theft Auto VI: The Album",
    albumArtist: "Various Artists",
  });
  const cartiMbid = "2baf3276-ed6a-4349-8d2e-f4601e7b2167";
  const justiceMbid = "860b2707-1111-4111-8111-111111111111";
  const mcdonaldMbid = "cacbe57b-2222-4222-8222-222222222222";

  const cartiTrack = store.upsertLibraryTrack({
    identityKey: "recording:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    mbid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    title: "AHH YEA",
    artistName: "Playboi Carti",
    artistMbids: [cartiMbid],
  });
  store.linkLibraryAlbumTrack({ albumId: compilation.id, trackId: cartiTrack.id, trackNumber: 1 });
  store.upsertLibraryMediaFile({
    trackId: cartiTrack.id,
    albumId: compilation.id,
    source: "aurral",
    path: "/music/Various Artists/GTA VI/01.flac",
    format: "flac",
  });

  const justice = store.upsertLibraryArtist({
    identityKey: `mbid:${justiceMbid}`,
    name: "Justice",
    mbid: justiceMbid,
  });
  const justiceAlbum = store.upsertLibraryAlbum({
    identityKey: "release-group:22222222-2222-4222-8222-222222222222",
    artistId: justice.id,
    title: "Hyperdrama",
  });
  const featuredTrack = store.upsertLibraryTrack({
    identityKey: "recording:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    mbid: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    title: "Starting from Zero",
    artistName: "Justice feat. Michael McDonald",
    artistMbids: [justiceMbid, mcdonaldMbid],
  });
  store.linkLibraryAlbumTrack({
    albumId: justiceAlbum.id,
    trackId: featuredTrack.id,
    trackNumber: 1,
  });
  store.upsertLibraryMediaFile({
    trackId: featuredTrack.id,
    albumId: justiceAlbum.id,
    source: "aurral",
    path: "/music/Justice/Hyperdrama/01.flac",
    format: "flac",
  });

  assert.deepEqual(
    toQueueTracks([cartiTrack.id, featuredTrack.id]).map((track) => [
      track.artist,
      track.artistMbid,
      track.artistMbids,
      track.libraryArtistId,
    ]),
    [
      ["Playboi Carti", cartiMbid, [cartiMbid], null],
      ["Justice feat. Michael McDonald", justiceMbid, [justiceMbid, mcdonaldMbid], justice.id],
    ],
  );

  const carti = store.upsertLibraryArtist({
    identityKey: `mbid:${cartiMbid}`,
    name: "Playboi Carti",
    mbid: cartiMbid,
  });
  assert.deepEqual(
    toQueueTracks([cartiTrack.id]).map((track) => [track.artistMbid, track.libraryArtistId]),
    [[cartiMbid, carti.id]],
  );

  const untaggedComp = store.upsertLibraryTrack({
    identityKey: "recording:cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    title: "Untagged Cut",
    artistName: null,
  });
  const vaRepeatedComp = store.upsertLibraryTrack({
    identityKey: "recording:dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    title: "VA Repeated Cut",
    artistName: "Various Artists",
  });
  for (const [index, entry] of [untaggedComp, vaRepeatedComp].entries()) {
    store.linkLibraryAlbumTrack({
      albumId: compilation.id,
      trackId: entry.id,
      trackNumber: index + 2,
    });
    store.upsertLibraryMediaFile({
      trackId: entry.id,
      albumId: compilation.id,
      source: "aurral",
      path: `/music/Various Artists/GTA VI/0${index + 2}.flac`,
      format: "flac",
    });
  }
  assert.deepEqual(
    toQueueTracks([untaggedComp.id, vaRepeatedComp.id]).map((track) => [
      track.artistMbid,
      track.libraryArtistId,
    ]),
    [
      [null, null],
      [null, null],
    ],
  );

  const { getLibraryForArtistReferences } =
    await import("../../backend/services/libraryQueryService.ts");
  const { buildLibraryReadModel } = await import("../../backend/services/libraryReadModel.ts");
  const readModel = buildLibraryReadModel(
    getLibraryForArtistReferences({ references: [va.mbid], source: "all", availableOnly: true }),
  );
  const readTrack = readModel.tracks.find((entry) => entry.id === cartiTrack.id);
  assert.equal(readTrack?.artistMbid, cartiMbid);
  assert.deepEqual(readTrack?.artistMbids, [cartiMbid]);
  assert.equal(readTrack?.libraryArtistId, carti.id);
});
