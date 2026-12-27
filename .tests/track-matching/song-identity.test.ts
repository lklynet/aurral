import { afterAll, beforeEach, test } from "vite-plus/test";
import assert from "node:assert/strict";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  store,
  { findLibraryCopies, resolveLibraryTracks },
  { matchLibraryRecord },
  { mapRequest },
  { findLibraryAlbumTrack },
  { compareSongs },
] = await setupIsolatedBackend(
  "song-identity",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/libraryTrackLookup.ts"),
  () => import("../../backend/services/libraryFiles/libraryMatch.ts"),
  () => import("../../backend/services/releaseManifest.ts"),
  () => import("../../backend/services/libraryStore/entities.ts"),
  () => import("../../backend/services/trackMatching/songIdentity.ts"),
);

beforeEach(() => resetDatabase(db));
afterAll(() => cleanupIsolatedState(isolatedState));

const LENGTH_MS = 200_000;

// One spelling of the song's name for another, or a remaster of it.
const SPELLINGS = [
  ["Don't Stop", "Don’t Stop"],
  ["Don't Stop", "Dont Stop"],
  ["Rock & Roll", "Rock and Roll"],
  ["Déjà Vu", "Deja Vu"],
  ["Anti-Hero", "Antihero"],
  ["Hey Jude", "Hey Jude - Remastered 2015"],
  ["Hey Jude", "Hey Jude (2015 Remaster)"],
  ["東京", "東京"],
  ["...", "..."],
] as const;

// Names that differ by a guest or a label for the original recording.
const LABELS = [
  ["Get Lucky", "Get Lucky (feat. Pharrell Williams)"],
  ["Get Lucky", "Get Lucky feat. Pharrell Williams"],
  ["Get Lucky", "Get Lucky (with Pharrell Williams)"],
  ["Get Lucky (feat. Pharrell)", "Get Lucky (feat. Pharrell Williams)"],
  ["Strobe", "Strobe (Original Mix)"],
  ["Song", "Song (Album Version)"],
  ["Song", "Song (Album Mix)"],
  ["Song", "Song - Original Version"],
] as const;

const DIFFERENT = [
  ["Hey Jude", "Hey Jude (Live)"],
  ["Hey Jude", "Hey Jude - Live at Wembley"],
  ["Get Lucky", "Get Lucky - Radio Edit"],
  ["Blue", "Blue (Acoustic)"],
  ["Blue", "Blue (Instrumental)"],
  ["Blue", "Blue (Demo)"],
  ["Blue", "Blue (Someone Remix)"],
  ["Song", "Song (Extended Mix)"],
  ["Song", "Song (Alternate Mix)"],
  ["Song", "Song (Slowed + Reverb)"],
  ["Song (Clean)", "Song (Explicit)"],
  ["Song, Pt. 1", "Song, Pt. 2"],
  ["Song (Part I)", "Song (Part II)"],
  ["Symphony No. 5", "Symphony No. 6"],
  ["Despacito (feat. Justin Bieber)", "Despacito (feat. Daddy Yankee)"],
  ["Intro", "Interlude"],
] as const;

// Close enough that only a shared place on one album can settle it.
const UNSURE = [
  ["Figa", "Figa (Trinix Version)"],
  ["Love Me", "Love Me Do"],
  ["Colour of Love", "Color of Love"],
] as const;

const bothWays = (pairs: readonly (readonly [string, string])[]) =>
  pairs.flatMap(([left, right]) => [[left, right] as const, [right, left] as const]);

test("two names are the same song, another song, or unsure, whichever comes first", () => {
  const verdict = (left: string, right: string, length: number | null = LENGTH_MS) =>
    compareSongs({ title: left, durationMs: length }, { title: right, durationMs: length });
  for (const [left, right] of bothWays(SPELLINGS)) {
    assert.equal(verdict(left, right), "same", `${left} / ${right}`);
    assert.equal(verdict(left, right, null), "same", `${left} / ${right} without lengths`);
  }
  for (const [left, right] of bothWays(LABELS)) {
    assert.equal(verdict(left, right), "same", `${left} / ${right}`);
    assert.equal(verdict(left, right, null), "unsure", `${left} / ${right} without lengths`);
  }
  for (const [left, right] of bothWays(DIFFERENT))
    assert.equal(verdict(left, right), "different", `${left} / ${right}`);
  for (const [left, right] of bothWays(UNSURE))
    assert.equal(verdict(left, right), "unsure", `${left} / ${right}`);
  assert.equal(verdict("", ""), "unsure");
});

test("lengths and ISRCs that disagree tell apart songs with one name", () => {
  const song = { title: "Song", durationMs: LENGTH_MS, isrc: "DEE862500603" };
  assert.equal(compareSongs(song, { ...song, durationMs: LENGTH_MS + 10_000 }), "same");
  assert.equal(compareSongs(song, { ...song, durationMs: LENGTH_MS + 10_001 }), "different");
  assert.equal(compareSongs(song, { ...song, isrc: "FXR752404399" }), "different");
  assert.equal(compareSongs(song, { ...song, isrc: null }), "same");
});

function seedSong(title: string) {
  const artist = store.upsertLibraryArtist({ identityKey: "name:artist", name: "Artist" });
  const album = store.upsertLibraryAlbum({
    identityKey: "name:artist:album",
    artistId: artist.id,
    title: "Album",
  });
  const track = store.upsertLibraryTrack({
    identityKey: "name:artist:album:song",
    title,
    artistName: "Artist",
  });
  store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 3 });
  store.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "aurral",
    path: "/music/Artist/Album/03 - Song.flac",
    format: "flac",
    durationMs: LENGTH_MS,
    available: true,
  });
}

// What each feature says when the Library has `title` and something asks for
// `wanted` by the same artist, on the same album, at the same place and length.
function answers(title: string, wanted: string) {
  resetDatabase(db);
  seedSong(title);
  const track = {
    artistName: "Artist",
    trackName: wanted,
    albumName: "Album",
    durationMs: LENGTH_MS,
  };
  return {
    playsLibraryFile: Boolean(resolveLibraryTracks([track])[0]),
    reusesLibraryFile: findLibraryCopies(track).length > 0,
    scansAsOneTrack: Boolean(
      findLibraryAlbumTrack("name:artist:album", {
        title: wanted,
        discNumber: 1,
        trackNumber: 3,
        durationMs: LENGTH_MS,
      }),
    ),
    importsAsOneTrack: Boolean(
      matchLibraryRecord({
        artistName: "Artist",
        artistMbid: null,
        albumName: "Album",
        albumMbid: null,
        releaseGroupMbid: null,
        title: wanted,
        trackKey: "name:artist:album:wanted",
        trackMbid: null,
        releaseTrackMbid: null,
        trackNumber: 3,
        discNumber: 1,
      }).track,
    ),
    fillsAlbumTrack:
      mapRequest(
        {
          tracks: [
            {
              title,
              trackNumber: 3,
              discNumber: 1,
              recordingMbid: "",
              recordingMbidAliases: [],
            },
          ],
        },
        [{ id: "job", artistName: "Artist", trackName: wanted, trackNumber: 3, discNumber: 1 }],
      ).wanted.size === 1,
  };
}

const everyFeature = (answer: boolean) => ({
  playsLibraryFile: answer,
  reusesLibraryFile: answer,
  scansAsOneTrack: answer,
  importsAsOneTrack: answer,
  fillsAlbumTrack: answer,
});

test("every feature agrees on whether the Library has a song", () => {
  // A title of only punctuation has no letters to look a Library song up by.
  for (const [title, wanted] of bothWays(SPELLINGS.filter(([name]) => name !== "..."))) {
    assert.deepEqual(answers(title, wanted), everyFeature(true), `${title} / ${wanted}`);
  }
  for (const [title, wanted] of bothWays(LABELS)) {
    // Imports don't know a file's length yet, so they leave these to the scan.
    assert.deepEqual(
      answers(title, wanted),
      { ...everyFeature(true), importsAsOneTrack: false },
      `${title} / ${wanted}`,
    );
  }
  for (const [title, wanted] of bothWays(DIFFERENT)) {
    assert.deepEqual(answers(title, wanted), everyFeature(false), `${title} / ${wanted}`);
  }
  // Only the album's own tracklist can say that these are one song.
  for (const [title, wanted] of bothWays(UNSURE)) {
    assert.deepEqual(
      answers(title, wanted),
      { ...everyFeature(false), scansAsOneTrack: true, fillsAlbumTrack: true },
      `${title} / ${wanted}`,
    );
  }
});
