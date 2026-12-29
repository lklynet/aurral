import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  musicBrainzAlbumMenuItem,
  musicBrainzAlbumMenuItemForAlbum,
  musicBrainzAlbumUrl,
} from "../../frontend/src/utils/musicBrainzLink.ts";

const releaseMbid = "11111111-1111-4111-8111-111111111111";
const releaseGroupMbid = "22222222-2222-4222-8222-222222222222";

test("musicBrainzAlbumUrl prefers the release MBID of the displayed edition", () => {
  assert.equal(
    musicBrainzAlbumUrl(releaseMbid, releaseGroupMbid),
    `https://musicbrainz.org/release/${releaseMbid}`,
  );
});

test("musicBrainzAlbumUrl falls back to the release group MBID", () => {
  assert.equal(
    musicBrainzAlbumUrl(null, releaseGroupMbid),
    `https://musicbrainz.org/release-group/${releaseGroupMbid}`,
  );
  assert.equal(
    musicBrainzAlbumUrl(undefined, releaseGroupMbid),
    `https://musicbrainz.org/release-group/${releaseGroupMbid}`,
  );
  assert.equal(
    musicBrainzAlbumUrl("", releaseGroupMbid),
    `https://musicbrainz.org/release-group/${releaseGroupMbid}`,
  );
  // A legacy Library album can carry the group MBID in its release field.
  assert.equal(
    musicBrainzAlbumUrl(releaseGroupMbid, releaseGroupMbid),
    `https://musicbrainz.org/release-group/${releaseGroupMbid}`,
  );
});

test("musicBrainzAlbumUrl returns null without any MBID", () => {
  assert.equal(musicBrainzAlbumUrl(null, null), null);
  assert.equal(musicBrainzAlbumUrl(undefined, undefined), null);
  assert.equal(musicBrainzAlbumUrl("", ""), null);
  assert.equal(musicBrainzAlbumUrl("  ", null), null);
});

test("musicBrainzAlbumMenuItemForAlbum follows the displayed edition", () => {
  const libraryMbid = "33333333-3333-4333-8333-333333333333";
  const previewMbid = "44444444-4444-4444-8444-444444444444";
  // Previewing another edition links to that edition, not the Library one.
  assert.equal(
    musicBrainzAlbumMenuItemForAlbum({
      editions: { viewing: { id: previewMbid }, previewRelease: previewMbid },
      libraryAlbum: { mbid: libraryMbid },
      releaseGroupMbid,
    })?.href,
    `https://musicbrainz.org/release/${previewMbid}`,
  );
  // Without edition data the Library album's release MBID wins.
  assert.equal(
    musicBrainzAlbumMenuItemForAlbum({
      editions: {},
      libraryAlbum: { mbid: libraryMbid },
      releaseGroupMbid,
    })?.href,
    `https://musicbrainz.org/release/${libraryMbid}`,
  );
  // Discover albums have no Library release: fall back to the group.
  assert.equal(
    musicBrainzAlbumMenuItemForAlbum({
      editions: {},
      libraryAlbum: null,
      releaseGroupMbid,
    })?.href,
    `https://musicbrainz.org/release-group/${releaseGroupMbid}`,
  );
  assert.equal(
    musicBrainzAlbumMenuItemForAlbum({
      editions: {},
      libraryAlbum: null,
      releaseGroupMbid: null,
    }),
    null,
  );
});

test("musicBrainzAlbumMenuItem is an external link item or omitted", () => {
  const item = musicBrainzAlbumMenuItem(releaseMbid, releaseGroupMbid);
  assert.equal(item?.id, "musicbrainz");
  assert.equal(item?.label, "View on MusicBrainz");
  assert.equal(item?.href, `https://musicbrainz.org/release/${releaseMbid}`);
  assert.equal(musicBrainzAlbumMenuItem(null, null), null);
});
