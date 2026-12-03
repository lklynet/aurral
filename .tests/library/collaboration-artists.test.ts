import { test, type TestContext } from "vite-plus/test";
import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ICommonTagsResult } from "music-metadata";
import { db } from "../../backend/config/db-sqlite.ts";
import { getArtistLibraryLookup } from "../../backend/routes/library/handlers/misc.ts";
import { musicbrainzArtistNameCache } from "../../backend/services/apiClients/musicbrainz.ts";
import { scanMusicRoot } from "../../backend/services/libraryFileScanner.ts";
import { scanConfiguredLibrary } from "../../backend/services/libraryIndexService.ts";
import { libraryManager } from "../../backend/services/libraryManager.ts";
import {
  upsertLibraryArtist,
  upsertLibraryTrack,
} from "../../backend/services/libraryMediaStore.ts";
import { getLibraryPage } from "../../backend/services/libraryQueryService.ts";
import { getArtist, idFor } from "../../backend/services/subsonicLibraryService.ts";
import { resolveTrackPerformer, VARIOUS_ARTISTS_MBID } from "../../lib/artistCredit.ts";
import { requireFixture } from "../playlists/fixtures.ts";

const credit = "Carpenter Brut, Danger, The Toxic Avenger, LORN, Scattle, Waveshaper & Kn1ght";

async function createLibrary(t: TestContext, seed: number) {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-collaboration-"));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const id = (kind: string) => `${kind}0000000-0000-4000-8000-${String(seed).padStart(12, "0")}`;
  const lead = id("1");
  const solo = {
    path: path.join(root, "Carpenter Brut", "Trilogy", "01.flac"),
    common: {
      albumArtist: "Carpenter Brut",
      album: "Trilogy",
      title: "Roller Mobster",
      mbAlbumArtistId: [lead],
      mbReleaseGroupId: id("2"),
      mbRecordingId: id("3"),
    },
  };
  const danger = {
    path: path.join(root, "Danger", "09-09-09", "01.flac"),
    common: {
      albumArtist: "Danger",
      album: "09/14 - 18/14",
      title: "11h30",
      mbAlbumArtistId: [id("6")],
      mbReleaseGroupId: id("c"),
      mbRecordingId: id("d"),
    },
  };
  const soundtrack = {
    path: path.join(root, credit, "Furi", "01.flac"),
    common: {
      albumArtist: credit,
      album: "Furi",
      title: "Time to Wake Up",
      mbAlbumArtistId: [lead, ...["6", "7", "8", "9", "a", "b"].map(id)],
      mbReleaseGroupId: id("4"),
      mbRecordingId: id("5"),
    },
  };
  const untagged = {
    path: path.join(root, credit, "Furi", "02.flac"),
    common: {
      ...soundtrack.common,
      title: "Danger",
      mbAlbumArtistId: [],
      mbRecordingId: id("e"),
    },
  };
  const guest = ["Leather Teeth", "Hairspray Hurricane"].map((title, index) => ({
    path: path.join(root, "Carpenter Brut", "Leather Teeth", `0${index + 1}.flac`),
    common: {
      albumArtist: "Carpenter Brut",
      album: "Leather Teeth",
      title,
      mbArtistId: index ? [lead, id("6")] : [lead],
      mbReleaseGroupId: id("f"),
    },
  }));
  for (const { path: filePath } of [solo, danger, soundtrack, untagged, ...guest]) {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, "audio");
  }
  const scan = (files: { path: string; common: Partial<ICommonTagsResult> }[]) =>
    scanMusicRoot({
      rootPath: root,
      filePaths: files.map((file) => file.path),
      force: true,
      syncSearch: false,
      metadataReader: async (filePath) => ({
        common: files.find((file) => file.path === filePath)?.common,
      }),
    });
  const albumOwners = () =>
    db
      .prepare<[string, string, string], { title: string; name: string; mbid: string | null }>(
        `SELECT album.title, artist.name, artist.mbid FROM library_albums AS album
         JOIN library_artists AS artist ON artist.id = album.artist_id
         WHERE album.release_group_mbid IN (?, ?, ?)
         ORDER BY album.title`,
      )
      .all(solo.common.mbReleaseGroupId, soundtrack.common.mbReleaseGroupId, id("f"));
  return { lead, solo, danger, soundtrack, untagged, guest, scan, albumOwners };
}

const titles = (albums: { title?: string | null; name?: string | null }[]) =>
  albums.map((album) => album.title || album.name).sort();

test("a release credited to several artists files under the lead artist without renaming it or creating a fake credit artist", async (t) => {
  const { lead, solo, soundtrack, scan, albumOwners } = await createLibrary(t, 1);

  await scan([solo, soundtrack]);

  assert.deepEqual(albumOwners(), [
    { title: "Furi", name: "Carpenter Brut", mbid: lead },
    { title: "Trilogy", name: "Carpenter Brut", mbid: lead },
  ]);
  const collabAlbum = db
    .prepare<[string], { album_artist: string | null }>(
      "SELECT album_artist FROM library_albums WHERE release_group_mbid = ?",
    )
    .get(soundtrack.common.mbReleaseGroupId);
  assert.equal(collabAlbum?.album_artist, credit);
});

test("a release with one album artist ID does not rename an existing artist, and a full scan links all credited artists once present", async (t) => {
  const { lead, solo, soundtrack, scan, albumOwners } = await createLibrary(t, 2);
  await scan([solo]);
  await scan([{ ...soundtrack, common: { ...soundtrack.common, mbAlbumArtistId: [lead] } }]);
  assert.deepEqual(albumOwners(), [
    { title: "Furi", name: "Carpenter Brut", mbid: lead },
    { title: "Trilogy", name: "Carpenter Brut", mbid: lead },
  ]);
  const collabAlbum = db
    .prepare<[string], { album_artist: string | null }>(
      "SELECT album_artist FROM library_albums WHERE release_group_mbid = ?",
    )
    .get(soundtrack.common.mbReleaseGroupId);
  assert.equal(collabAlbum?.album_artist, credit);

  await scan([soundtrack, solo]);

  assert.deepEqual(albumOwners(), [
    { title: "Furi", name: "Carpenter Brut", mbid: lead },
    { title: "Trilogy", name: "Carpenter Brut", mbid: lead },
  ]);
});

test("a release credited to several artists shows under each credited artist in the library", async (t) => {
  const { lead, solo, danger, soundtrack, scan } = await createLibrary(t, 3);
  await scan([solo, soundtrack]);
  const leadArtist = db
    .prepare<[string], { id: number; identity_key: string }>(
      "SELECT id, identity_key FROM library_artists WHERE mbid = ?",
    )
    .get(lead);
  assert.ok(leadArtist);

  assert.deepEqual(titles((await getArtistLibraryLookup(lead)).albums), ["Furi", "Trilogy"]);
  assert.deepEqual(titles(await libraryManager.getAlbums(leadArtist.id)), ["Furi", "Trilogy"]);
  const page = getLibraryPage({ kind: "albums", artistId: leadArtist.id, pageSize: 10 });
  assert.deepEqual(titles(page.items), ["Furi", "Trilogy"]);
  assert.ok(
    page.items.find((album) => album.title === "Furi")?.creditedArtistMbids?.includes(lead),
  );
  assert.deepEqual(titles(getArtist(idFor("artist", leadArtist.identity_key))?.album ?? []), [
    "Furi",
    "Trilogy",
  ]);
  assert.equal(
    (await getArtistLibraryLookup(requireFixture(danger.common.mbAlbumArtistId[0]))).exists,
    false,
  );

  await scan([danger]);

  assert.deepEqual(
    titles((await getArtistLibraryLookup(requireFixture(danger.common.mbAlbumArtistId[0]))).albums),
    ["09/14 - 18/14", "Furi"],
  );
  assert.deepEqual(
    (
      await getArtistLibraryLookup(requireFixture(danger.common.mbAlbumArtistId[0]))
    ).ownedTracks.map(({ title, album }) => [title, album]),
    [
      ["11h30", "09/14 - 18/14"],
      ["Time to Wake Up", "Furi"],
    ],
  );
});

test("a track without artist IDs keeps the credits of its release", async (t) => {
  const { lead, solo, soundtrack, untagged, scan } = await createLibrary(t, 5);

  await scan([solo, soundtrack, untagged]);

  assert.deepEqual(titles((await getArtistLibraryLookup(lead)).albums), ["Furi", "Trilogy"]);
});

test("a guest on one track keeps an album without album artist IDs under its artist", async (t) => {
  const { lead, guest, scan, albumOwners } = await createLibrary(t, 6);

  await scan(guest);

  assert.deepEqual(albumOwners(), [{ title: "Leather Teeth", name: "Carpenter Brut", mbid: lead }]);
});

test("deleting a credited artist reparents and keeps a release credited to several artists", async (t) => {
  const { lead, solo, danger, soundtrack, scan, albumOwners } = await createLibrary(t, 4);
  await scan([solo, soundtrack]);

  const deleted = await libraryManager.deleteArtist(lead, true);

  assert.equal(deleted.success, true);
  assert.deepEqual(albumOwners(), [
    { title: "Furi", name: "Danger", mbid: requireFixture(danger.common.mbAlbumArtistId[0]) },
  ]);
  await access(soundtrack.path);
});

test("scanning a multi-artist collab release first names the lead artist individually and never poisons an MBID when splitting fails", async (t) => {
  const { lead, danger, soundtrack, scan, albumOwners } = await createLibrary(t, 7);

  await scan([soundtrack]);
  assert.deepEqual(albumOwners(), [{ title: "Furi", name: "Carpenter Brut", mbid: lead }]);

  const slashRelease = {
    ...soundtrack,
    common: {
      ...soundtrack.common,
      albumArtist: "Alpha / Beta",
      mbAlbumArtistId: [
        "a0000000-0000-4000-8000-000000000007",
        "b0000000-0000-4000-8000-000000000007",
      ],
      mbReleaseGroupId: "c0000000-0000-4000-8000-000000000007",
    },
  };
  await scan([slashRelease]);
  const alpha = db
    .prepare<[string], { name: string }>("SELECT name FROM library_artists WHERE mbid = ?")
    .get("a0000000-0000-4000-8000-000000000007");
  assert.equal(alpha?.name, "Alpha");

  const unsplittable = {
    ...danger,
    common: {
      ...danger.common,
      albumArtist: "Unsplittable::Credit",
      mbAlbumArtistId: [
        "d0000000-0000-4000-8000-000000000007",
        "e0000000-0000-4000-8000-000000000007",
      ],
      mbReleaseGroupId: "f0000000-0000-4000-8000-000000000007",
    },
  };
  await scan([unsplittable]);
  const poisoned = db
    .prepare<[string], { name: string }>("SELECT name FROM library_artists WHERE mbid = ?")
    .get("d0000000-0000-4000-8000-000000000007");
  assert.equal(poisoned, undefined);
});

test("a library scan restores an artist previously renamed to a combined ampersand credit", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-collab-heal-"));
  const mbid = "90000000-0000-4000-8000-000000000007";
  const jobId = `collab-heal-${process.pid}`;
  const finalPath = path.join(root, "Protomartyr", "Split", "01.flac");
  t.onTestFinished(async () => {
    musicbrainzArtistNameCache.delete(mbid);
    db.prepare<[string]>("DELETE FROM download_jobs WHERE id = ?").run(jobId);
    db.prepare<[string]>("DELETE FROM library_artists WHERE mbid = ?").run(mbid);
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(path.dirname(finalPath), { recursive: true });

  upsertLibraryArtist({
    identityKey: `mbid:${mbid}`,
    mbid,
    name: "Protomartyr & Spray Paint",
    syncSearch: false,
  });
  db.prepare<[string, string, string, number]>(
    `INSERT INTO download_jobs (id, owner_id, owner_type, status, artist_name, track_name, artist_mbid, final_path, created_at)
     VALUES (?, 'library', 'library', 'done', 'Protomartyr', 'Irony Prompts', ?, ?, ?)`,
  ).run(jobId, mbid, finalPath, Date.now());
  musicbrainzArtistNameCache.set(mbid, "Protomartyr");

  await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });

  const artist = db
    .prepare<[string], { name: string }>("SELECT name FROM library_artists WHERE mbid = ?")
    .get(mbid);
  assert.equal(artist?.name, "Protomartyr");
});

test("track performer resolution and track storage never leak Various Artists as a performer", (t) => {
  const identityKey = `va-performer-invariant-${process.pid}`;
  t.onTestFinished(() => {
    db.prepare<[string]>("DELETE FROM library_tracks WHERE identity_key = ?").run(identityKey);
  });

  const stored = upsertLibraryTrack({
    identityKey,
    title: "Compilation Song",
    artistName: "Various Artists",
    artistMbid: VARIOUS_ARTISTS_MBID,
    syncSearch: false,
  });
  assert.equal(stored.artist_name, null);
  assert.equal(stored.artist_mbid, null);

  assert.deepEqual(
    resolveTrackPerformer(
      { artistName: "Queen", artistMbid: null },
      { artistName: "Various Artists", artistMbid: VARIOUS_ARTISTS_MBID },
    ),
    { name: "Queen", mbid: null, inheritedAlbumArtist: false },
  );
  assert.deepEqual(
    resolveTrackPerformer(
      { artistName: null, artistMbid: null },
      { artistName: "Various Artists", artistMbid: VARIOUS_ARTISTS_MBID },
    ),
    { name: null, mbid: null, inheritedAlbumArtist: false },
  );
  assert.deepEqual(
    resolveTrackPerformer(
      { artistName: "Daft Punk", artistMbid: null },
      { artistName: "Daft Punk", artistMbid: "11111111-1111-4111-8111-111111111111" },
    ),
    {
      name: "Daft Punk",
      mbid: "11111111-1111-4111-8111-111111111111",
      inheritedAlbumArtist: true,
    },
  );
});
