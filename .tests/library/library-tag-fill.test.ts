import "../helpers/unpacedMetadata.ts";
import { requireFixture } from "../playlists/fixtures.ts";
import { json, stubFetch, stubMissingMusicbrainz } from "../helpers/stubFetch.ts";
import type * as Rows from "../../backend/db/rows.ts";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, link, mkdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { parseFile } from "music-metadata";

import {
  cleanupIsolatedState,
  createMockHttpServer,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { writeFlacFixture as makeTrack } from "../helpers/flacFixture.ts";

vi.mock("../../backend/services/metadataProviderBudget.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../backend/services/metadataProviderBudget.ts")>()),
  reserveMetadataProviderRequest: () => 0,
}));

const [
  isolatedState,
  { db },
  { dbOps },
  { scanMusicRoot },
  operations,
  { getLibraryFileOperation, listLibraryFileOperationItems },
  { resolveDownloadRoot },
  { clearMetadataProviderCaches },
  { writeAudioTags },
] = await setupIsolatedBackend(
  "library-tag-fill",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/libraryFileScanner.ts"),
  () => import("../../backend/services/libraryFiles/operations.ts"),
  () => import("../../backend/services/libraryFiles/operationStore.ts"),
  () => import("../../backend/services/downloadPaths.ts"),
  () => import("../../backend/services/providers/metadataProvider.ts"),
  () => import("../../backend/services/audioTags.ts"),
);

const root = resolveDownloadRoot();
const outside = path.join(isolatedState.baseDir, "outside");
const releaseGroup = "4f4f4f4f-0000-4000-8000-000000000001";
const release = "4f4f4f4f-0000-4000-8000-0000000000e1";
const artistMbid = "4f4f4f4f-0000-4000-8000-0000000000aa";
const reissue = "4f4f4f4f-0000-4000-8000-0000000000e2";
const deluxe = "4f4f4f4f-0000-4000-8000-0000000000e3";
const radioEdit = "4f4f4f4f-0000-4000-8000-0000000000e5";
const guestMbid = "4f4f4f4f-0000-4000-8000-0000000000bb";
const recording = (position: number) => `4f4f4f4f-0000-4000-8000-00000000000${position}`;
const edition = (
  id: string,
  titles: string[],
  {
    lengths = {},
    artists = {},
  }: { lengths?: Record<string, number>; artists?: Record<string, string> } = {},
) => ({
  id,
  status: "Official",
  tracks: titles.map((title, index) => ({
    id: `${id}-track-${index + 1}`,
    recordingId: recording(
      ({ "Song One": 1, "Song Two": 2, "Bonus Intro": 9 } as Record<string, number>)[title] ?? 0,
    ),
    title,
    artistId: artists[title] || artistMbid,
    durationMs: lengths[title] || 200,
    trackPosition: index + 1,
    mediumNumber: 1,
  })),
});
let sources = 0;

const album = {
  id: releaseGroup,
  title: "Fill Album",
  artistId: artistMbid,
  artists: [{ id: artistMbid, name: "Fill Artist" }],
  releaseDate: "2011-05-20",
  genres: ["dream pop", "shoegaze"],
  releases: [
    edition(release, ["Song One", "Song Two"], { lengths: { "Song Two": 600000 } }),
    edition(reissue, ["Song One", "Song Two"], { lengths: { "Song Two": 600000 } }),
    edition(deluxe, ["Bonus Intro", "Song One", "Song Two"], {
      artists: { "Bonus Intro": guestMbid },
    }),
    edition(radioEdit, ["Song One", "Song Two"]),
  ],
};

const laterReleaseGroup = "4f4f4f4f-0000-4000-8000-000000000002";
const laterAlbum = {
  ...album,
  id: laterReleaseGroup,
  releaseDate: "2020-01-10",
  genres: ["slowcore"],
  releases: [
    {
      id: "4f4f4f4f-0000-4000-8000-0000000000e4",
      status: "Official",
      tracks: [
        {
          id: "later-track-1",
          recordingId: recording(7),
          title: "Song Three",
          artistId: artistMbid,
          durationMs: 200,
          trackPosition: 1,
          mediumNumber: 1,
        },
      ],
    },
  ],
};

const twoDiscGroup = "4f4f4f4f-0000-4000-8000-000000000005";
const twoDiscRecording = "4f4f4f4f-0000-4000-8000-0000000000c1";
const twoDiscAlbum = {
  id: twoDiscGroup,
  title: "Two Disc Album",
  artistId: artistMbid,
  artists: [{ id: artistMbid, name: "Fill Artist" }],
  releaseDate: "1992-08-04",
  genres: [],
  releases: [
    {
      id: "4f4f4f4f-0000-4000-8000-0000000000e6",
      status: "Official",
      tracks: [
        {
          id: "two-disc-track",
          recordingId: twoDiscRecording,
          title: "Hey Jealousy",
          artistId: artistMbid,
          durationMs: 200,
          trackPosition: 1,
          mediumNumber: 2,
        },
      ],
    },
  ],
};
const outageReleaseGroup = "4f4f4f4f-0000-4000-8000-000000000003";
const missingReleaseGroup = "4f4f4f4f-0000-4000-8000-000000000004";
let providerDown = false;

const metadataServer = await createMockHttpServer((request, response) => {
  const url = new URL(request.url || "/", "http://127.0.0.1");
  const { pathname } = url;
  response.setHeader("content-type", "application/json");
  if (
    providerDown &&
    (pathname === `/v1/album/${outageReleaseGroup}` ||
      url.searchParams.get("q")?.includes("Outage"))
  ) {
    response.writeHead(503);
    return response.end(JSON.stringify({ error: "unavailable" }));
  }
  if (pathname === `/v1/album/${outageReleaseGroup}`) {
    return response.end(
      JSON.stringify({ ...album, id: outageReleaseGroup, title: "Outage Album" }),
    );
  }
  if (pathname === `/v1/album/${releaseGroup}` || pathname === `/v1/album/${radioEdit}`) {
    return response.end(JSON.stringify(album));
  }
  if (pathname === `/v1/album/${laterReleaseGroup}`)
    return response.end(JSON.stringify(laterAlbum));
  if (pathname === `/v1/album/${twoDiscGroup}`) return response.end(JSON.stringify(twoDiscAlbum));
  if (pathname === "/v1/search/album") {
    return response.end(
      JSON.stringify({
        albums: [album, laterAlbum].map((entry) => ({
          id: entry.id,
          title: entry.title,
          artistId: artistMbid,
          artistName: entry.artists[0]?.name ?? "",
          releaseDate: entry.releaseDate,
          type: "Album",
        })),
      }),
    );
  }
  if (pathname === "/v1/search/track") {
    const q = (url.searchParams.get("q") || "").toLowerCase();
    if (q.includes("song one")) {
      return response.end(
        JSON.stringify({
          tracks: [
            {
              recordingId: recording(1),
              title: "Song One",
              artistId: artistMbid,
              artistName: "Fill Artist",
              albumId: releaseGroup,
              albumTitle: "Fill Album",
              durationMs: 200,
              listeners: 100,
            },
          ],
        }),
      );
    }
    if (q.includes("ambiguous")) {
      return response.end(
        JSON.stringify({
          tracks: [
            {
              recordingId: recording(8),
              title: "Ambiguous",
              artistId: artistMbid,
              artistName: "Fill Artist",
              albumId: releaseGroup,
              albumTitle: "Fill Album",
              durationMs: 200,
              listeners: 100,
            },
          ],
        }),
      );
    }
    return response.end(JSON.stringify({ tracks: [] }));
  }
  response.writeHead(404);
  response.end(JSON.stringify({ error: "not found" }));
});

async function runUntilSettled(id: number) {
  for (let slice = 0; slice < 100; slice += 1) {
    if ((await operations.runLibraryFileOperation(id)).done) return getLibraryFileOperation(id);
  }
  throw new Error("operation did not settle");
}

async function runUntilChecked(id: number) {
  for (let slice = 0; slice < 100; slice += 1) {
    if (requireValue(getLibraryFileOperation(id)).status !== "planning")
      return getLibraryFileOperation(id);
    await operations.runLibraryFileOperation(id);
  }
  throw new Error("operation did not finish checking files");
}

async function checkAndRun(operation: Awaited<ReturnType<typeof operations.startCleanup>>) {
  const checked = await runUntilChecked(requireValue(operation).id);
  assert.ok(checked != null);
  const preview = operations.describeLibraryFileOperationItems(checked, {});
  const finished = await runUntilSettled(requireValue(operation).id);
  assert.ok(finished != null);
  assert.equal(finished.status, "complete");
  return { preview, items: operations.describeLibraryFileOperationItems(finished, {}) };
}

const originalSettings = dbOps.getSettings();

beforeEach(async (t) => {
  stubMissingMusicbrainz(t);
  const client = await import("../../backend/services/apiClients/listenbrainz.ts");
  const mapper = vi.spyOn(client, "listenbrainzLookupRecording").mockResolvedValue(null);
  t.onTestFinished(() => {
    mapper.mockRestore();
  });
  providerDown = false;
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
  resetDatabase(db);
  db.prepare("DELETE FROM library_management").run();
  clearMetadataProviderCaches();
  dbOps.updateSettings({
    ...originalSettings,
    integrations: {
      ...originalSettings.integrations,
      metadata: {
        ...originalSettings.integrations?.metadata,
        baseUrl: metadataServer.url,
      },
    },
  });
});

afterAll(async () => {
  dbOps.updateSettings(originalSettings);
  await metadataServer.close();
  await cleanupIsolatedState(isolatedState);
});

test("ingest fills in only the tags a file is missing and keeps it with the album the Library has", async () => {
  await makeTrack(path.join(root, "Fill Artist", "Fill Album", "01 - Song One.flac"), {
    artist: "Fill Artist",
    album: "Fill Album",
    title: "Song One",
    track: "1",
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const source = path.join(isolatedState.baseDir, `source-${(sources += 1)}`);
  const sourceFile = await makeTrack(path.join(source, "old rip", "two.flac"), {
    artist: "Fill Artist",
    album: "Fill Album",
    title: "Song Two",
    track: "2",
    genre: "My Genre",
  });
  const sourceBytes = await readFile(sourceFile);

  const operation = await operations.startIngest({
    sourcePath: source,
    mode: "copy",
    fillTags: true,
  });
  const { preview, items } = await checkAndRun(operation);

  assert.deepEqual(preview[0]?.actions, ["file", "tags"]);
  assert.equal(preview[0]?.tagFields.includes("Genre"), false);
  assert.equal(items[0]?.status, "done");
  const target = path.join(root, "Fill Artist", "Fill Album", "02 - Song Two.flac");
  const { common } = await parseFile(target);
  assert.equal(common.mbReleaseGroupId, releaseGroup);
  assert.equal(common.mbRecordingId, recording(2));
  assert.equal(common.year, 2011);
  assert.deepEqual(common.genres, ["My Genre"]);
  assert.equal(common.title, "Song Two");
  assert.deepEqual(await readFile(sourceFile), sourceBytes);

  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const albums = db
    .prepare<unknown[], Rows.LibraryAlbumsRow>(
      "SELECT * FROM library_albums WHERE title = 'Fill Album'",
    )
    .all();
  assert.equal(albums.length, 1);
  assert.equal(albums[0]?.identity_key, `release-group:${releaseGroup}`);
  assert.equal(
    db
      .prepare<unknown[], number>("SELECT COUNT(*) FROM library_album_tracks WHERE album_id = ?")
      .pluck()
      .get(albums[0].id),
    2,
  );
});

test("ingest tells apart albums that share a title by their year", async () => {
  const source = path.join(isolatedState.baseDir, `source-${(sources += 1)}`);
  await makeTrack(path.join(source, "2011", "two.flac"), {
    artist: "Fill Artist",
    album: "Fill Album",
    title: "Song Two",
    track: "2",
    date: "2011",
  });
  await makeTrack(path.join(source, "2020", "three.flac"), {
    artist: "Fill Artist",
    album: "Fill Album",
    title: "Song Three",
    track: "1",
    date: "2020",
  });

  const operation = await operations.startIngest({
    sourcePath: source,
    mode: "copy",
    fillTags: true,
  });
  const { items } = await checkAndRun(operation);

  assert.deepEqual(
    items.map((item) => item.status),
    ["done", "done"],
  );
  const tagsOf = async (name: string) =>
    (await parseFile(path.join(root, "Fill Artist", "Fill Album", name))).common;
  assert.equal((await tagsOf("02 - Song Two.flac")).mbReleaseGroupId, releaseGroup);
  assert.equal((await tagsOf("01 - Song Three.flac")).mbReleaseGroupId, laterReleaseGroup);
});

test("a source whose disc number differs from the Library's is matched by the MusicBrainz IDs it would get, with or without filling them in", async () => {
  const kept = await makeTrack(
    path.join(root, "Fill Artist", "Two Disc Album", "01 - Hey Jealousy.flac"),
    {
      artist: "Fill Artist",
      album: "Two Disc Album",
      title: "Hey Jealousy",
      track: "1",
      disc: "1",
      MUSICBRAINZ_RELEASEGROUPID: twoDiscGroup,
      MUSICBRAINZ_TRACKID: twoDiscRecording,
    },
  );
  await scanMusicRoot({ rootPath: root, source: "aurral" });

  for (const fillTags of [true, false]) {
    const source = path.join(isolatedState.baseDir, `source-${(sources += 1)}`);
    const sourceFile = await makeTrack(
      path.join(source, "Fill Artist_Two Disc Album_02-01_Hey Jealousy.flac"),
      {
        artist: "Fill Artist",
        album: "Two Disc Album",
        title: "Hey Jealousy",
        track: "1",
        disc: "2",
      },
    );

    const operation = await operations.startIngest({ sourcePath: source, mode: "copy", fillTags });
    const { items } = await checkAndRun(operation);

    assert.deepEqual(
      [requireFixture(items[0]).status, requireFixture(items[0]).target],
      ["duplicate", path.relative(root, kept)],
    );
    assert.equal(await stat(sourceFile).then(() => true), true);
  }
  assert.equal(
    await stat(path.join(root, "Fill Artist", "Two Disc Album", "2-01 - Hey Jealousy.flac")).catch(
      () => null,
    ),
    null,
  );
});

test("an ingest a restart stopped after filling in tags finishes on resume", async () => {
  await makeTrack(path.join(root, "Fill Artist", "Fill Album", "01 - Song One.flac"), {
    artist: "Fill Artist",
    album: "Fill Album",
    title: "Song One",
    track: "1",
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const source = path.join(isolatedState.baseDir, `source-${(sources += 1)}`);
  const sourceFile = await makeTrack(path.join(source, "two.flac"), {
    artist: "Fill Artist",
    album: "Fill Album",
    title: "Song Two",
    track: "2",
  });
  const sourceBytes = await readFile(sourceFile);
  const operation = await operations.startIngest({
    sourcePath: source,
    mode: "copy",
    fillTags: true,
  });
  assert.ok(operation != null);
  await runUntilChecked(operation.id);
  const [planned] = listLibraryFileOperationItems(operation.id, { statuses: ["pending"] });
  assert.ok(planned);
  await mkdir(path.dirname(requireValue(requireValue(planned).targetPath)), { recursive: true });
  await copyFile(sourceFile, requireValue(requireValue(planned).targetPath));
  await writeAudioTags(requireValue(requireValue(planned).targetPath), planned.details.tags, {
    fillOnly: true,
  });
  const filledBytes = await readFile(requireValue(requireValue(planned).targetPath));

  const { items } = await checkAndRun(operation);

  assert.equal(items[0]?.status, "done");
  assert.deepEqual(await readFile(requireValue(requireValue(planned).targetPath)), filledBytes);
  assert.deepEqual(await readFile(sourceFile), sourceBytes);
});

test("clean up fills in missing tags, keeps favorites, and leaves unmatched files and other links alone", async () => {
  const seed = await makeTrack(path.join(outside, "seed.flac"), {
    artist: "Fill Artist",
    album: "Fill Album",
    title: "Song One",
    track: "1",
  });
  const matched = path.join(root, "Fill Artist", "Fill Album", "01 - Song One.flac");
  await mkdir(path.dirname(matched), { recursive: true });
  await link(seed, matched);
  const unmatched = await makeTrack(
    path.join(root, "Fill Artist", "Fill Album", "09 - Mystery.flac"),
    {
      artist: "Fill Artist",
      album: "Fill Album",
      title: "Mystery",
      track: "9",
    },
  );
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const track = db
    .prepare<unknown[], Rows.LibraryTracksRow>(
      "SELECT * FROM library_tracks WHERE title = 'Song One'",
    )
    .get();
  db.prepare("INSERT INTO users (id, username, password_hash) VALUES (9, 'fan', 'x')").run();
  db.prepare(
    "INSERT INTO subsonic_stars (user_id, entity_kind, entity_key, created_at) VALUES (9, 'song', ?, 1)",
  ).run(requireValue(track).identity_key);
  const seedBytes = await readFile(seed);
  const unmatchedBytes = await readFile(unmatched);

  const operation = await operations.startCleanup();
  const { preview, items } = await checkAndRun(operation);

  const planned = preview.find((item) => item.source.endsWith("01 - Song One.flac"));
  assert.ok(planned != null);
  assert.equal(planned.hardlinked, true);
  assert.deepEqual(items.map((item) => item.status).sort(), ["done", "unmatched"]);
  const { common } = await parseFile(matched);
  assert.equal(common.mbRecordingId, recording(1));
  assert.deepEqual(common.genres, ["Dream Pop", "Shoegaze"]);
  assert.deepEqual(await readFile(seed), seedBytes);
  assert.notEqual((await stat(seed)).ino, (await stat(matched)).ino);
  assert.deepEqual(await readFile(unmatched), unmatchedBytes);
  const starred = db
    .prepare<unknown[], Rows.SubsonicStarsRow["entity_key"]>(
      "SELECT entity_key FROM subsonic_stars WHERE user_id = 9",
    )
    .pluck()
    .get();
  assert.equal(starred, `recording:${recording(1)}`);
});

test("clean up fills in a file's tags and gives it Aurral's name in one pass, and the Library follows", async () => {
  const loose = await makeTrack(path.join(root, "loose", "track.flac"), {
    artist: "Fill Artist",
    album: "Fill Album",
    title: "Song One",
    track: "1",
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });

  const { preview, items } = await checkAndRun(await operations.startCleanup());

  const named = path.join(root, "Fill Artist", "Fill Album", "01 - Song One.flac");
  assert.deepEqual(
    preview.map((item) => [item.actions, item.target]),
    [[["tags", "rename"], path.relative(root, named)]],
  );
  assert.equal(items[0]?.status, "done");
  assert.equal(
    await stat(loose).then(
      () => true,
      () => false,
    ),
    false,
  );
  assert.equal((await parseFile(named)).common.mbRecordingId, recording(1));
  assert.deepEqual(
    db
      .prepare<
        unknown[],
        { path: Rows.LibraryMediaFilesRow["path"]; mbid: Rows.LibraryTracksRow["mbid"] }
      >(
        `SELECT media.path, track.mbid FROM library_media_files AS media
       JOIN library_tracks AS track ON track.id = media.track_id WHERE media.available = 1`,
      )
      .all()
      .map((row) => [row.path, row.mbid]),
    [[named, recording(1)]],
  );
});

test("clean up renames an unwritable AIFF file without changing its tags", async () => {
  const loose = path.join(root, "loose", "track.aiff");
  await mkdir(path.dirname(loose), { recursive: true });
  const generated = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
      "-f",
      "lavfi",
      "-i",
      "anullsrc",
      "-t",
      "0.2",
      "-c:a",
      "pcm_s16be",
      "-write_id3v2",
      "1",
      "-metadata",
      "artist=Fill Artist",
      "-metadata",
      "album=Fill Album",
      "-metadata",
      "title=Song One",
      "-metadata",
      "track=1",
      loose,
    ],
    { encoding: "utf8" },
  );
  assert.equal(generated.status, 0, generated.stderr);
  const original = await readFile(loose);
  await scanMusicRoot({ rootPath: root, source: "aurral" });

  const { preview, items } = await checkAndRun(await operations.startCleanup());

  const named = path.join(root, "Fill Artist", "Fill Album", "01 - Song One.aiff");
  assert.deepEqual(
    preview.map((item) => [item.actions, item.target]),
    [[["rename"], path.relative(root, named)]],
  );
  assert.match(preview[0]?.reason || "", /cannot write tags/);
  assert.equal(items[0]?.status, "done");
  assert.deepEqual(await readFile(named), original);
  await assert.rejects(stat(loose), { code: "ENOENT" });
  assert.deepEqual(
    db
      .prepare<unknown[], string>("SELECT path FROM library_media_files WHERE available = 1")
      .pluck()
      .all(),
    [named],
  );
});

test("clean up fills in tags for a file whose Aurral name already links to it", async () => {
  const loose = await makeTrack(path.join(root, "loose", "track.flac"), {
    artist: "Fill Artist",
    album: "Fill Album",
    title: "Song One",
    track: "1",
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const named = path.join(root, "Fill Artist", "Fill Album", "01 - Song One.flac");
  await mkdir(path.dirname(named), { recursive: true });
  await link(loose, named);

  const { items } = await checkAndRun(await operations.startCleanup());

  assert.equal(items[0]?.status, "done");
  assert.equal(
    await stat(loose).then(
      () => true,
      () => false,
    ),
    false,
  );
  assert.equal((await parseFile(named)).common.mbRecordingId, recording(1));
  assert.deepEqual(
    db
      .prepare<unknown[], Rows.LibraryMediaFilesRow["path"]>(
        "SELECT path FROM library_media_files WHERE available = 1",
      )
      .pluck()
      .all(),
    [named],
  );
});

test("a file tagged with one edition gets that edition's track number", async () => {
  const filePath = await makeTrack(path.join(root, "Fill Artist", "Fill Album", "Song Two.flac"), {
    artist: "Fill Artist",
    album: "Fill Album",
    title: "Song Two",
    MUSICBRAINZ_ALBUMID: deluxe,
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });

  const operation = await operations.startCleanup();
  const { items } = await checkAndRun(operation);

  assert.equal(items[0]?.status, "done");
  const { common } = await parseFile(filePath);
  assert.equal(common.trackNumber, 3);
  assert.equal(common.mbReleaseId, deluxe);
  assert.equal(common.mbRecordingId, recording(2));
});

test("a file's track number picks the edition that fills its tags, and a position no edition has gets none", async () => {
  const deluxeTrack = await makeTrack(
    path.join(root, "Fill Artist", "Fill Album", "03 - Song Two.flac"),
    {
      artist: "Fill Artist",
      album: "Fill Album",
      title: "Song Two",
      track: "3",
    },
  );
  const misplaced = await makeTrack(
    path.join(root, "Fill Artist", "Fill Album", "05 - Song One.flac"),
    {
      artist: "Fill Artist",
      album: "Fill Album",
      title: "Song One",
      track: "5",
    },
  );
  const otherEdition = await makeTrack(
    path.join(root, "Fill Artist", "Fill Album (Standard)", "03 - Song Two.flac"),
    {
      artist: "Fill Artist",
      album: "Fill Album (Standard)",
      title: "Song Two",
      track: "3",
      MUSICBRAINZ_ALBUMID: release,
    },
  );
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const misplacedBytes = await readFile(misplaced);
  const otherEditionBytes = await readFile(otherEdition);

  const operation = await operations.startCleanup();
  const { items } = await checkAndRun(operation);

  const statusOf = (filePath: string) =>
    requireValue(items.find((item) => path.resolve(root, item.source) === filePath)).status;
  assert.equal(statusOf(deluxeTrack), "done");
  const { common } = await parseFile(deluxeTrack);
  assert.equal(common.mbReleaseId, deluxe);
  assert.equal(common.mbRecordingId, recording(2));
  assert.equal(statusOf(misplaced), "unmatched");
  assert.deepEqual(await readFile(misplaced), misplacedBytes);
  assert.equal(statusOf(otherEdition), "unmatched");
  assert.deepEqual(await readFile(otherEdition), otherEditionBytes);
});

test("a file at a track's place fills its tags when the title only adds a label, not when it names another version", async () => {
  const track = (file: string, title: string, number: string) =>
    makeTrack(path.join(root, "Fill Artist", "Fill Album", file), {
      artist: "Fill Artist",
      album: "Fill Album",
      title,
      track: number,
    });
  const labeled = await track(
    "01 - Song One (Album Version).flac",
    "Song One (Album Version)",
    "1",
  );
  const live = await track("02 - Song Two (Live).flac", "Song Two (Live)", "2");
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const liveBytes = await readFile(live);

  await checkAndRun(await operations.startCleanup());

  assert.equal((await parseFile(labeled)).common.mbRecordingId, recording(1));
  assert.deepEqual(await readFile(live), liveBytes);
});

test("a track that fits another edition's length takes that edition, and a guest keeps an unfilled artist name", async () => {
  const radioTrack = await makeTrack(
    path.join(root, "Fill Artist", "Fill Album", "02 - Song Two.flac"),
    {
      artist: "Fill Artist",
      album: "Fill Album",
      title: "Song Two",
      track: "2",
    },
  );
  const guestTrack = await makeTrack(
    path.join(root, "Fill Artist", "Fill Album (Deluxe)", "01 - Bonus Intro.flac"),
    {
      album_artist: "Fill Artist",
      album: "Fill Album (Deluxe)",
      title: "Bonus Intro",
      track: "1",
      MUSICBRAINZ_ALBUMID: deluxe,
    },
  );
  await scanMusicRoot({ rootPath: root, source: "aurral" });

  const operation = await operations.startCleanup();
  const { items } = await checkAndRun(operation);

  assert.deepEqual(
    items.map((item) => item.status),
    ["done", "done"],
  );
  assert.equal((await parseFile(radioTrack)).common.mbReleaseId, radioEdit);
  const guest = (await parseFile(guestTrack)).common;
  assert.equal(guest.mbArtistId?.[0], guestMbid);
  assert.equal(guest.artist, undefined);
});

test("clean up says the metadata provider was unreachable instead of calling an album unmatched, and fills the tags once it is back", async () => {
  const albumDir = path.join(root, "Fill Artist", "Outage Album");
  const tagged = await makeTrack(path.join(albumDir, "01 - Song One.flac"), {
    artist: "Fill Artist",
    album: "Outage Album",
    title: "Song One",
    track: "1",
    MUSICBRAINZ_RELEASEGROUPID: outageReleaseGroup,
  });
  const untagged = await makeTrack(
    path.join(root, "Fill Artist", "Outage Live", "01 - Song One.flac"),
    {
      artist: "Fill Artist",
      album: "Outage Live",
      title: "Song One",
      track: "1",
    },
  );
  const missing = await makeTrack(path.join(root, "Fill Artist", "Nowhere", "01 - Song One.flac"), {
    artist: "Fill Artist",
    album: "Nowhere",
    title: "Song One",
    track: "1",
    MUSICBRAINZ_RELEASEGROUPID: missingReleaseGroup,
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const taggedBytes = await readFile(tagged);
  providerDown = true;

  const { items } = await checkAndRun(await operations.startCleanup());

  const itemFor = (filePath: string) =>
    items.find((item) => path.resolve(root, item.source) === filePath);
  for (const filePath of [tagged, untagged]) {
    assert.equal(requireValue(itemFor(filePath)).status, "skipped");
    assert.match(
      requireValue(requireValue(itemFor(filePath)).reason),
      /Metadata provider unavailable/,
    );
  }
  assert.match(
    requireValue(requireValue(itemFor(missing)).reason),
    /No confident album match in MusicBrainz/,
  );
  assert.deepEqual(await readFile(tagged), taggedBytes);

  providerDown = false;
  const retried = await checkAndRun(await operations.startCleanup());

  assert.equal(
    requireValue(retried).items.find((item) => path.resolve(root, item.source) === tagged)!.status,
    "done",
  );
  assert.equal((await parseFile(tagged)).common.mbReleaseGroupId, outageReleaseGroup);
});

test("ingest resolves missing album from artist + title, embedded track MBIDs, placeholders, and disc tags without stale cache misses", async (t) => {
  const releaseTrackMbid = "4f4f4f4f-0000-4000-8000-0000000000f2";
  const hiddenEditionMbid = "4f4f4f4f-0000-4000-8000-0000000000e8";
  const hiddenTrackMbid = "4f4f4f4f-0000-4000-8000-0000000000f8";
  const discTwoEditionMbid = "4f4f4f4f-0000-4000-8000-0000000000e7";
  const radioRelease = album.releases.find((entry) => entry.id === radioEdit)!;
  const radioTrackTwo = radioRelease.tracks[1]!;
  const originalRadioTrackTwoId = radioTrackTwo.id;
  radioTrackTwo.id = releaseTrackMbid;
  const discTwoEdition = {
    id: discTwoEditionMbid,
    status: "Official",
    tracks: [
      {
        id: `${discTwoEditionMbid}-track-1`,
        recordingId: recording(2),
        title: "Song Two",
        artistId: artistMbid,
        durationMs: 200,
        trackPosition: 1,
        mediumNumber: 2,
      },
    ],
  };
  album.releases.push(discTwoEdition);
  t.onTestFinished(() => {
    radioTrackTwo.id = originalRadioTrackTwoId;
    const index = album.releases.indexOf(discTwoEdition);
    if (index >= 0) album.releases.splice(index, 1);
  });

  const previousFetch = globalThis.fetch;
  stubFetch(t, (url, init) => {
    if (url.hostname === "musicbrainz.org") {
      if (
        url.pathname === "/ws/2/release" &&
        url.searchParams.get("recording") === recording(1) &&
        url.searchParams.get("inc") === "release-groups+recordings"
      ) {
        return json({
          "release-count": 1,
          releases: [
            {
              id: release,
              status: "Official",
              date: "2011-05-20",
              "release-group": { id: releaseGroup, "first-release-date": "2011-05-20" },
              media: [
                {
                  position: 1,
                  tracks: [
                    { id: `${release}-track-1`, position: 1, recording: { id: recording(1) } },
                  ],
                },
              ],
            },
          ],
        });
      }
      if (
        url.pathname === "/ws/2/release" &&
        url.searchParams.get("recording") === recording(8) &&
        url.searchParams.get("inc") === "release-groups+recordings"
      ) {
        return json({
          "release-count": 2,
          releases: [
            {
              id: release,
              status: "Official",
              date: "2011-05-20",
              "release-group": { id: releaseGroup, "first-release-date": "2011-05-20" },
              media: [
                {
                  position: 1,
                  tracks: [
                    { id: "single-or-album-1", position: 1, recording: { id: recording(8) } },
                  ],
                },
              ],
            },
            {
              id: "4f4f4f4f-0000-4000-8000-0000000000e9",
              status: "Official",
              date: "2011-05-20",
              "release-group": { id: laterReleaseGroup, "first-release-date": "2011-05-20" },
              media: [
                {
                  position: 1,
                  tracks: [
                    { id: "single-or-album-2", position: 1, recording: { id: recording(8) } },
                  ],
                },
              ],
            },
          ],
        });
      }
      if (
        url.pathname === "/ws/2/release" &&
        url.searchParams.get("recording") === recording(9) &&
        url.searchParams.get("inc") === "release-groups+recordings"
      ) {
        return json({
          "release-count": 101,
          releases: [
            {
              id: release,
              status: "Official",
              date: "2011-05-20",
              "release-group": { id: releaseGroup, "first-release-date": "2011-05-20" },
              media: [
                {
                  position: 1,
                  tracks: [{ id: "capped-track", position: 1, recording: { id: recording(9) } }],
                },
              ],
            },
          ],
        });
      }
      if (
        url.pathname === "/ws/2/release" &&
        url.searchParams.get("recording") === twoDiscRecording &&
        url.searchParams.get("inc") === "release-groups+recordings"
      ) {
        return json({
          "release-count": 1,
          releases: [
            {
              id: "4f4f4f4f-0000-4000-8000-0000000000e6",
              status: "Official",
              date: "1992-08-04",
              "release-group": { id: twoDiscGroup, "first-release-date": "1992-08-04" },
              media: [
                {
                  position: 2,
                  tracks: [
                    { id: "two-disc-track", position: 1, recording: { id: twoDiscRecording } },
                  ],
                },
              ],
            },
          ],
        });
      }
      if (
        url.pathname === "/ws/2/release" &&
        url.searchParams.get("track") === releaseTrackMbid &&
        url.searchParams.get("inc") === "release-groups"
      ) {
        return json({
          releases: [
            {
              id: radioEdit,
              "release-group": { id: releaseGroup },
            },
          ],
        });
      }
      if (url.pathname === `/ws/2/release/${hiddenEditionMbid}`) {
        return json({
          id: hiddenEditionMbid,
          title: "Fill Album",
          status: "Official",
          date: "2011-05-20",
          "release-group": { id: releaseGroup, "first-release-date": "2011-05-20" },
          media: [
            {
              position: 1,
              tracks: [
                {
                  id: hiddenTrackMbid,
                  position: 4,
                  title: "Song Two",
                  length: 200,
                  recording: { id: recording(2), title: "Song Two", length: 200 },
                },
                {
                  id: "hidden-recording-only-track",
                  position: 5,
                  title: "Hidden Bonus",
                  length: 200,
                  recording: { id: recording(6), title: "Hidden Bonus", length: 200 },
                },
              ],
            },
          ],
        });
      }
      if (
        url.pathname === "/ws/2/release" &&
        url.searchParams.get("recording") === recording(6) &&
        url.searchParams.get("inc") === "release-groups+recordings"
      ) {
        return json({
          "release-count": 1,
          releases: [
            {
              id: hiddenEditionMbid,
              status: "Official",
              date: "2011-05-20",
              "release-group": { id: releaseGroup, "first-release-date": "2011-05-20" },
              media: [
                {
                  position: 1,
                  tracks: [
                    {
                      id: "hidden-recording-only-track",
                      position: 5,
                      recording: { id: recording(6) },
                    },
                  ],
                },
              ],
            },
          ],
        });
      }
      return json({}, 404);
    }
    return previousFetch(url, init);
  });

  const source = path.join(isolatedState.baseDir, `source-${(sources += 1)}`);
  await makeTrack(
    path.join(source, "a-wrong-length.flac"),
    { artist: "Fill Artist", title: "Song One" },
    { seconds: 25 },
  );
  await makeTrack(path.join(source, "b-good-length.flac"), {
    artist: "Fill Artist",
    title: "Song One",
  });
  await makeTrack(path.join(source, "c-placeholder-tags.flac"), {
    artist: "Unknown Artist",
    album: "Unknown Album",
    title: "Song Two",
    MUSICBRAINZ_ALBUMID: radioEdit,
  });
  await makeTrack(path.join(source, "d-ambiguous-single-vs-album.flac"), {
    artist: "Fill Artist",
    title: "Ambiguous",
  });
  await makeTrack(path.join(source, "e-disc-two-from-recording.flac"), {
    title: "Hey Jealousy",
    track: "1",
    MUSICBRAINZ_TRACKID: twoDiscRecording,
  });
  await makeTrack(path.join(source, "f-capped-recording.flac"), {
    title: "Bonus Intro",
    MUSICBRAINZ_TRACKID: recording(9),
  });

  const { items } = await checkAndRun(
    await operations.startIngest({ sourcePath: source, mode: "copy", fillTags: true }),
  );
  const bySource = (name: string) => items.find((entry) => entry.source.endsWith(name));

  assert.equal(bySource("a-wrong-length.flac")?.status, "skipped");
  assert.equal(bySource("b-good-length.flac")?.status, "done");
  assert.equal(
    bySource("b-good-length.flac")?.target,
    path.join("Fill Artist", "Fill Album", "01 - Song One.flac"),
  );

  assert.equal(bySource("c-placeholder-tags.flac")?.status, "done");
  assert.equal(
    bySource("c-placeholder-tags.flac")?.target,
    path.join("Fill Artist", "Fill Album", "02 - Song Two.flac"),
  );
  const placeholderTags = (
    await parseFile(path.join(root, "Fill Artist", "Fill Album", "02 - Song Two.flac"))
  ).common;
  assert.equal(placeholderTags.artist, "Fill Artist");
  assert.equal(placeholderTags.album, "Fill Album");

  assert.equal(bySource("d-ambiguous-single-vs-album.flac")?.status, "skipped");
  assert.match(
    requireValue(bySource("d-ambiguous-single-vs-album.flac")?.reason),
    /^Album unknown/i,
  );

  assert.equal(bySource("e-disc-two-from-recording.flac")?.status, "done");
  assert.equal(
    bySource("e-disc-two-from-recording.flac")?.target,
    path.join("Fill Artist", "Two Disc Album", "2-01 - Hey Jealousy.flac"),
  );
  assert.equal(bySource("f-capped-recording.flac")?.status, "skipped");

  await makeTrack(path.join(root, "Fill Artist", "Fill Album", "01 - Song One.flac"), {
    artist: "Fill Artist",
    album: "Fill Album",
    title: "Song One",
    track: "1",
    MUSICBRAINZ_TRACKID: recording(1),
  });
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const compilationSource = path.join(isolatedState.baseDir, `source-${(sources += 1)}`);
  await makeTrack(path.join(compilationSource, "comp.flac"), {
    artist: "Fill Artist",
    album: "Greatest Hits",
    title: "Song One",
    track: "1",
    MUSICBRAINZ_TRACKID: recording(1),
  });
  const compItems = (
    await checkAndRun(
      await operations.startIngest({
        sourcePath: compilationSource,
        mode: "copy",
        fillTags: false,
      }),
    )
  ).items;
  assert.equal(compItems[0]?.status, "done");
  assert.equal(
    compItems[0]?.target,
    path.join("Fill Artist", "Greatest Hits", "01 - Song One.flac"),
  );

  await rm(root, { recursive: true, force: true });
  resetDatabase(db);
  clearMetadataProviderCaches();

  const editionSource = path.join(isolatedState.baseDir, `source-${(sources += 1)}`);
  await makeTrack(path.join(editionSource, "edition-by-release-track.flac"), {
    artist: "Fill Artist",
    album: "Fill Album",
    title: "Song Two",
    MUSICBRAINZ_TRACKID: recording(2),
    MUSICBRAINZ_RELEASETRACKID: releaseTrackMbid,
  });
  await makeTrack(path.join(editionSource, "conflicting-release-and-track.flac"), {
    artist: "Fill Artist",
    album: "Fill Album",
    title: "Song Two",
    MUSICBRAINZ_ALBUMID: release,
    MUSICBRAINZ_TRACKID: recording(2),
    MUSICBRAINZ_RELEASETRACKID: releaseTrackMbid,
  });
  const editionItems = (
    await checkAndRun(
      await operations.startIngest({ sourcePath: editionSource, mode: "copy", fillTags: true }),
    )
  ).items;
  const editionBySource = (name: string) =>
    editionItems.find((entry) => entry.source.endsWith(name));
  assert.equal(editionBySource("edition-by-release-track.flac")?.status, "done");
  const editionTags = (
    await parseFile(path.join(root, "Fill Artist", "Fill Album", "02 - Song Two.flac"))
  ).common;
  assert.equal(editionTags.mbReleaseId, radioEdit);
  assert.equal(editionBySource("conflicting-release-and-track.flac")?.status, "done");
  assert.equal(
    editionBySource("conflicting-release-and-track.flac")?.target,
    path.join("Fill Artist", "Fill Album", "Song Two.flac"),
  );
  assert.match(
    requireValue(editionBySource("conflicting-release-and-track.flac")?.reason),
    /No confident track match/i,
  );
  const conflictingTags = (
    await parseFile(path.join(root, "Fill Artist", "Fill Album", "Song Two.flac"))
  ).common;
  assert.equal(conflictingTags.mbReleaseId, release);
  assert.equal(conflictingTags.mbReleaseGroupId, undefined);

  await rm(root, { recursive: true, force: true });
  resetDatabase(db);
  clearMetadataProviderCaches();

  const noFillSource = path.join(isolatedState.baseDir, `source-${(sources += 1)}`);
  await makeTrack(path.join(noFillSource, "by-recording-only.flac"), {
    title: "Song One",
    MUSICBRAINZ_TRACKID: recording(1),
  });
  await makeTrack(path.join(noFillSource, "by-release-track-only.flac"), {
    title: "Song Two",
    MUSICBRAINZ_RELEASETRACKID: releaseTrackMbid,
  });

  const noFill = await checkAndRun(
    await operations.startIngest({ sourcePath: noFillSource, mode: "copy", fillTags: false }),
  );
  const noFillBySource = (name: string) =>
    noFill.items.find((entry) => entry.source.endsWith(name));
  assert.equal(noFillBySource("by-recording-only.flac")?.status, "done");
  assert.equal(
    noFillBySource("by-recording-only.flac")?.target,
    path.join("Fill Artist", "Fill Album", "Song One.flac"),
  );
  assert.equal(noFillBySource("by-release-track-only.flac")?.status, "done");
  assert.equal(
    noFillBySource("by-release-track-only.flac")?.target,
    path.join("Fill Artist", "Fill Album", "Song Two.flac"),
  );

  await rm(root, { recursive: true, force: true });
  resetDatabase(db);
  clearMetadataProviderCaches();

  const edgeSource = path.join(isolatedState.baseDir, `source-${(sources += 1)}`);
  await mkdir(edgeSource, { recursive: true });
  const aiffPath = path.join(edgeSource, "aiff-by-recording.aiff");
  const aiffGen = spawnSync(
    "ffmpeg",
    [
      "-y",
      "-v",
      "error",
      "-nostdin",
      "-f",
      "lavfi",
      "-i",
      "anullsrc",
      "-t",
      "0.2",
      "-c:a",
      "pcm_s16be",
      "-write_id3v2",
      "1",
      "-metadata",
      "title=Song One",
      "-metadata",
      `MusicBrainz Release Track Id=${releaseTrackMbid}`,
      aiffPath,
    ],
    { encoding: "utf8" },
  );
  assert.equal(aiffGen.status, 0, aiffGen.stderr);
  const aiffItems = (
    await checkAndRun(
      await operations.startIngest({ sourcePath: edgeSource, mode: "copy", fillTags: false }),
    )
  ).items;
  assert.equal(aiffItems[0]?.status, "done");
  assert.equal(aiffItems[0]?.target, path.join("Fill Artist", "Fill Album", "Song One.aiff"));

  await rm(root, { recursive: true, force: true });
  resetDatabase(db);
  clearMetadataProviderCaches();

  const editionEdgeSource = path.join(isolatedState.baseDir, `source-${(sources += 1)}`);
  await makeTrack(path.join(editionEdgeSource, "hidden-edition.flac"), {
    title: "Song Two",
    MUSICBRAINZ_RELEASEGROUPID: releaseGroup.toUpperCase(),
    MUSICBRAINZ_ALBUMID: hiddenEditionMbid.toUpperCase(),
    MUSICBRAINZ_RELEASETRACKID: hiddenTrackMbid.toUpperCase(),
  });
  await makeTrack(path.join(editionEdgeSource, "hidden-recording-only.flac"), {
    title: "Hidden Bonus",
    MUSICBRAINZ_TRACKID: recording(6).toUpperCase(),
  });
  await makeTrack(path.join(editionEdgeSource, "disc-two-recording.flac"), {
    artist: "Fill Artist",
    album: "Fill Album",
    title: "Song Two",
    disc: "2",
    MUSICBRAINZ_TRACKID: recording(2),
  });
  const editionEdgeItems = (
    await checkAndRun(
      await operations.startIngest({ sourcePath: editionEdgeSource, mode: "copy", fillTags: true }),
    )
  ).items;
  const edgeBySource = (name: string) =>
    editionEdgeItems.find((entry) => entry.source.endsWith(name));
  assert.equal(edgeBySource("hidden-edition.flac")?.status, "done");
  assert.equal(
    edgeBySource("hidden-edition.flac")?.target,
    path.join("Fill Artist", "Fill Album", "04 - Song Two.flac"),
  );
  assert.equal(edgeBySource("hidden-recording-only.flac")?.status, "done");
  assert.equal(
    edgeBySource("hidden-recording-only.flac")?.target,
    path.join("Fill Artist", "Fill Album", "05 - Hidden Bonus.flac"),
  );
  assert.equal(edgeBySource("disc-two-recording.flac")?.status, "done");
  assert.equal(
    edgeBySource("disc-two-recording.flac")?.target,
    path.join("Fill Artist", "Fill Album", "2-01 - Song Two.flac"),
  );
  const discTwoTags = (
    await parseFile(path.join(root, "Fill Artist", "Fill Album", "2-01 - Song Two.flac"))
  ).common;
  assert.equal(discTwoTags.mbReleaseId, discTwoEditionMbid);

  await rm(root, { recursive: true, force: true });
  resetDatabase(db);
  clearMetadataProviderCaches();

  const filenameAndGuestSource = path.join(isolatedState.baseDir, `source-${(sources += 1)}`);
  await makeTrack(path.join(filenameAndGuestSource, "99 - Song One.flac"), {
    title: "Song One",
    MUSICBRAINZ_RELEASEGROUPID: releaseGroup,
    MUSICBRAINZ_TRACKID: recording(1),
  });
  await makeTrack(path.join(filenameAndGuestSource, "guest-bonus.flac"), {
    artist: "Guest Artist",
    album: "Fill Album",
    title: "Bonus Intro",
    MUSICBRAINZ_RELEASEGROUPID: releaseGroup,
    MUSICBRAINZ_ALBUMID: deluxe,
  });
  const filenameAndGuestItems = (
    await checkAndRun(
      await operations.startIngest({
        sourcePath: filenameAndGuestSource,
        mode: "copy",
        fillTags: true,
      }),
    )
  ).items;
  const fgBySource = (name: string) =>
    filenameAndGuestItems.find((entry) => entry.source.endsWith(name));
  assert.equal(fgBySource("99 - Song One.flac")?.status, "done");
  assert.equal(
    fgBySource("99 - Song One.flac")?.target,
    path.join("Fill Artist", "Fill Album", "01 - Song One.flac"),
  );
  assert.equal(
    (await parseFile(path.join(root, "Fill Artist", "Fill Album", "01 - Song One.flac"))).common
      .trackNumber,
    1,
  );
  assert.equal(fgBySource("guest-bonus.flac")?.status, "done");
  assert.equal(
    fgBySource("guest-bonus.flac")?.target,
    path.join("Fill Artist", "Fill Album", "01 - Bonus Intro.flac"),
  );

  await rm(root, { recursive: true, force: true });
  resetDatabase(db);
  clearMetadataProviderCaches();

  const outageSource = path.join(isolatedState.baseDir, `source-${(sources += 1)}`);
  await makeTrack(path.join(outageSource, "missing-album-during-outage.flac"), {
    artist: "Fill Artist",
    title: "Outage Song",
  });
  providerDown = true;
  const outageItems = (
    await checkAndRun(
      await operations.startIngest({ sourcePath: outageSource, mode: "copy", fillTags: true }),
    )
  ).items;
  providerDown = false;
  assert.equal(outageItems[0]?.status, "skipped");
  assert.match(requireValue(outageItems[0]?.reason), /Metadata provider unavailable/);
});

function requireValue<T>(value: T | null | undefined): T {
  assert.ok(value != null);
  return value;
}

test("unmatched tracks on the same album get independent recording lookups", async () => {
  const { listenbrainzLookupRecording } =
    await import("../../backend/services/apiClients/listenbrainz.ts");
  const { planTagFill } = await import("../../backend/services/libraryFiles/tagFill.ts");
  const cache = new Map();
  for (const title of ["First track", "Second track"]) {
    const filePath = await makeTrack(path.join(outside, title + ".flac"), {
      artist: "Missing Artist",
      album: "Missing Album",
      title,
    });
    await planTagFill(
      {
        filePath,
        album: { title: "Missing Album", releaseGroupMbid: null, releaseMbid: null, year: null },
        artist: { name: "Missing Artist", mbid: null },
        file: { title, trackNumber: null, discNumber: null, durationMs: null },
      },
      cache,
    );
  }
  assert.deepEqual(
    vi.mocked(listenbrainzLookupRecording).mock.calls.map(([input]) => input.recordingName),
    ["First track", "Second track"],
  );
});
