import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { parseBuffer } from "music-metadata";
import { afterAll, test } from "vite-plus/test";
import * as v from "valibot";
import { extractZipEntry, readZipEntries } from "../../backend/services/zip.ts";
import {
  cleanupIsolatedState,
  createMockHttpServer,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { writeFlacFixture } from "../helpers/flacFixture.ts";
import { subsonicPayload } from "../subsonic/subsonicPayload.ts";

const [
  state,
  { db },
  { dbOps, userOps },
  { hashPassword },
  { createSession },
  { app },
  { withDownloadSlot, MAX_CONCURRENT_DOWNLOAD_TRANSCODES },
] = await setupIsolatedBackend(
  "file-downloads",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/passwordHash.ts"),
  () => import("../../backend/config/session-helpers.ts"),
  () => import("../../backend/app.ts"),
  () => import("../../backend/services/fileDownloadService.ts"),
);

dbOps.updateSettings({
  onboardingComplete: true,
  security: { localNetworkBypass: { enabled: false } },
});
const hash = hashPassword("password123");
const listener = userOps.createUser("listener", hash);
const restricted = userOps.createUser("restricted", hash, "user", { downloadFiles: false });
assert.ok(listener && restricted);
const session = createSession(listener.id).token;
const denied = { authorization: `Bearer ${createSession(restricted.id).token}` };
const headers = { authorization: `Bearer ${session}` };
const server = await createMockHttpServer(getRequestListener(app.fetch));
const root = `${server.url}/api/library/file-downloads`;
const get = (path: string) => fetch(root + path, { headers });
const bytes = async (response: Response) => {
  assert.equal(response.status, 200);
  return Buffer.from(await response.arrayBuffer());
};

afterAll(async () => {
  await server.close();
  await cleanupIsolatedState(state);
});

db.exec(`
  INSERT INTO library_artists (id, identity_key, name, created_at, updated_at)
    VALUES (1, 'artist', 'Artist', 1, 1);
  INSERT INTO library_albums (id, identity_key, artist_id, title, created_at, updated_at)
    VALUES (1, 'album', 1, 'Album', 1, 1), (2, 'single', 1, 'Single', 1, 1),
           (3, 'converted', 1, 'Converted', 1, 1);
`);
function addFile(id: number, album: number, disc: number, file: string, source = "aurral") {
  db.prepare(
    `INSERT INTO library_tracks (id, identity_key, title, created_at, updated_at)
     VALUES (?, ?, 'Track', 1, 1)`,
  ).run(id, `track:${id}`);
  db.prepare(
    `INSERT INTO library_album_tracks (album_id, track_id, disc_number, track_number, created_at)
     VALUES (?, ?, ?, ?, 1)`,
  ).run(album, id, disc, id);
  db.prepare(
    `INSERT INTO library_media_files
       (track_id, album_id, source, path, format, available, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, 1, 1)`,
  ).run(id, album, source, file, file.split(".").pop());
}
const originals = new Map<number, string>();
for (const id of [3, 2, 1, 4]) {
  const file = await writeFlacFixture(join(state.baseDir, String(id), "Song.flac"), { track: id });
  originals.set(id, file);
  addFile(id, id === 4 ? 2 : 1, id === 3 ? 2 : 1, file);
}
addFile(5, 2, 1, "friend://grant/2/5", "friend");
addFile(6, 2, 1, "friend://grant/2/6");

test("original tracks support attachment, HEAD and ranges and exclude remote files", async () => {
  const url = `${root}/track/1/1`;
  const data = await readFile(originals.get(1)!);
  const response = await fetch(url, { headers });
  assert.match(response.headers.get("content-disposition") || "", /^attachment;.*Song.flac/);
  assert.equal(response.headers.get("cache-control"), "private, no-store, no-transform");
  assert.equal(response.headers.get("x-accel-buffering"), "no");
  assert.deepEqual(await bytes(response), data);
  const head = await fetch(url, { method: "HEAD", headers });
  assert.equal(head.status, 200);
  assert.equal(Number(head.headers.get("content-length")), data.length);
  const range = await fetch(url, { headers: { ...headers, range: "bytes=2-8" } });
  assert.equal(range.status, 206);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), data.subarray(2, 9));
  for (const path of ["/track/1/99", "/track/2/1", "/track/2/5", "/track/2/6", "/album/99"]) {
    assert.equal((await get(path)).status, 404);
  }
  for (const query of ["format=aac", "maxBitRate=1", "maxBitRate=abc"]) {
    assert.equal((await get(`/album/1?${query}`)).status, 400);
  }
  assert.deepEqual(await bytes(await get("/album/2")), await readFile(originals.get(4)!));
});

async function checkAudio(data: Buffer, format: string) {
  const mimeType = format === "mp3" ? "audio/mpeg" : "audio/ogg";
  const metadata = await parseBuffer(data, { mimeType }, { duration: true });
  assert.match(metadata.format.codec || "", format === "mp3" ? /MPEG/ : /Opus/);
}

for (const format of ["raw", "mp3", "opus"] as const) {
  test(`${format} albums have ordered, unique, extractable files`, async () => {
    const response = await get(`/album/1?format=${format}`);
    assert.equal(response.headers.get("content-type"), "application/zip");
    assert.match(response.headers.get("content-disposition") || "", /Artist - Album.zip/);
    const data = await bytes(response);
    if (format === "raw") assert.equal(Number(response.headers.get("content-length")), data.length);
    else assert.equal(data.readUInt16LE(6) & 8, 8);
    const zip = join(state.baseDir, `${format}.zip`);
    await writeFile(zip, data);
    const entries = await readZipEntries(zip);
    const extension = format === "raw" ? "flac" : format;
    assert.deepEqual(
      entries.map((entry) => entry.name),
      ["Disc 1/Song", "Disc 1/Song (2)", "Disc 2/Song"].map(
        (name) => `Artist - Album/${name}.${extension}`,
      ),
    );
    for (const [index, entry] of entries.entries()) {
      if (format !== "raw") {
        const descriptor = entry.dataOffset + entry.size;
        assert.equal(data.readUInt32LE(descriptor), 0x08074b50);
        assert.equal(data.readUInt32LE(descriptor + 4), entry.crc);
        assert.equal(data.readBigUInt64LE(descriptor + 8), BigInt(entry.size));
        assert.equal(data.readBigUInt64LE(descriptor + 16), BigInt(entry.size));
      }
      const output = join(state.baseDir, `${index}.${extension}`);
      await extractZipEntry(zip, entry, output);
      const audio = await readFile(output);
      if (format === "raw") assert.deepEqual(audio, await readFile(originals.get(index + 1)!));
      else await checkAudio(audio, format);
    }
  });
  if (format === "raw") continue;
  test(`${format} requests convert once and pass matching files through`, async () => {
    const audio = await bytes(await get(`/track/1/1?format=${format}`));
    await checkAudio(audio, format);
    const file = join(state.baseDir, `converted.${format}`);
    await writeFile(file, audio);
    const id = format === "mp3" ? 7 : 8;
    addFile(id, 3, 1, file);
    const path = `/track/3/${id}?format=${format}`;
    assert.deepEqual(await bytes(await get(path)), audio);
    assert.notDeepEqual(await bytes(await get(`${path}&maxBitRate=32`)), audio);
  });
}

test("overflow waits for a conversion slot and cancelled waiters leave the queue", async () => {
  assert.equal(MAX_CONCURRENT_DOWNLOAD_TRANSCODES, 2);
  const started: number[] = [];
  const run = (id: number, signal = new AbortController().signal) =>
    withDownloadSlot(signal, async function* () {
      started.push(id);
      yield Buffer.from([id]);
    });
  const first = run(1);
  const second = run(2);
  const last = run(4);
  try {
    await Promise.all([first.next(), second.next()]);
    const cancelled = new AbortController();
    const pending = run(3, cancelled.signal).next();
    const queued = last.next();
    cancelled.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.deepEqual(started, [1, 2]);
    await first.return(undefined);
    assert.equal((await queued).done, false);
    assert.deepEqual(started, [1, 2, 4]);
  } finally {
    await Promise.all([first.return(undefined), second.return(undefined), last.return(undefined)]);
  }
});

test("stream tokens authorize downloads and the grant applies across all endpoints", async () => {
  assert.equal((await fetch(`${root}/album/1`)).status, 401);
  const response = await fetch(`${root}/token`, { method: "POST", headers });
  const { token } = v.parse(v.object({ token: v.string() }), await response.json());
  assert.notEqual(token, session);
  assert.deepEqual(
    await bytes(await fetch(`${root}/track/1/1?st=${token}`)),
    await readFile(originals.get(1)!),
  );
  const album = await fetch(`${root}/album/1?token=${session}`, { method: "HEAD" });
  assert.equal(album.status, 200);
  assert.ok(Number(album.headers.get("content-length")) > 0);
  for (const path of ["/token", "/track/1/1", "/album/1"]) {
    const method = path === "/token" ? "POST" : "GET";
    assert.equal((await fetch(root + path, { method, headers: denied })).status, 403);
  }
  const rest = async (method: string) => {
    const query = "u=restricted&p=password123&c=test&v=1.16.1&f=json&id=song:1";
    const result = await fetch(`${server.url}/rest/${method}.view?${query}`);
    return subsonicPayload(await result.text());
  };
  const user = (await rest("getUser")).user;
  assert.ok("downloadRole" in user && user.downloadRole === false);
  assert.equal((await rest("download")).error.code, 50);
});
