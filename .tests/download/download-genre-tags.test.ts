import { test, afterAll, beforeEach } from "vite-plus/test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { parseFile } from "music-metadata";
import { VARIOUS_ARTISTS_MBID } from "../../lib/artistCredit.ts";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  createMockHttpServer,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [isolatedState, { db }, { dbOps }, { writeAudioMetadata }, { clearMetadataProviderCaches }] =
  await setupIsolatedBackend(
    "download-genre-tags",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/db/helpers/index.ts"),
    () => import("../../backend/services/downloadUtils.ts"),
    () => import("../../backend/services/providers/metadataProvider.ts"),
  );

const ARTIST_MBID = "056e4f3e-d505-4dad-8ec1-d04f521cbb56";
const PERFORMER_MBID = "561d854a-6a28-4aa7-8c99-323e6ce46c2a";
const ALBUM_MBID = "48117b90-a16e-34ca-a514-19c702df1158";

const job = {
  trackName: "One More Time",
  artistName: "Daft Punk",
  artistMbid: ARTIST_MBID,
  albumName: "Discovery",
  albumMbid: ALBUM_MBID,
};

function makeMp3(name: string, genre: string | null = null) {
  const filePath = path.join(isolatedState.baseDir, name);
  const result = spawnSync(
    "ffmpeg",
    ["-loglevel", "error", "-nostdin", "-y", "-f", "lavfi", "-i", "anullsrc", "-t", "0.2"]
      .concat(genre ? ["-metadata", `genre=${genre}`] : [])
      .concat(["-c:a", "libmp3lame", filePath]),
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  return filePath;
}

async function withMockMetadata(
  handler: Parameters<typeof createMockHttpServer>[0],
  run: () => Promise<unknown>,
) {
  const server = await createMockHttpServer(handler);
  const previous = dbOps.getSettings();
  dbOps.updateSettings({
    integrations: {
      ...previous.integrations,
      metadata: { baseUrl: server.url },
    },
  });
  clearMetadataProviderCaches();
  try {
    await run();
  } finally {
    dbOps.updateSettings(previous);
    clearMetadataProviderCaches();
    await server.close();
  }
}

beforeEach(() => {
  resetDatabase(db);
  clearMetadataProviderCaches();
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("a download is tagged with its album's top 3 formatted genres", async () => {
  const filePath = makeMp3("genres.mp3", "Other");
  const genres = ["house", "french house", "disco", "electronic", "dance", "filter house"];

  await withMockMetadata(
    (_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ id: job.albumMbid, title: job.albumName, genres }));
    },
    () => writeAudioMetadata(filePath, job),
  );

  assert.deepEqual((await parseFile(filePath)).common.genres, ["House", "French House", "Disco"]);
});

test("a download falls back to artist genres when its album has none", async () => {
  const filePath = makeMp3("artist-fallback.mp3", "Unknown");

  await withMockMetadata(
    (request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url?.includes("/v1/artist/")) {
        response.end(
          JSON.stringify({
            id: ARTIST_MBID,
            name: "Daft Punk",
            genres: ["electronic", "french house", "house", "disco"],
          }),
        );
        return;
      }
      response.end(
        JSON.stringify({
          id: ALBUM_MBID,
          title: "Obscure EP",
          artistId: ARTIST_MBID,
          artists: [{ id: ARTIST_MBID, name: "Daft Punk" }],
          genres: [],
        }),
      );
    },
    () => writeAudioMetadata(filePath, job),
  );

  assert.deepEqual((await parseFile(filePath)).common.genres, [
    "Electronic",
    "French House",
    "House",
  ]);
});

test("a compilation download skips Various Artists and falls back to the track performer", async () => {
  const filePath = makeMp3("compilation.mp3", "Other");
  let requestedVa = false;

  await withMockMetadata(
    (request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url?.includes(VARIOUS_ARTISTS_MBID)) {
        requestedVa = true;
        response.end(
          JSON.stringify({ id: VARIOUS_ARTISTS_MBID, name: "Various Artists", genres: ["Pop"] }),
        );
        return;
      }
      if (request.url?.includes(`/v1/artist/${PERFORMER_MBID}`)) {
        response.end(
          JSON.stringify({ id: PERFORMER_MBID, name: "Miles Davis", genres: ["jazz", "bebop"] }),
        );
        return;
      }
      response.end(
        JSON.stringify({
          id: ALBUM_MBID,
          title: "Late Night Crate",
          artistId: VARIOUS_ARTISTS_MBID,
          artists: [{ id: VARIOUS_ARTISTS_MBID, name: "Various Artists" }],
          genres: [],
        }),
      );
    },
    () =>
      writeAudioMetadata(filePath, {
        ...job,
        albumArtist: "Various Artists",
        artistName: "Miles Davis",
        artistMbid: PERFORMER_MBID,
      }),
  );

  assert.equal(requestedVa, false);
  assert.deepEqual((await parseFile(filePath)).common.genres, ["Jazz", "Bebop"]);
});

test("a download normalizes recognized file genres and clears junk when catalog answers empty", async () => {
  const recognizedPath = makeMp3("recognized.mp3", "Alt/Indie");
  const junkPath = makeMp3("junk.mp3", "Unclassifiable");

  await withMockMetadata(
    (request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url?.includes("/v1/artist/")) {
        response.end(JSON.stringify({ id: ARTIST_MBID, name: "Daft Punk", genres: [] }));
        return;
      }
      response.end(
        JSON.stringify({
          id: ALBUM_MBID,
          title: "Untagged EP",
          artistId: ARTIST_MBID,
          artists: [{ id: ARTIST_MBID, name: "Daft Punk" }],
          genres: [],
        }),
      );
    },
    async () => {
      await writeAudioMetadata(recognizedPath, job);
      await writeAudioMetadata(junkPath, job);
    },
  );

  assert.deepEqual((await parseFile(recognizedPath)).common.genres, [
    "Alternative Rock",
    "Indie Rock",
  ]);
  assert.deepEqual((await parseFile(junkPath)).common.genres ?? [], []);
});

test("a download keeps its own genre when the album's genres can't be read", async () => {
  const filePath = makeMp3("unreachable.mp3", "Electronic");

  await withMockMetadata(
    (_request, response) => {
      response.statusCode = 503;
      response.end();
    },
    () => writeAudioMetadata(filePath, job),
  );

  const { common } = await parseFile(filePath);
  assert.deepEqual(common.genres, ["Electronic"]);
  assert.equal(common.title, "One More Time");
});
