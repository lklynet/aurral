import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, test } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { flacHeader } from "../helpers/flacFixture.ts";

const [isolatedState, { db }, { scanMusicRoot }, { getLibrarySearchPage }] =
  await setupIsolatedBackend(
    "library-scan-search-atomicity",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/services/libraryFileScanner.ts"),
    () => import("../../backend/services/libraryQueryService.ts"),
  );

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("committed scan batches are searchable before withLibraryScan finishes", async () => {
  const musicRoot = path.join(isolatedState.dataDir, "scan-batch-search-music");
  const albumDir = path.join(musicRoot, "Batch Artist", "Batch Album");
  await mkdir(albumDir, { recursive: true });
  const totalFiles = 26;
  for (let i = 1; i <= totalFiles; i += 1) {
    const label = String(i).padStart(2, "0");
    await writeFile(
      path.join(albumDir, `${label} Batch Song ${label}.flac`),
      flacHeader([
        "ARTIST=Batch Artist",
        "ALBUM=Batch Album",
        `TITLE=Batch Song ${label}`,
        `TRACKNUMBER=${i}`,
      ]),
    );
  }

  let committedTrackCount = 0;
  let midScanTitles: string[] = [];
  let midScanDocsCount = 0;
  const aborted = new Error("simulated crash after first batch commit");

  await assert.rejects(
    scanMusicRoot({
      source: "aurral",
      rootPath: musicRoot,
      syncSearch: true,
      progress: {
        total: () => {},
        done: (count) => {
          if (count !== 25) return;
          // Runs immediately after batch 1 commits while withLibraryScan is still open.
          committedTrackCount =
            db.prepare<[], { count: number }>("SELECT COUNT(*) AS count FROM library_tracks").get()
              ?.count ?? 0;
          midScanDocsCount =
            db
              .prepare<[], { count: number }>(
                "SELECT COUNT(*) AS count FROM library_search_documents WHERE entity_kind = 'track'",
              )
              .get()?.count ?? 0;
          midScanTitles = getLibrarySearchPage({
            query: "Batch Song 01",
            source: "all",
            availableOnly: true,
          }).tracks.tracks.map((track) => track.title);
          throw aborted;
        },
      },
      metadataReader: (filePath) => {
        const match = /(\d+)\.flac$/.exec(filePath);
        const num = match?.[1] ?? "01";
        return Promise.resolve({
          format: { duration: 180, bitrate: 320_000, container: "FLAC" },
          common: {
            artist: "Batch Artist",
            albumartist: "Batch Artist",
            album: "Batch Album",
            title: `Batch Song ${num}`,
            track: { no: Number(num), of: totalFiles },
            disk: { no: 1, of: 1 },
          },
        });
      },
    }),
    aborted,
  );

  assert.equal(committedTrackCount, 25);
  assert.equal(midScanDocsCount, 25);
  assert.deepEqual(midScanTitles, ["Batch Song 01"]);
});

test("direct track writes inside withLibraryScan sync search immediately and batch rollbacks stay atomic", async () => {
  const store = await import("../../backend/services/libraryMediaStore.ts");

  assert.throws(
    () => store.withTrackSearchBatch(() => {}),
    /withTrackSearchBatch must run inside a database transaction/,
  );

  let directTitles: string[] = [];
  await store.withLibraryScan("aurral", null, () => {
    const artist = store.upsertLibraryArtist({
      identityKey: "direct:artist:1",
      name: "Direct Scan Artist",
    });
    const album = store.upsertLibraryAlbum({
      identityKey: "direct:album:1",
      artistId: artist.id,
      title: "Direct Scan Album",
    });
    const track = store.upsertLibraryTrack({
      identityKey: "direct:track:1",
      title: "Direct Immediate Song",
      artistName: artist.name,
    });
    store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
    store.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path: "/music/direct-immediate.flac",
      available: true,
    });
    directTitles = getLibrarySearchPage({
      query: "Direct Immediate Song",
      source: "all",
      availableOnly: true,
    }).tracks.tracks.map((entry) => entry.title);
    return Promise.resolve({ filesSeen: 1, filesIndexed: 1, filesFailed: 0 });
  });
  assert.deepEqual(directTitles, ["Direct Immediate Song"]);

  assert.throws(
    () =>
      db.transaction(() =>
        store.withTrackSearchBatch(() => {
          const artist = store.upsertLibraryArtist({
            identityKey: "rollback:artist:1",
            name: "Rollback Artist",
          });
          const album = store.upsertLibraryAlbum({
            identityKey: "rollback:album:1",
            artistId: artist.id,
            title: "Rollback Album",
          });
          const track = store.upsertLibraryTrack({
            identityKey: "rollback:track:1",
            title: "Rolled Back Track",
            artistName: artist.name,
          });
          store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
          throw new Error("rollback batch");
        }),
      )(),
    /rollback batch/,
  );
  assert.deepEqual(
    getLibrarySearchPage({ query: "Rolled Back Track", source: "all", availableOnly: false }).tracks
      .tracks,
    [],
  );
});
