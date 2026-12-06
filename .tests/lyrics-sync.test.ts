import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { afterAll, beforeEach, test } from "vite-plus/test";

import type { AppEnv, RequestUser } from "../backend/middleware/requestUser.ts";
import lyricsRoute from "../backend/routes/lyrics.ts";
import { findTrackLyrics, saveSyncedSidecar } from "../backend/services/lyricsService.ts";
import { testUser } from "./helpers/userFixtures.ts";

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-lyrics-sync-"));
process.env.DOWNLOAD_FOLDER = dir;
const filePath = path.join(dir, "02 Tide Line.flac");
const sidecar = path.join(dir, "02 Tide Line.lrc");
const track = { artist: "Harbor Lights", title: "Tide Line", album: "Small Hours" };

const read = (file: string) => fs.readFile(file, "utf8").catch(() => null);

beforeEach(async () => {
  await fs.rm(sidecar, { force: true });
  await fs.rm(`${sidecar}.bak`, { force: true });
});

afterAll(() => fs.rm(dir, { recursive: true, force: true }));

test("a saved sync is written as the sidecar, tagged by the editor, and read back with word timings", async () => {
  const lrc = "[00:01.00]<00:01.00>Salt <00:01.50>air<00:02.00>\n";
  assert.equal(await saveSyncedSidecar(filePath, lrc), true);
  assert.equal(await read(sidecar), `[re:aurral-sync-editor]\n${lrc}`);
  assert.equal(await read(`${sidecar}.bak`), null);
  assert.deepEqual(await findTrackLyrics({ ...track, filePath }), {
    synced: true,
    lines: [
      {
        start: 1000,
        value: "Salt air",
        words: [
          { start: 1000, end: 1500, value: "Salt " },
          { start: 1500, end: 2000, value: "air" },
        ],
      },
    ],
  });
});

test("header tags of the previous .lrc are carried over, offset is dropped, and the editor tag is added", async () => {
  await fs.writeFile(
    sidecar,
    [
      "\uFEFF[ar:Harbor Lights]",
      "[re:aurral-romaji]",
      "[offset:500]",
      "[00:02.00]<00:02.00>Old<00:03.00>",
      "[re:aurral-romaji]",
      "",
    ].join("\n"),
  );
  await saveSyncedSidecar(filePath, "[00:01.00]<00:01.00>Hi<00:02.00>\n[00:01.00]nagare\n");
  assert.equal(
    await read(sidecar),
    [
      "[ar:Harbor Lights]",
      "[re:aurral-romaji]",
      "[re:aurral-sync-editor]",
      "[00:01.00]<00:01.00>Hi<00:02.00>",
      "[00:01.00]nagare",
      "",
    ].join("\n"),
  );
  assert.deepEqual((await findTrackLyrics({ ...track, filePath }))?.lines, [
    { start: 1000, value: "Hi", words: [{ start: 1000, end: 2000, value: "Hi" }] },
    { start: 1000, value: "nagare" },
  ]);
});

test("the previous sidecar is kept as .lrc.bak and a second save replaces that backup", async () => {
  await fs.writeFile(sidecar, "[00:01.00]First version\n");
  await saveSyncedSidecar(filePath, "[00:01.00]<00:01.00>Second<00:02.00>\n");
  assert.equal(await read(`${sidecar}.bak`), "[00:01.00]First version\n");

  await saveSyncedSidecar(filePath, "[00:03.00]<00:03.00>Third<00:04.00>\n");
  assert.equal(
    await read(`${sidecar}.bak`),
    "[re:aurral-sync-editor]\n[00:01.00]<00:01.00>Second<00:02.00>\n",
  );
  assert.match((await read(sidecar)) ?? "", /Third/);
  const leftovers = (await fs.readdir(dir)).filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(leftovers, []);
});

test("nothing is written for a track outside the Library folder", async () => {
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-lyrics-sync-outside-"));
  try {
    const target = path.join(outside, "02 Tide Line.flac");
    assert.equal(await saveSyncedSidecar(target, "[00:01.00]<00:01.00>Hi<00:02.00>\n"), false);
    assert.deepEqual(await fs.readdir(outside), []);
  } finally {
    await fs.rm(outside, { recursive: true, force: true });
  }
});

const app = (user: RequestUser = testUser(7, { role: "admin" })) =>
  new Hono<AppEnv>()
    .use(
      createMiddleware<AppEnv>(async (c, next) => {
        c.set("user", user);
        await next();
      }),
    )
    .route("/", lyricsRoute);

const put = (body: unknown, user?: ReturnType<typeof testUser>) =>
  app(user).request("/lyrics/sidecar", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

test("only an admin can save a sync, and a non-admin is refused before anything else is checked", async () => {
  const response = await put(
    { libraryAlbumId: "1", libraryTrackId: "1", lrc: "[00:01.00]<00:01.00>Hi<00:02.00>" },
    testUser(8),
  );
  assert.equal(response.status, 403);
  assert.equal(await read(sidecar), null);
});

test("an unknown library track is a 404 and a body without a line timestamp or over 512 KB is a 400", async () => {
  const unknown = await put({
    libraryAlbumId: "999999",
    libraryTrackId: "999999",
    lrc: "[00:01.00]<00:01.00>Hi<00:02.00>",
  });
  assert.equal(unknown.status, 404);

  const untimed = await put({ libraryAlbumId: "1", libraryTrackId: "1", lrc: "just words" });
  assert.equal(untimed.status, 400);

  const huge = await put({
    libraryAlbumId: "1",
    libraryTrackId: "1",
    lrc: `[00:01.00]${"x".repeat(512 * 1024)}`,
  });
  assert.equal(huge.status, 400);
});
