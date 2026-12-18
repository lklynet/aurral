import assert from "node:assert/strict";
import { beforeEach, test } from "vite-plus/test";
import { VARIOUS_ARTISTS_MBID } from "../../lib/artistCredit.ts";
import { resetDatabase, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";

const [
  ,
  { db },
  store,
  { getLibraryPage },
  { artistQueueTracks, getArtistAppearsOnTracks },
  { getArtistLibraryLookup },
  { default: libraryRoutes },
] = await setupIsolatedBackend(
  "library-artist-compilation-appearances",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/libraryQueryService.ts"),
  () => import("../../backend/services/queueTracks.ts"),
  () => import("../../backend/routes/library/handlers/misc.ts"),
  () => import("../../backend/routes/library/index.ts"),
);

const CRAZY_P_MBID = "11111111-1111-4111-8111-111111111111";
const OTHER_CRAZY_P_MBID = "22222222-2222-4222-8222-222222222222";
const LEAD_MBID = "33333333-3333-4333-8333-333333333333";
const GUEST_MBID = "44444444-4444-4444-8444-444444444444";

function seedVariousArtists() {
  return store.upsertLibraryArtist({
    identityKey: `mbid:${VARIOUS_ARTISTS_MBID}`,
    mbid: VARIOUS_ARTISTS_MBID,
    name: "Various Artists",
    syncSearch: false,
  });
}

function addAlbumTrack({
  albumId,
  trackIdentityKey,
  title,
  artistName = null,
  artistMbid = null,
  artistMbids = null,
  trackMbid = null,
  filePath,
  available = true,
  discNumber = 1,
  trackNumber = 1,
}: {
  albumId: number;
  trackIdentityKey: string;
  title: string;
  artistName?: string | null;
  artistMbid?: string | null;
  artistMbids?: string[] | null;
  trackMbid?: string | null;
  filePath: string;
  available?: boolean;
  discNumber?: number;
  trackNumber?: number;
}) {
  const track = store.upsertLibraryTrack({
    identityKey: trackIdentityKey,
    mbid: trackMbid,
    title,
    artistName,
    artistMbid,
    artistMbids,
    syncSearch: false,
  });
  store.linkLibraryAlbumTrack({ albumId, trackId: track.id, discNumber, trackNumber });
  store.upsertLibraryMediaFile({
    trackId: track.id,
    albumId,
    source: "readonly",
    path: filePath,
    format: "flac",
    durationMs: 340_000,
    available,
  });
  return track;
}

beforeEach(() => resetDatabase(db));

test("compilation-only artist surfaces both compilation copies without moving albums off Various Artists", async () => {
  const va = seedVariousArtists();
  const bargrooves = store.upsertLibraryAlbum({
    identityKey: "album:bargrooves-3",
    artistId: va.id,
    title: "Bargrooves Summer Sessions Deluxe Vol. 3",
    albumArtist: "Various Artists",
    syncSearch: false,
  });
  const omLounge = store.upsertLibraryAlbum({
    identityKey: "album:om-lounge-12",
    artistId: va.id,
    title: "Om Lounge Vol. 12",
    albumArtist: "Various Artists",
    syncSearch: false,
  });

  addAlbumTrack({
    albumId: bargrooves.id,
    trackIdentityKey: "recording:heartbreaker",
    trackMbid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    title: "Heartbreaker",
    artistName: "Crazy P",
    artistMbid: CRAZY_P_MBID,
    filePath: "/readonly/Various Artists/Bargrooves/01 Heartbreaker.flac",
  });
  addAlbumTrack({
    albumId: omLounge.id,
    trackIdentityKey: "recording:heartbreaker",
    trackMbid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    title: "Heartbreaker",
    artistName: "Crazy P",
    artistMbid: CRAZY_P_MBID,
    filePath: "/readonly/Various Artists/Om Lounge/05 Heartbreaker.flac",
    trackNumber: 5,
  });
  addAlbumTrack({
    albumId: omLounge.id,
    trackIdentityKey: "track:missing-comp-file",
    title: "Unavailable Cut",
    artistName: "Crazy P",
    artistMbid: CRAZY_P_MBID,
    filePath: "/readonly/Various Artists/Om Lounge/06 Unavailable.flac",
    available: false,
    trackNumber: 6,
  });

  const lookup = getArtistLibraryLookup(CRAZY_P_MBID);
  assert.equal(lookup.exists, false);
  assert.equal(lookup.libraryArtistId, null);
  assert.deepEqual(lookup.albums, []);
  assert.deepEqual(lookup.ownedAlbums, []);
  assert.deepEqual(
    lookup.appearsOnTracks.map((track) => ({
      title: track.title,
      album: track.album,
      albumArtist: track.albumArtist,
      libraryAlbumId: track.libraryAlbumId,
    })),
    [
      {
        title: "Heartbreaker",
        album: "Bargrooves Summer Sessions Deluxe Vol. 3",
        albumArtist: "Various Artists",
        libraryAlbumId: bargrooves.id,
      },
      {
        title: "Heartbreaker",
        album: "Om Lounge Vol. 12",
        albumArtist: "Various Artists",
        libraryAlbumId: omLounge.id,
      },
    ],
  );
  assert.equal(lookup.ownedTracks.length, 2);
  assert.deepEqual(
    artistQueueTracks(CRAZY_P_MBID).map((track) => track.title),
    ["Heartbreaker"],
  );

  const response = await libraryRoutes.request(`/library/lookup/${CRAZY_P_MBID}`);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { appearsOnTracks: { album: string }[] };
  assert.deepEqual(
    body.appearsOnTracks.map((track) => track.album),
    ["Bargrooves Summer Sessions Deluxe Vol. 3", "Om Lounge Vol. 12"],
  );
});

test("name fallback matches untagged compilation tracks and never collides with a different MBID", async () => {
  const va = seedVariousArtists();
  const comp = store.upsertLibraryAlbum({
    identityKey: "album:comp-untagged",
    artistId: va.id,
    title: "Late Night Tales",
    albumArtist: "Various Artists",
    syncSearch: false,
  });

  addAlbumTrack({
    albumId: comp.id,
    trackIdentityKey: "track:untagged-crazy-p",
    title: "Sun Science",
    artistName: "Crazy P",
    artistMbid: null,
    filePath: "/readonly/Various Artists/Late Night Tales/01 Sun Science.flac",
  });
  addAlbumTrack({
    albumId: comp.id,
    trackIdentityKey: "track:other-crazy-p",
    title: "Wrong Artist",
    artistName: "Crazy P",
    artistMbid: OTHER_CRAZY_P_MBID,
    filePath: "/readonly/Various Artists/Late Night Tales/02 Wrong Artist.flac",
    trackNumber: 2,
  });

  const response = await libraryRoutes.request(
    `/library/lookup/${CRAZY_P_MBID}?artistName=${encodeURIComponent("Crazy P")}`,
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { appearsOnTracks: { title: string }[] };
  assert.deepEqual(
    body.appearsOnTracks.map((track) => track.title),
    ["Sun Science"],
  );

  const unmatchedArtist = store.upsertLibraryArtist({
    identityKey: "artist:unmatched-crazy-p",
    mbid: null,
    name: "Crazy P",
    syncSearch: false,
  });
  const appearancesResponse = await libraryRoutes.request(
    `/library/artists/${unmatchedArtist.id}/appearances`,
  );
  assert.equal(appearancesResponse.status, 200);
  const appearances = (await appearancesResponse.json()) as { tracks: { title: string }[] };
  assert.deepEqual(
    appearances.tracks.map((track) => track.title),
    ["Sun Science", "Wrong Artist"],
  );
  const missingArtist = await libraryRoutes.request("/library/artists/999999/appearances");
  assert.equal(missingArtist.status, 404);
});

test("library artist tracks, appearances, and queue include secondary MBIDs and compilations while excluding own and credited albums", async () => {
  const va = seedVariousArtists();
  const lead = store.upsertLibraryArtist({
    identityKey: `mbid:${LEAD_MBID}`,
    mbid: LEAD_MBID,
    name: "Carpenter Brut",
    syncSearch: false,
  });
  const guest = store.upsertLibraryArtist({
    identityKey: `mbid:${GUEST_MBID}`,
    mbid: GUEST_MBID,
    name: "Danger",
    syncSearch: false,
  });

  const ownAlbum = store.upsertLibraryAlbum({
    identityKey: "album:danger-own",
    artistId: guest.id,
    title: "09/14 - 18/14",
    albumArtist: "Danger",
    syncSearch: false,
  });
  addAlbumTrack({
    albumId: ownAlbum.id,
    trackIdentityKey: "track:danger-own",
    title: "11h30",
    artistName: "Danger",
    artistMbid: GUEST_MBID,
    filePath: "/readonly/Danger/09-14/01 11h30.flac",
  });

  const creditedAlbum = store.upsertLibraryAlbum({
    identityKey: "album:furi",
    artistId: lead.id,
    title: "Furi",
    albumArtist: "Carpenter Brut & Danger",
    syncSearch: false,
  });
  store.setLibraryAlbumCredits(creditedAlbum.id, [LEAD_MBID, GUEST_MBID]);
  addAlbumTrack({
    albumId: creditedAlbum.id,
    trackIdentityKey: "track:furi-danger",
    title: "6:24",
    artistName: "Danger",
    artistMbid: GUEST_MBID,
    filePath: "/readonly/Carpenter Brut/Furi/01 624.flac",
  });

  const leadAlbum = store.upsertLibraryAlbum({
    identityKey: "album:leather-teeth",
    artistId: lead.id,
    title: "Leather Teeth",
    albumArtist: "Carpenter Brut",
    syncSearch: false,
  });
  const guestTrack = addAlbumTrack({
    albumId: leadAlbum.id,
    trackIdentityKey: "track:leather-guest",
    title: "Hairspray Hurricane",
    artistName: "Carpenter Brut feat. Danger",
    artistMbids: [LEAD_MBID, GUEST_MBID],
    filePath: "/readonly/Carpenter Brut/Leather Teeth/02 Hairspray Hurricane.flac",
    trackNumber: 2,
  });

  const vaAlbum = store.upsertLibraryAlbum({
    identityKey: "album:synth-comp",
    artistId: va.id,
    title: "Synthwave Anthology",
    albumArtist: "Various Artists",
    syncSearch: false,
  });
  addAlbumTrack({
    albumId: vaAlbum.id,
    trackIdentityKey: "track:va-danger",
    title: "4h30",
    artistName: "Danger",
    artistMbid: GUEST_MBID,
    filePath: "/readonly/Various Artists/Synthwave/01 4h30.flac",
  });

  const albumPage = getLibraryPage({ kind: "albums", artistId: guest.id, pageSize: 20 });
  assert.deepEqual(albumPage.items.map((album) => album.title).sort(), ["09/14 - 18/14", "Furi"]);

  const trackPage = getLibraryPage({
    kind: "tracks",
    artistId: guest.id,
    pageSize: 20,
    availableOnly: true,
  });
  assert.deepEqual(trackPage.items.map((track) => track.title).sort(), [
    "11h30",
    "4h30",
    "6:24",
    "Hairspray Hurricane",
  ]);

  const appearancesResponse = await libraryRoutes.request(
    `/library/artists/${guest.id}/appearances`,
  );
  assert.equal(appearancesResponse.status, 200);
  const appearances = (await appearancesResponse.json()) as {
    tracks: { title: string; album: string; albumArtist: string | null }[];
  };
  assert.deepEqual(
    appearances.tracks.map(({ title, album, albumArtist }) => ({ title, album, albumArtist })),
    [
      { title: "4h30", album: "Synthwave Anthology", albumArtist: "Various Artists" },
      { title: "Hairspray Hurricane", album: "Leather Teeth", albumArtist: "Carpenter Brut" },
    ],
  );

  assert.deepEqual(
    artistQueueTracks(GUEST_MBID).map((track) => track.title),
    ["11h30", "4h30", "Hairspray Hurricane"],
  );

  assert.deepEqual(
    getArtistAppearsOnTracks({ artistId: va.id, mbid: VARIOUS_ARTISTS_MBID, name: va.name }),
    [],
  );

  db.prepare(
    "UPDATE library_tracks SET artist_mbid = NULL, artist_mbids_json = NULL WHERE id = ?",
  ).run(guestTrack.id);
  assert.deepEqual(
    getArtistAppearsOnTracks({ artistId: guest.id, mbid: GUEST_MBID, name: guest.name }).map(
      (track) => track.title,
    ),
    ["4h30"],
  );
});
