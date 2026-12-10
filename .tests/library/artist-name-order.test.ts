import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import { db } from "../../backend/config/db-sqlite.ts";
import {
  linkLibraryAlbumTrack,
  upsertLibraryAlbum,
  upsertLibraryArtist,
  upsertLibraryTrack,
} from "../../backend/services/libraryMediaStore.ts";
import { getLibraryPage } from "../../backend/services/libraryQueryService.ts";

test("library artist name sort uses the displayed name, not the sort name", () => {
  const key = `artist-name-order:${process.pid}:${Date.now()}`;
  const fixtures = [
    { name: "Eric Clapton", sortName: "Clapton, Eric" },
    { name: "Phil Collins", sortName: "Collins, Phil" },
    { name: "Olivia Dean", sortName: "Dean, Olivia" },
    { name: "DJ Goja", sortName: "DJ Goja" },
    { name: "Fleetwood Mac", sortName: "Fleetwood Mac" },
    { name: "Glass Animals", sortName: "Glass Animals" },
  ];
  const artistIds: number[] = [];
  const albumIds: number[] = [];
  const trackIds: number[] = [];

  try {
    for (const [index, fixture] of fixtures.entries()) {
      const artist = upsertLibraryArtist({
        identityKey: `${key}:artist:${index}`,
        name: fixture.name,
        sortName: fixture.sortName,
      });
      const album = upsertLibraryAlbum({
        identityKey: `${key}:album:${index}`,
        artistId: artist.id,
        title: `${fixture.name} Album`,
      });
      const track = upsertLibraryTrack({
        identityKey: `${key}:track:${index}`,
        title: `${fixture.name} Song`,
        artistName: fixture.name,
      });
      linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
      artistIds.push(artist.id);
      albumIds.push(album.id);
      trackIds.push(track.id);
    }

    const page = getLibraryPage({ kind: "artists", pageSize: 100, sort: "name" });

    assert.deepEqual(
      page.items.map((artist) => artist.name),
      ["DJ Goja", "Eric Clapton", "Fleetwood Mac", "Glass Animals", "Olivia Dean", "Phil Collins"],
    );
  } finally {
    for (const [kind, ids] of [
      ["artist", artistIds],
      ["album", albumIds],
      ["track", trackIds],
    ] as const) {
      if (!ids.length) continue;
      db.prepare(
        `DELETE FROM library_search_documents
         WHERE entity_kind = ? AND entity_id IN (SELECT value FROM json_each(?))`,
      ).run(kind, JSON.stringify(ids));
    }
    if (trackIds.length) {
      db.prepare(
        "DELETE FROM library_album_tracks WHERE track_id IN (SELECT value FROM json_each(?))",
      ).run(JSON.stringify(trackIds));
      db.prepare("DELETE FROM library_tracks WHERE id IN (SELECT value FROM json_each(?))").run(
        JSON.stringify(trackIds),
      );
    }
    if (albumIds.length) {
      db.prepare("DELETE FROM library_albums WHERE id IN (SELECT value FROM json_each(?))").run(
        JSON.stringify(albumIds),
      );
    }
    if (artistIds.length) {
      db.prepare("DELETE FROM library_artists WHERE id IN (SELECT value FROM json_each(?))").run(
        JSON.stringify(artistIds),
      );
    }
  }
});
