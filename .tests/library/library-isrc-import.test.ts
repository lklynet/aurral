import "../helpers/unpacedMetadata.ts";
import { json, stubFetch, stubMissingMusicbrainz } from "../helpers/stubFetch.ts";
import { afterAll, beforeEach, test, vi, type TestContext } from "vite-plus/test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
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
  { getLibraryFileOperation },
  { resolveDownloadRoot },
  { clearMetadataProviderCaches, getAlbumByMbid },
  { retagLibraryAlbum },
  { matchLibraryTrack },
  { scanConfiguredLibrary },
] = await setupIsolatedBackend(
  "library-isrc-import",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/libraryFileScanner.ts"),
  () => import("../../backend/services/libraryFiles/operations.ts"),
  () => import("../../backend/services/libraryFiles/operationStore.ts"),
  () => import("../../backend/services/downloadPaths.ts"),
  () => import("../../backend/services/providers/metadataProvider.ts"),
  () => import("../../backend/services/libraryFiles/editionRetag.ts"),
  () => import("../../backend/services/libraryFiles/trackMatch.ts"),
  () => import("../../backend/services/libraryIndexService.ts"),
);

const root = resolveDownloadRoot();
const outside = path.join(isolatedState.baseDir, "outside");

const artistA = "5a5a5a5a-0000-4000-8000-0000000000aa";
const albumARg = "5a5a5a5a-0000-4000-8000-000000000001";
const albumARel = "5a5a5a5a-0000-4000-8000-0000000000e1";
const recA1 = "5a5a5a5a-0000-4000-8000-000000000101";
const recA2 = "5a5a5a5a-0000-4000-8000-000000000102";

const artistB = "5b5b5b5b-0000-4000-8000-0000000000bb";
const albumBRg = "5b5b5b5b-0000-4000-8000-000000000002";
const albumBRel = "5b5b5b5b-0000-4000-8000-0000000000e2";
const recB1 = "5b5b5b5b-0000-4000-8000-000000000201";

const albumCRg = "5c5c5c5c-0000-4000-8000-000000000003";
const albumCRel = "5c5c5c5c-0000-4000-8000-0000000000e3";
const recC1 = "5c5c5c5c-0000-4000-8000-000000000301";

let idRequests: string[][] = [];
let searchRequests = 0;

const metadataServer = await createMockHttpServer((request, response) => {
  const url = new URL(request.url || "/", "http://127.0.0.1");
  const { pathname } = url;
  response.setHeader("content-type", "application/json");

  if (pathname === "/v1/ids") {
    const keys = (url.searchParams.get("keys") || "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    idRequests.push(keys);
    const ids: Record<string, unknown> = {};
    for (const key of keys) {
      if (key === "isrc:USAAA2400001") {
        ids[key] = { recordingId: recA1, artistId: artistA, albumId: albumARg };
      } else if (key === "isrc:USAAA2400002") {
        ids[key] = { recordingId: recA2, artistId: artistA, albumId: albumARg };
      } else if (key === "isrc:USBBB2400001") {
        ids[key] = { recordingId: recB1, artistId: artistB, albumId: albumBRg };
      }
    }
    response.end(JSON.stringify({ ids }));
    return;
  }

  if (pathname === `/v1/album/${albumARg}`) {
    response.end(
      JSON.stringify({
        id: albumARg,
        title: "Daybreak",
        artistId: artistA,
        artists: [{ id: artistA, name: "Solaris" }],
        releaseDate: "2024-03-01",
        genres: ["french house", "nu-disco", "house", "pop"],
        releases: [
          {
            id: albumARel,
            status: "Official",
            tracks: [
              {
                id: "a-t1",
                recordingId: recA1,
                title: "First Light",
                artistId: artistA,
                durationMs: 200,
                trackPosition: 1,
                mediumNumber: 1,
              },
              {
                id: "a-t2",
                recordingId: recA2,
                title: "Second Wind",
                artistId: artistA,
                durationMs: 200,
                trackPosition: 2,
                mediumNumber: 1,
              },
            ],
          },
        ],
      }),
    );
    return;
  }

  if (pathname === `/v1/album/${albumBRg}`) {
    response.end(
      JSON.stringify({
        id: albumBRg,
        title: "After Hours",
        artistId: artistB,
        artists: [{ id: artistB, name: "Nocturne" }],
        releaseDate: "2024-05-10",
        genres: ["synthwave", "darksynth"],
        releases: [
          {
            id: albumBRel,
            status: "Official",
            tracks: [
              {
                id: "b-t1",
                recordingId: recB1,
                title: "Midnight Run",
                artistId: artistB,
                durationMs: 200,
                trackPosition: 1,
                mediumNumber: 1,
              },
            ],
          },
        ],
      }),
    );
    return;
  }

  if (pathname === `/v1/album/${albumCRg}`) {
    response.end(
      JSON.stringify({
        id: albumCRg,
        title: "Silent Echo",
        artistId: artistB,
        artists: [{ id: artistB, name: "Nocturne" }],
        releaseDate: "2023-09-12",
        genres: [],
        releases: [
          {
            id: albumCRel,
            status: "Official",
            tracks: [
              {
                id: "c-t1",
                recordingId: recC1,
                title: "Echo One",
                artistId: artistB,
                durationMs: 200,
                trackPosition: 1,
                mediumNumber: 1,
              },
            ],
          },
        ],
      }),
    );
    return;
  }

  if (pathname === `/v1/artist/${artistB}`) {
    response.end(
      JSON.stringify({
        id: artistB,
        name: "Nocturne",
        genres: ["ambient", "downtempo", "electronic", "idm"],
        albums: [],
      }),
    );
    return;
  }

  if (pathname.startsWith("/v1/search/")) {
    searchRequests += 1;
    response.end(JSON.stringify({ albums: [], artists: [] }));
    return;
  }

  response.statusCode = 404;
  response.end(JSON.stringify({ error: "Not found" }));
});

beforeEach(async (t) => {
  stubMissingMusicbrainz(t);
  const client = await import("../../backend/services/apiClients/listenbrainz.ts");
  const mapper = vi.spyOn(client, "listenbrainzLookupRecording").mockResolvedValue(null);
  t.onTestFinished(() => {
    mapper.mockRestore();
  });
  idRequests = [];
  searchRequests = 0;
  resetDatabase(db);
  clearMetadataProviderCaches();
  dbOps.updateSettings({
    integrations: { metadata: { baseUrl: metadataServer.url } },
  });
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

afterAll(async () => {
  await metadataServer.close();
  await cleanupIsolatedState(isolatedState);
});

async function runOperation(operation: Awaited<ReturnType<typeof operations.startIngest>>) {
  assert.ok(operation != null);
  for (let slice = 0; slice < 100; slice += 1) {
    if ((await operations.runLibraryFileOperation(operation.id)).done) break;
  }
  const done = getLibraryFileOperation(operation.id);
  assert.ok(done != null);
  assert.equal(done.status, "complete");
  return {
    operation: done,
    items: operations.describeLibraryFileOperationItems(done, {}),
  };
}

test("ingest batches ISRCs in one lookup, validates tracks, fills top-3 formatted genres, and respects stronger tags", async () => {
  const folder = path.join(outside, "untagged-rip");
  await makeTrack(path.join(folder, "track1.flac"), {
    ISRC: "USAAA2400001",
    title: "First Light",
  });
  await makeTrack(path.join(folder, "track2.flac"), {
    ISRC: "USAAA2400002",
    title: "Second Wind",
  });
  await makeTrack(path.join(folder, "conflict.flac"), {
    ISRC: "USAAA2400001",
    album: "Completely Different Greatest Hits",
    title: "First Light",
  });
  await makeTrack(path.join(folder, "already-tagged.flac"), {
    ISRC: "USAAA2400001",
    MUSICBRAINZ_RELEASEGROUPID: albumBRg,
    MUSICBRAINZ_RELEASEID: albumBRel,
    MUSICBRAINZ_TRACKID: recB1,
    artist: "Nocturne",
    album: "After Hours",
    title: "Midnight Run",
    track: "1",
  });

  const { items } = await runOperation(
    await operations.startIngest({
      sourcePath: folder,
      mode: "copy",
      monitor: "none",
      fillTags: true,
    }),
  );
  assert.equal(idRequests.length, 1);
  assert.deepEqual([...idRequests[0]!].sort(), ["isrc:USAAA2400001", "isrc:USAAA2400002"]);
  assert.equal(searchRequests, 0);

  const byFile = new Map(items.map((item) => [path.basename(item.source), item]));
  assert.equal(byFile.get("track1.flac")?.status, "done");
  assert.equal(byFile.get("track2.flac")?.status, "done");
  assert.equal(byFile.get("conflict.flac")?.status, "skipped");
  assert.equal(byFile.get("already-tagged.flac")?.status, "done");

  const track1Meta = await parseFile(path.join(root, byFile.get("track1.flac")!.target!));
  assert.equal(track1Meta.common.mbReleaseGroupId, albumARg);
  assert.equal(track1Meta.common.mbRecordingId, recA1);
  assert.deepEqual(track1Meta.common.genres, ["French House", "Nu Disco", "House"]);

  const taggedMeta = await parseFile(path.join(root, byFile.get("already-tagged.flac")!.target!));
  assert.equal(taggedMeta.common.mbReleaseGroupId, albumBRg);
  assert.equal(taggedMeta.common.mbRecordingId, recB1);
  assert.deepEqual(taggedMeta.common.genres, ["Synthwave", "Darksynth"]);
});

test("ingest handles mixed-album folders via ISRC without merging unrelated albums", async () => {
  const mixed = path.join(outside, "mixed-folder");
  await makeTrack(path.join(mixed, "a.flac"), {
    ISRC: "USAAA2400001",
    title: "First Light",
  });
  await makeTrack(path.join(mixed, "b.flac"), {
    ISRC: "USBBB2400001",
    title: "Midnight Run",
  });

  const { items } = await runOperation(
    await operations.startIngest({
      sourcePath: mixed,
      mode: "copy",
      monitor: "none",
      fillTags: true,
    }),
  );
  assert.equal(idRequests.length, 1);
  assert.deepEqual([...idRequests[0]!].sort(), ["isrc:USAAA2400001", "isrc:USBBB2400001"]);

  const byFile = new Map(items.map((item) => [path.basename(item.source), item]));
  const aMeta = await parseFile(path.join(root, byFile.get("a.flac")!.target!));
  const bMeta = await parseFile(path.join(root, byFile.get("b.flac")!.target!));
  assert.equal(aMeta.common.mbReleaseGroupId, albumARg);
  assert.equal(bMeta.common.mbReleaseGroupId, albumBRg);
  assert.deepEqual(aMeta.common.genres, ["French House", "Nu Disco", "House"]);
  assert.deepEqual(bMeta.common.genres, ["Synthwave", "Darksynth"]);
});

test("ingest rejects reused ISRC hints when track title or duration contradicts the recording", async () => {
  const folder = path.join(outside, "reused-isrc");
  await makeTrack(path.join(folder, "wrong-title.flac"), {
    ISRC: "USAAA2400001",
    artist: "Solaris",
    album: "Daybreak",
    title: "Bonus Acoustic Demo",
  });
  await makeTrack(
    path.join(folder, "wrong-duration.flac"),
    {
      ISRC: "USAAA2400001",
      artist: "Solaris",
      album: "Daybreak",
      title: "First Light",
    },
    { seconds: 25 },
  );

  await makeTrack(
    path.join(folder, "Solaris - First Light.flac"),
    {
      ISRC: "USAAA2400001",
    },
    { seconds: 1 },
  );

  const { items } = await runOperation(
    await operations.startIngest({
      sourcePath: folder,
      mode: "copy",
      monitor: "none",
      fillTags: true,
    }),
  );
  const byFile = new Map(items.map((item) => [path.basename(item.source), item]));
  for (const name of ["wrong-title.flac", "wrong-duration.flac"]) {
    const entry = byFile.get(name);
    assert.ok(entry?.target);
    const meta = await parseFile(path.join(root, entry.target));
    assert.equal(meta.common.mbRecordingId, undefined);
  }
  const untagged = byFile.get("Solaris - First Light.flac");
  assert.equal(untagged?.status, "done");
  assert.ok(untagged?.target);
  const untaggedMeta = await parseFile(path.join(root, untagged.target));
  assert.equal(untaggedMeta.common.mbRecordingId, recA1);
  assert.equal(untaggedMeta.common.mbReleaseGroupId, albumARg);
});

test("edition retagging and explicit track matching write formatted catalog genres with artist fallback", async () => {
  const albumFile = await makeTrack(
    path.join(root, "Nocturne", "Silent Echo", "01 - Echo One.flac"),
    {
      artist: "Nocturne",
      album: "Silent Echo",
      title: "Echo One",
      track: "1",
      MUSICBRAINZ_RELEASEGROUPID: albumCRg,
      MUSICBRAINZ_RELEASEID: albumCRel,
      MUSICBRAINZ_TRACKID: recC1,
      genre: "Old Junk Genre",
    },
  );
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const albumRow = db
    .prepare<[string], { id: number }>("SELECT id FROM library_albums WHERE release_group_mbid = ?")
    .get(albumCRg);
  const trackRow = db
    .prepare<[string], { id: number }>("SELECT id FROM library_tracks WHERE mbid = ?")
    .get(recC1);
  assert.ok(albumRow && trackRow);

  const group = await getAlbumByMbid(albumCRg);
  await retagLibraryAlbum(albumRow.id, group, group.releases[0]!);
  const afterRetag = await parseFile(albumFile);
  assert.deepEqual(afterRetag.common.genres, ["Ambient", "Downtempo", "Electronic"]);

  const matched = await matchLibraryTrack(trackRow.id, recC1);
  assert.equal("error" in matched, false);
  const afterMatch = await parseFile(albumFile);
  assert.deepEqual(afterMatch.common.genres, ["Ambient", "Downtempo", "Electronic"]);
});

async function scanUntaggedAlbum(t: TestContext, songs: { title: string; isrc?: string }[]) {
  const fetchBefore = globalThis.fetch;
  stubFetch(t, (url, init) =>
    url.hostname === "musicbrainz.org" && url.pathname === "/ws/2/release-group"
      ? json({ count: 0, "release-groups": [] })
      : fetchBefore(url, init),
  );
  const album = "The Legacy Collection: Daybreak";
  for (const [index, { title, isrc }] of songs.entries()) {
    await makeTrack(path.join(outside, album, `0${index + 1}.flac`), {
      albumartist: "Various Artists",
      artist: "Solaris",
      album,
      title,
      track: String(index + 1),
      ...(isrc && { ISRC: isrc }),
    });
  }
  const scan = () => scanConfiguredLibrary({ musicRoot: outside, includeReadOnly: false });
  await scan();
  return {
    scan,
    releaseGroups: db
      .prepare<[], string | null>("SELECT release_group_mbid FROM library_albums")
      .pluck()
      .all(),
  };
}

test("an album whose title finds nothing takes the release group most of its songs' ISRCs name", async (t) => {
  const { scan, releaseGroups } = await scanUntaggedAlbum(t, [
    { title: "First Light", isrc: "USAAA2400001" },
    { title: "Second Wind", isrc: "US-AAA-24-00002" },
    { title: "Unreleased Demo" },
  ]);

  assert.deepEqual(releaseGroups, [albumARg]);
  assert.deepEqual(idRequests, [["isrc:USAAA2400001", "isrc:USAAA2400002"]]);
  await scan();
  assert.equal(idRequests.length, 1);
});

test.for([
  ["one song", [{ title: "First Light", isrc: "USAAA2400001" }]],
  [
    "songs from different albums",
    [
      { title: "First Light", isrc: "USAAA2400001" },
      { title: "Midnight Run", isrc: "USBBB2400001" },
    ],
  ],
  [
    "half of its songs",
    [
      { title: "First Light", isrc: "USAAA2400001" },
      { title: "Second Wind", isrc: "USAAA2400002" },
      { title: "Unreleased Demo" },
      { title: "Another Demo" },
    ],
  ],
] as const)("ISRCs of only %s leave an album unidentified", async ([, songs], t) => {
  const { scan, releaseGroups } = await scanUntaggedAlbum(t, [...songs]);

  assert.deepEqual(releaseGroups, [null]);
  const asked = idRequests.length;
  await scan();
  assert.equal(idRequests.length, asked);
});
