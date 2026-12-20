import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { afterAll, test } from "vite-plus/test";
import * as v from "valibot";
import { extractZipEntry, readZipEntries } from "../../backend/services/zip.ts";
import {
  cleanupIsolatedState,
  createMockHttpServer,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { writeFlacFixture } from "../helpers/flacFixture.ts";

const [state, { db }, { dbOps, userOps }, { hashPassword }, { createSession }, { app }] =
  await setupIsolatedBackend(
    "file-downloads",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/db/helpers/index.ts"),
    () => import("../../backend/services/passwordHash.ts"),
    () => import("../../backend/config/session-helpers.ts"),
    () => import("../../backend/app.ts"),
  );

dbOps.updateSettings({
  onboardingComplete: true,
  security: { localNetworkBypass: { enabled: false } },
});
const hash = hashPassword("password123");
const listener = userOps.createUser("listener", hash);
assert.ok(listener);
const session = createSession(listener.id).token;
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
    VALUES (1, 'album', 1, 'Album', 1, 1), (2, 'single', 1, 'Single', 1, 1);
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
  assert.deepEqual(await bytes(await get("/album/2")), await readFile(originals.get(4)!));
});

test("albums download as ordered, unique, extractable zips of original files", async () => {
  const response = await get("/album/1");
  assert.equal(response.headers.get("content-type"), "application/zip");
  assert.match(response.headers.get("content-disposition") || "", /Artist - Album.zip/);
  const data = await bytes(response);
  assert.equal(Number(response.headers.get("content-length")), data.length);
  const zip = join(state.baseDir, "album.zip");
  await writeFile(zip, data);
  const entries = await readZipEntries(zip);
  assert.deepEqual(
    entries.map((entry) => entry.name),
    ["Disc 1/Song", "Disc 1/Song (2)", "Disc 2/Song"].map((name) => `Artist - Album/${name}.flac`),
  );
  for (const [index, entry] of entries.entries()) {
    const output = join(state.baseDir, `${index}.flac`);
    await extractZipEntry(zip, entry, output);
    assert.deepEqual(await readFile(output), await readFile(originals.get(index + 1)!));
  }
});

test("stream tokens and bearer auth authorize downloads", async () => {
  assert.equal((await fetch(`${root}/album/1`)).status, 401);
  assert.equal((await fetch(`${root}/track/1/1`)).status, 401);
  assert.equal((await fetch(`${root}/token`, { method: "POST" })).status, 401);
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
});
