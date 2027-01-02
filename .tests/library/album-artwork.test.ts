import { requireFixture } from "../playlists/fixtures.ts";
import { listeningAddress } from "../helpers/backendTestHarness.ts";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {
  describe,
  test,
  beforeAll,
  beforeEach,
  afterAll,
  vi,
  type TestContext,
} from "vite-plus/test";
import fs, { access, mkdir, symlink, writeFile, truncate } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { listen } from "../helpers/honoApp.ts";
import { http } from "../../lib/http.ts";

const [
  isolatedState,
  { db },
  { dbOps, userOps },
  { createSession },
  { app },
  { buildPublicLibrary },
  libraryStore,
  { scanMusicRoot },
  {
    clearLibraryArtwork,
    getLibraryArtwork,
    getLibraryArtworkVersions,
    LOCAL_ARTWORK_CONCURRENCY,
    pruneLibraryArtwork,
    resolveChangedAlbumCovers,
    syncAlbumFolderCovers,
  },
  { IMAGE_WORK_CONCURRENCY },
  { saveCustomArtworkUpload, removeCustomArtwork },
] = await setupIsolatedBackend(
  "album-artwork",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/config/session-helpers.ts"),
  () => import("../../backend/app.ts"),
  () => import("../../backend/services/publicLibrary.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/libraryFileScanner.ts"),
  () => import("../../backend/services/libraryArtwork.ts"),
  () => import("../../backend/services/imageProxyService.ts"),
  () => import("../../backend/services/customArtworkService.ts"),
);

const root = path.join(isolatedState.baseDir, "music");
await mkdir(root);
const solid = (background: "red" | "blue", size = 16) =>
  sharp({ create: { width: size, height: size, channels: 3, background } })
    .png()
    .toBuffer();
const image = await solid("red");
const blue = await solid("blue");
const largeRed = await solid("red", 512);
const largeBlue = await solid("blue", 512);
const artist = libraryStore.upsertLibraryArtist({
  identityKey: "artwork-artist",
  name: "Artwork Artist",
});
dbOps.updateSettings({ onboardingComplete: true });

const realFetch = globalThis.fetch;
const realGet = http.get.bind(http);
const server = await listen(app);
const baseUrl = `http://127.0.0.1:${listeningAddress(server).port}`;
let session: { token: string; expiresAt: number } | null = null;

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await cleanupIsolatedState(isolatedState);
});

function stubDeezer(
  albums: { title: string; artist: { name: string }; cover_xl: string | null }[] = [],
) {
  vi.spyOn(http, "get").mockImplementation(async (url, options) => {
    if (!url.startsWith("https://api.deezer.com/")) return realGet(url, options);
    const title =
      String(options?.query?.q)
        .match(/album:"([^"]*)"/)?.[1]
        ?.toLowerCase() ?? "";
    const data = albums
      .map((album, index) => ({ id: index + 1, ...album }))
      .filter((album) => album.title.toLowerCase().includes(title));
    return { status: 200, statusText: "", headers: {}, data: { data } };
  });
}
beforeEach(() => stubDeezer());

type PublicLibraryAlbum = Parameters<typeof buildPublicLibrary>[0]["albums"][number];

const libraryAlbum = (overrides: Partial<PublicLibraryAlbum> & { coverUrl?: string }) => ({
  identityKey: "",
  mbid: null,
  releaseGroupMbid: null,
  artistId: artist.id,
  title: "",
  albumArtist: null,
  releaseDate: null,
  createdAt: 0,
  metadata: null,
  trackIds: [],
  sources: [],
  available: true,
  id: 0,
  ...overrides,
});

function audioWithPicture(picture: Buffer | null) {
  const audio = Buffer.alloc(417 * 2);
  audio.set([0xff, 0xfb, 0x90, 0x64], 0);
  audio.set([0xff, 0xfb, 0x90, 0x64], 417);
  if (!picture) return audio;
  const payload = Buffer.concat([Buffer.from("\0image/png\0\x03\0", "binary"), picture]);
  const frame = Buffer.alloc(10);
  frame.write("APIC");
  frame.writeUInt32BE(payload.length, 4);
  const size = frame.length + payload.length;
  const header = Buffer.from([
    0x49,
    0x44,
    0x33,
    3,
    0,
    0,
    (size >>> 21) & 0x7f,
    (size >>> 14) & 0x7f,
    (size >>> 7) & 0x7f,
    size & 0x7f,
  ]);
  return Buffer.concat([header, frame, payload, audio]);
}

async function albumFixture(
  name: string,
  pictures: (Buffer | null)[],
  albumFields: Partial<Parameters<typeof libraryStore.upsertLibraryAlbum>[0]> = {},
) {
  const folder = path.join(root, name);
  await mkdir(folder);
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: name,
    artistId: artist.id,
    title: name,
    ...albumFields,
  });
  for (const [index, picture] of pictures.entries()) {
    const filePath = path.join(folder, `${String(index).padStart(3, "0")}.mp3`);
    await writeFile(filePath, audioWithPicture(picture));
    const track = libraryStore.upsertLibraryTrack({
      identityKey: `${name}:${index}`,
      title: `${index}`,
    });
    libraryStore.linkLibraryAlbumTrack({
      albumId: album.id,
      trackId: track.id,
      trackNumber: index + 1,
    });
    libraryStore.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path: filePath,
      available: true,
    });
  }
  return { ...album, folder };
}

async function addArtworkAndScan(filePath: string, contents = image) {
  await writeFile(filePath, contents);
  await scanMusicRoot({ rootPath: root, changedPaths: [filePath] });
}

async function requestCover(
  albumId: string | number,
  {
    token = session?.token,
    headers = {},
    kind = "albums",
    query: extraQuery = {},
  }: {
    token?: string | null;
    headers?: Record<string, string>;
    kind?: "albums" | "artists";
    query?: Record<string, string>;
  } = {},
) {
  const params = new URLSearchParams(extraQuery);
  if (token) params.set("token", token);
  const query = params.size ? `?${params}` : "";
  const response = await realFetch(`${baseUrl}/api/library/${kind}/${albumId}/cover${query}`, {
    headers,
  });
  return {
    status: response.status,
    contentType: response.headers.get("content-type"),
    cacheControl: response.headers.get("cache-control"),
    etag: response.headers.get("etag"),
    body: Buffer.from(await response.arrayBuffer()),
  };
}

const isBlue = async (body: Buffer) => {
  const { dominant } = await sharp(body).stats();
  return dominant.b > dominant.r;
};

function stubImageHost(t: TestContext, body: Buffer, missing: string[] = []) {
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    requests.push(url);
    if (missing.includes(url)) return new Response(null, { status: 404 });
    return new Response(new Uint8Array(body), { headers: { "content-type": "image/png" } });
  });
  t.onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  return requests;
}

async function replaceFirstFile(album: { folder: string }, picture: Buffer | null) {
  const filePath = path.join(album.folder, "000.mp3");
  await writeFile(filePath, audioWithPicture(picture));
  const stat = await fs.stat(filePath);
  const file = requireFixture(
    db
      .prepare<[string], { track_id: number; album_id: number }>(
        "SELECT track_id, album_id FROM library_media_files WHERE path = ?",
      )
      .get(filePath),
  );
  libraryStore.upsertLibraryMediaFile({
    trackId: file.track_id,
    albumId: file.album_id,
    source: "aurral",
    path: filePath,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  });
}

test("album cover URLs carry a version that changes when the album's files change or move", async () => {
  const album = await albumFixture("versioned", [image]);
  const version = getLibraryArtworkVersions("album", [album.id]).get(String(album.id));
  assert.match(requireFixture(version), /^[\da-f]{12}$/);

  const [publicAlbum] = buildPublicLibrary({
    artists: [],
    tracks: [],
    albums: [libraryAlbum({ id: album.id })],
  }).albums;
  assert.ok(publicAlbum);
  assert.equal(publicAlbum.coverUrl, `/api/library/albums/${album.id}/cover?v=${version}`);

  await replaceFirstFile(album, blue);
  assert.notEqual(getLibraryArtworkVersions("album", [album.id]).get(String(album.id)), version);

  const split = await albumFixture("split", [image, image]);
  const versions = [getLibraryArtworkVersions("album", [split.id]).get(String(split.id))];
  for (const file of ["000.mp3", "001.mp3"]) {
    db.prepare("UPDATE library_media_files SET path = ? WHERE path = ?").run(
      path.join(root, "split (2001)", file),
      path.join(split.folder, file),
    );
    versions.push(getLibraryArtworkVersions("album", [split.id]).get(String(split.id)));
  }
  assert.equal(new Set(versions).size, 3);
});

test("clearing artwork gives covers new URLs so browsers fetch them again", async () => {
  const album = await albumFixture("cleared", [image]);
  const before = getLibraryArtworkVersions("album", [album.id]).get(String(album.id));
  await clearLibraryArtwork();
  assert.notEqual(getLibraryArtworkVersions("album", [album.id]).get(String(album.id)), before);
});

test("custom album artwork keeps the underlying embedded cover available as a fallback", () => {
  const albumId = 987654;
  db.prepare(`
    INSERT INTO custom_artwork (entity_kind, entity_id, content_type, source_url, updated_at)
    VALUES ('album', ?, 'image/webp', NULL, 1234)
  `).run(String(albumId));

  try {
    const [album] = buildPublicLibrary({
      artists: [],
      albums: [libraryAlbum({ id: albumId })],
      tracks: [],
    }).albums;
    assert.ok(album);

    assert.equal(album.coverUrl, `/api/library/artwork/album/${albumId}?v=1234`);
    assert.equal(album.customArtworkUrl, album.coverUrl);
    assert.equal(album.defaultCoverUrl, `/api/library/albums/${albumId}/cover`);
  } finally {
    db.prepare("DELETE FROM custom_artwork WHERE entity_kind = 'album' AND entity_id = ?").run(
      String(albumId),
    );
  }
});

test("installs without sign-in serve covers to requests without a token", async () => {
  const album = await albumFixture("no-sign-in", [image]);
  const result = await requestCover(album.id, { token: null });
  assert.equal(result.status, 200);
  assert.equal(result.contentType, "image/webp");
});

test("a changed album with only provider art gets a cover.jpg in its folder", async (t) => {
  stubImageHost(t, blue);
  const album = await albumFixture("folder-cover", [null, null], {
    metadata: { images: [{ remoteUrl: "https://images.example/folder-cover.png" }] },
  });
  await resolveChangedAlbumCovers([path.join(album.folder, "001.mp3")]);
  const cover = await fs.readFile(path.join(album.folder, "cover.jpg"));
  assert.equal((await sharp(cover).metadata()).format, "jpeg");
  assert.equal(await isBlue(cover), true);
});

test("imported collaborations get artwork when Deezer lists only the lead artist", async (t) => {
  const requests = stubImageHost(t, blue);
  const cover = (name: string) => `https://deezer.example/${name}.png`;
  stubDeezer([
    { title: "First Album", artist: { name: "First Artist" }, cover_xl: cover("first") },
    { title: "Second Album", artist: { name: "Earth, Wind & Fire" }, cover_xl: cover("second") },
    { title: "Second Album", artist: { name: "Second Artist" }, cover_xl: cover("guest") },
    { title: "Wrong Artist", artist: { name: "First" }, cover_xl: cover("prefix") },
    { title: "Ambiguous", artist: { name: "First Artist" }, cover_xl: cover("version-one") },
    { title: "Ambiguous", artist: { name: "First Artist" }, cover_xl: cover("version-two") },
    {
      title: "Group Ambiguous",
      artist: { name: "Earth, Wind & Fire" },
      cover_xl: cover("group-lead"),
    },
    { title: "Group Ambiguous", artist: { name: "Earth, Wind" }, cover_xl: cover("group-wind") },
    { title: "Group Ambiguous", artist: { name: "Earth" }, cover_xl: cover("group-earth") },
    { title: "Exact", artist: { name: "First Artist" }, cover_xl: cover("primary") },
    { title: "Exact", artist: { name: "First Artist & Guest" }, cover_xl: cover("full-credit") },
  ]);
  const duo = libraryStore.upsertLibraryArtist({
    identityKey: "duo-artwork",
    name: "First Artist & Guest",
  });
  const group = libraryStore.upsertLibraryArtist({
    identityKey: "group-artwork",
    name: "Earth, Wind & Fire, Second Artist & Guest",
  });
  const cases = [
    { title: "First Album", artistId: duo.id, expected: true },
    { title: "Second Album", artistId: group.id, expected: true },
    { title: "Wrong Artist", artistId: duo.id, expected: false },
    { title: "Ambiguous", artistId: duo.id, expected: false },
    { title: "Group Ambiguous", artistId: group.id, expected: false },
    { title: "Exact", artistId: duo.id, expected: true },
  ];

  for (const { title, artistId, expected } of cases) {
    const album = await albumFixture(title, [null], { artistId });
    await resolveChangedAlbumCovers([path.join(album.folder, "000.mp3")]);
    const saved = await fs.readFile(path.join(album.folder, "cover.jpg")).catch(() => null);
    if (expected) assert.ok(saved && (await isBlue(saved)), title);
    else assert.equal(saved, null, title);
  }
  assert.deepEqual(requests, [cover("first"), cover("second"), cover("full-credit")]);
});

test("album folders with art or outside Aurral's folder get no cover.jpg", async (t) => {
  stubImageHost(t, blue);
  const metadata = (name: string) => ({
    metadata: { images: [{ remoteUrl: `https://images.example/${name}.png` }] },
  });
  const embedded = await albumFixture("keeps-embedded", [image], metadata("keeps-embedded"));
  const broken = await albumFixture("keeps-broken-art", [null], metadata("keeps-broken-art"));
  await writeFile(path.join(broken.folder, "folder.jpg"), "not an image");
  const readOnly = await albumFixture("keeps-read-only", [null], metadata("keeps-read-only"));
  db.prepare("UPDATE library_media_files SET source = 'readonly' WHERE album_id = ?").run(
    readOnly.id,
  );

  const albums = [embedded, broken, readOnly];
  await resolveChangedAlbumCovers(albums.map((album) => path.join(album.folder, "000.mp3")));
  for (const album of albums) {
    await assert.rejects(access(path.join(album.folder, "cover.jpg")), album.title);
  }
});

test("custom album art becomes the folder cover and removing it brings back the user's cover", async () => {
  const album = await albumFixture("custom-folder-cover", [null]);
  const own = path.join(album.folder, "cover.jpg");
  await sharp(image).jpeg().toFile(own);

  await saveCustomArtworkUpload("album", album.id, blue, "image/png");
  await syncAlbumFolderCovers(album.id);
  assert.equal(await isBlue(await fs.readFile(own)), true);
  assert.equal(
    await isBlue(await fs.readFile(path.join(album.folder, "cover-original.jpg"))),
    false,
  );

  await removeCustomArtwork("album", album.id);
  await syncAlbumFolderCovers(album.id);
  assert.equal(await isBlue(await fs.readFile(own)), false);
  await assert.rejects(access(path.join(album.folder, "cover-original.jpg")));
});

test("custom album art replaces a cover link and removing it brings the link back", async () => {
  for (const [name, target] of [
    ["broken", "missing.jpg"],
    ["working", "scan.jpg"],
  ] as const) {
    const album = await albumFixture(`custom-${name}-link`, [null]);
    const own = path.join(album.folder, "cover.jpg");
    if (name === "working") await sharp(image).jpeg().toFile(path.join(album.folder, target));
    await symlink(target, own);

    await saveCustomArtworkUpload("album", album.id, blue, "image/png");
    await syncAlbumFolderCovers(album.id);
    assert.equal(await isBlue(await fs.readFile(own)), true, name);

    await removeCustomArtwork("album", album.id);
    await syncAlbumFolderCovers(album.id);
    assert.equal(await fs.readlink(own), target);
    await assert.rejects(fs.lstat(path.join(album.folder, "cover-original.jpg")));
  }
});

test("removing custom art from an album without its own cover brings back the found cover", async (t) => {
  stubImageHost(t, blue);
  const album = await albumFixture("custom-provider-cover", [null], {
    metadata: { images: [{ remoteUrl: "https://images.example/custom-provider-cover.png" }] },
  });
  const cover = path.join(album.folder, "cover.jpg");
  await resolveChangedAlbumCovers([path.join(album.folder, "000.mp3")]);
  assert.equal(await isBlue(await fs.readFile(cover)), true);

  await saveCustomArtworkUpload("album", album.id, image, "image/png");
  await syncAlbumFolderCovers(album.id);
  assert.equal(await isBlue(await fs.readFile(cover)), false);
  await assert.rejects(access(path.join(album.folder, "cover-original.jpg")));

  await removeCustomArtwork("album", album.id);
  await syncAlbumFolderCovers(album.id);
  assert.equal(await isBlue(await fs.readFile(cover)), true);
});

describe("with sign-in required", () => {
  let user: NonNullable<ReturnType<typeof userOps.createUser>>;
  beforeAll(() => {
    user = requireFixture(userOps.createUser("artwork-test-user", "unused-hash", "user"));
    session = createSession(user.id);
  });

  test("cover endpoint finds embedded artwork on a later indexed track and returns private WebP", async () => {
    const album = await albumFixture("embedded", [null, image]);
    const result = await requestCover(album.id);
    assert.equal(result.status, 200);
    assert.equal(result.contentType, "image/webp");
    const metadata = await sharp(result.body).metadata();
    assert.equal(metadata.format, "webp");
    assert.equal(metadata.width, 16);
    assert.match(requireFixture(result.cacheControl), /private/);
  });

  test("cover endpoint reads a differently cased sidecar and resizes it to fit 1000 pixels", async () => {
    const album = await albumFixture("sidecar", [null]);
    await sharp({ create: { width: 2000, height: 1500, channels: 3, background: "blue" } })
      .jpeg()
      .toFile(path.join(album.folder, "Cover.JPEG"));
    const result = await requestCover(album.id);
    assert.equal(result.status, 200);
    const metadata = await sharp(result.body).metadata();
    assert.equal(metadata.format, "webp");
    assert.equal(metadata.width, 1000);
    assert.equal(metadata.height, 750);
  });

  test("cover endpoint accepts folder, front and album sidecars in any letter case", async () => {
    const sidecars = [
      ["Folder.jpg", "jpeg"],
      ["FRONT.webp", "webp"],
      ["album.png", "png"],
    ] as const;
    for (const [name, format] of sidecars) {
      const album = await albumFixture(`sidecar-${name}`, [null]);
      await sharp(image).toFormat(format).toFile(path.join(album.folder, name));
      assert.equal((await requestCover(album.id)).status, 200, name);
    }
  });

  test("cover endpoint refuses unknown albums, external sidecars and anonymous or invalid tokens", async () => {
    const bearer = { authorization: `Bearer ${requireFixture(session).token}` };
    assert.equal(
      (await requestCover("../etc/passwd", { token: null, headers: bearer })).status,
      404,
    );
    assert.equal((await requestCover(999999)).status, 404);
    const album = await albumFixture("symlink", [null]);
    const outside = path.join(root, "private.png");
    await writeFile(outside, image);
    await symlink(outside, path.join(album.folder, "cover.png"));
    assert.equal((await requestCover(album.id)).status, 404);
    assert.equal((await requestCover(album.id, { token: null })).status, 401);
    assert.equal((await requestCover(album.id, { token: "invalid-token" })).status, 401);
    await addArtworkAndScan(path.join(album.folder, "folder.png"));
    assert.equal((await requestCover(album.id, { token: null, headers: bearer })).status, 200);
  });

  test("sidecars that are invalid, outside the image allowlist or over byte or pixel limits are skipped", async () => {
    const invalid = await albumFixture("invalid", [null]);
    await sharp(image).tiff().toFile(path.join(invalid.folder, "cover.jpg"));
    await writeFile(path.join(invalid.folder, "cover.jpeg"), "invalid image");
    const oversized = path.join(invalid.folder, "cover.png");
    await writeFile(oversized, image);
    await truncate(oversized, 25 * 1024 * 1024 + 1);
    await sharp({ create: { width: 8001, height: 5000, channels: 3, background: "red" } })
      .png()
      .toFile(path.join(invalid.folder, "folder.png"));
    assert.equal((await requestCover(invalid.id)).status, 404);

    const limit = await albumFixture("byte-limit", [null]);
    const atLimit = path.join(limit.folder, "cover.png");
    await writeFile(atLimit, image);
    await truncate(atLimit, 25 * 1024 * 1024);
    assert.equal((await requestCover(limit.id)).status, 200);
  });

  test("cover endpoint rejects expired sessions and disabled user accounts", async () => {
    const album = await albumFixture("session", [image]);
    const expired = createSession(user.id);
    db.prepare("UPDATE sessions SET expires_at = ? WHERE token = ?").run(
      Date.now() - 1,
      expired.token,
    );
    assert.equal((await requestCover(album.id, { token: expired.token })).status, 401);
    const disabled = userOps.createUser("disabled-artwork-user", "unused-hash", "user");
    assert.ok(disabled != null);
    const disabledSession = createSession(disabled.id);
    userOps.updateUser(disabled.id, { status: "disabled" });
    assert.equal((await requestCover(album.id, { token: disabledSession.token })).status, 401);
  });

  test("cover scan ignores unavailable files and inspects at most 100 indexed files", async () => {
    const unavailable = await albumFixture("unavailable", [image]);
    db.prepare("UPDATE library_media_files SET available = 0 WHERE album_id = ?").run(
      unavailable.id,
    );
    assert.equal((await requestCover(unavailable.id)).status, 404);
    const hundredth = await albumFixture("hundredth", [...Array(99).fill(null), image]);
    assert.equal((await requestCover(hundredth.id)).status, 200);
    const beyond = await albumFixture("beyond-limit", [...Array(100).fill(null), image]);
    assert.equal((await requestCover(beyond.id)).status, 404);
  });

  test("concurrent requests share one album lookup and missing artwork stays cached until a Library scan", async () => {
    const album = await albumFixture("missing-artwork-cache", [null, null]);
    const readdir = vi.spyOn(fs, "readdir");
    const albumReads = () => readdir.mock.calls.filter((call) => call[0] === album.folder).length;

    const results = await Promise.all(Array.from({ length: 5 }, () => requestCover(album.id)));
    assert.deepEqual(
      results.map((result) => result.status),
      [404, 404, 404, 404, 404],
    );
    assert.equal(albumReads(), 1);

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    vi.advanceTimersByTime(60 * 60 * 1000);
    assert.equal((await requestCover(album.id)).status, 404);
    assert.equal(albumReads(), 1);

    await addArtworkAndScan(path.join(album.folder, "cover.png"));
    assert.equal((await requestCover(album.id)).status, 200);
    assert.equal(albumReads(), 2);
  });
  test("an album's own file art wins over provider art", async (t) => {
    const requests = stubImageHost(t, blue);
    const album = await albumFixture("file-art-wins", [image], {
      metadata: { images: [{ remoteUrl: "https://images.example/file-art-wins.png" }] },
    });
    const result = await requestCover(album.id);
    assert.equal(result.status, 200);
    assert.equal(await isBlue(result.body), false);
    assert.deepEqual(requests, []);
  });

  test("provider art is downloaded once and then served from disk", async (t) => {
    const requests = stubImageHost(t, blue);
    const album = await albumFixture("provider-art", [null], {
      metadata: { images: [{ remoteUrl: "https://images.example/provider-art.png" }] },
    });
    const first = await requestCover(album.id);
    assert.equal(first.status, 200);
    assert.equal(await isBlue(first.body), true);
    assert.equal((await requestCover(album.id)).status, 200);
    assert.deepEqual(requests, ["https://images.example/provider-art.png"]);
  });

  test("an album MusicBrainz has no cover for, or whose cover link is gone, gets Deezer's", async (t) => {
    const gone = "https://images.example/gone.png";
    const cover = (name: string) => `https://deezer.example/${name}.png`;
    const requests = stubImageHost(t, blue, [gone]);
    const deezerArtist = { name: "DEEZER ARTIST!" };
    stubDeezer([
      { title: "New Single", artist: { name: "Other Artist" }, cover_xl: cover("other") },
      { title: "New Single", artist: deezerArtist, cover_xl: cover("new-single") },
      { title: "Dead Link", artist: deezerArtist, cover_xl: cover("dead-link") },
      { title: "Encore (Extended Version)", artist: deezerArtist, cover_xl: null },
      { title: "Encore", artist: deezerArtist, cover_xl: cover("encore") },
    ]);
    const libraryArtist = libraryStore.upsertLibraryArtist({
      identityKey: "deezer-artist",
      name: "Deezer Artist",
    });
    const releaseGroupMbid = "7d3e2f1a-5b4c-4d6e-8f9a-0b1c2d3e4f5a";
    dbOps.setImage(`rg:${releaseGroupMbid}`, gone);
    const albums = [
      await albumFixture("New Single", [null], { artistId: libraryArtist.id }),
      await albumFixture("Dead Link", [null], { artistId: libraryArtist.id, releaseGroupMbid }),
      await albumFixture("Encore (Extended Version)", [null], { artistId: libraryArtist.id }),
    ];

    for (const album of albums) {
      const result = await requestCover(album.id);
      assert.equal(result.status, 200, album.title);
      assert.equal(await isBlue(result.body), true, album.title);
    }
    assert.deepEqual(requests, [cover("new-single"), gone, cover("dead-link"), cover("encore")]);
  });

  test("a changed album file replaces the cached art", async () => {
    const album = await albumFixture("changed-file", [image]);
    assert.equal(await isBlue((await requestCover(album.id)).body), false);
    await replaceFirstFile(album, blue);
    assert.equal(await isBlue((await requestCover(album.id)).body), true);
  });

  test("a cover that vanishes before it is sent is not cached as missing for a year", async () => {
    const album = await albumFixture("vanishing", [image]);
    assert.equal((await requestCover(album.id)).status, 200);
    const version = requireFixture(
      getLibraryArtworkVersions("album", [album.id]).get(String(album.id)),
    );
    const stored = path.join(
      isolatedState.dataDir,
      "library-artwork",
      `album-${album.id}`,
      `${version}.webp`,
    );
    await fs.rm(stored);
    await mkdir(stored);
    const response = await realFetch(
      `${baseUrl}/api/library/albums/${album.id}/cover?v=${version}&token=${requireFixture(session).token}`,
    );
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("cache-control"), "private, max-age=300");
  });

  test("a slow lookup that finishes after a newer version keeps the newer art", async (t) => {
    const replies: ((response: Response) => void)[] = [];
    const waiters: (() => void)[] = [];
    const fetched = (count: number) =>
      replies.length >= count
        ? Promise.resolve()
        : new Promise<void>((resolve) => waiters.push(resolve));
    vi.stubGlobal(
      "fetch",
      () =>
        new Promise<Response>((resolve) => {
          replies.push(resolve);
          waiters.splice(0).forEach((wake) => wake());
        }),
    );
    t.onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const reply = (index: number, body: Buffer) =>
      requireFixture(replies[index])(
        new Response(new Uint8Array(body), { headers: { "content-type": "image/png" } }),
      );
    const album = await albumFixture("overlapping", [null], {
      metadata: { images: [{ remoteUrl: "https://images.example/overlapping.png" }] },
    });
    const stale = requestCover(album.id);
    await fetched(1);
    await replaceFirstFile(album, null);
    const current = requestCover(album.id);
    await fetched(2);
    reply(1, blue);
    assert.equal((await current).status, 200);
    reply(0, image);
    assert.equal((await stale).status, 200);

    const version = getLibraryArtworkVersions("album", [album.id]).get(String(album.id));
    const stored = await fs.readdir(
      path.join(isolatedState.dataDir, "library-artwork", `album-${album.id}`),
    );
    assert.ok(stored.some((name) => name.startsWith(`${version}.`)));
  });

  test("an artist without a provider photo shows its album's art", async () => {
    const photoless = libraryStore.upsertLibraryArtist({
      identityKey: "photoless-artist",
      name: "Photoless Artist",
    });
    const album = await albumFixture("photoless-album", [blue], { artistId: photoless.id });
    const result = await requestCover(photoless.id, { kind: "artists" });
    assert.equal(result.status, 200);
    assert.equal(await isBlue(result.body), true);

    await replaceFirstFile(album, image);
    assert.equal(await isBlue((await requestCover(photoless.id, { kind: "artists" })).body), false);
  });

  test("a failed artist photo lookup is retried instead of storing album art", async (t) => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("offline");
    });
    t.onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const outage = libraryStore.upsertLibraryArtist({
      identityKey: "outage-artist",
      name: "Outage Artist",
      mbid: "1c5efd8c-8d4c-4d6c-9a43-1d9d0f2f1c11",
    });
    await albumFixture("outage-album", [blue], { artistId: outage.id });
    const result = await requestCover(outage.id, { kind: "artists" });
    assert.equal(result.status, 404);
    assert.equal(result.cacheControl, "private, max-age=300");
    await assert.rejects(
      access(path.join(isolatedState.dataDir, "library-artwork", `artist-${outage.id}`)),
    );
  });

  test("an album with no files and no cover shows its artist's photo", async (t) => {
    const requests = stubImageHost(t, blue);
    const mbid = "5b0e5a7c-6f3d-4a52-9e1c-2f7a1d3c8b40";
    const upcoming = libraryStore.upsertLibraryArtist({
      identityKey: "upcoming-artist",
      name: "Upcoming Artist",
      mbid,
    });
    dbOps.setImage(mbid, "https://images.example/upcoming-artist.png");
    const waiting = await albumFixture("upcoming-album", [], { artistId: upcoming.id });
    const owned = await albumFixture("upcoming-owned", [null], { artistId: upcoming.id });

    const result = await requestCover(waiting.id);
    assert.equal(result.status, 200);
    assert.equal(await isBlue(result.body), true);
    assert.equal((await requestCover(owned.id)).status, 404);
    assert.deepEqual(requests, ["https://images.example/upcoming-artist.png"]);
  });

  test("a Library artist's image link serves its Library art instead of the provider's", async (t) => {
    stubImageHost(t, blue);
    const mbid = "6c1f2e3d-4b5a-4c6d-8e7f-9a0b1c2d3e4f";
    libraryStore.upsertLibraryArtist({ identityKey: "linked-artist", name: "Linked Artist", mbid });
    dbOps.setImage(mbid, "https://images.example/linked-artist.png");

    const response = await realFetch(
      `${baseUrl}/api/artists/${mbid}/image?token=${encodeURIComponent(requireFixture(session).token)}`,
      { redirect: "manual" },
    );
    assert.equal(response.status, 200);
    assert.equal(await isBlue(Buffer.from(await response.arrayBuffer())), true);
  });

  test("art for albums that leave the Library is pruned", async () => {
    const album = await albumFixture("pruned", [image]);
    assert.equal((await requestCover(album.id)).status, 200);
    const folder = path.join(isolatedState.dataDir, "library-artwork", `album-${album.id}`);
    await access(folder);
    db.prepare("DELETE FROM library_albums WHERE id = ?").run(album.id);
    await pruneLibraryArtwork();
    await assert.rejects(access(folder));
  });

  test("Library album, artist, and custom covers serve cached thumbnails at the requested width and clean them up when art changes", async () => {
    const thumbArtist = libraryStore.upsertLibraryArtist({
      identityKey: "thumb-artist",
      name: "Thumb Artist",
    });
    const album = await albumFixture("thumb-album", [largeRed], { artistId: thumbArtist.id });
    const version = requireFixture(
      getLibraryArtworkVersions("album", [album.id]).get(String(album.id)),
    );

    const small = await requestCover(album.id, { query: { v: version, w: "128" } });
    assert.equal(small.status, 200);
    assert.equal(small.contentType, "image/webp");
    assert.equal(small.cacheControl, "private, max-age=31536000, immutable");
    assert.equal((await sharp(small.body).metadata()).width, 128);

    const folder = path.join(isolatedState.dataDir, "library-artwork", `album-${album.id}`);
    const thumbFile = path.join(folder, `${version}-w128.webp`);
    await access(thumbFile);

    const revalidated = await requestCover(album.id, {
      query: { v: version, w: "128" },
      headers: { "if-none-match": requireFixture(small.etag), "cache-control": "max-age=0" },
    });
    assert.equal(revalidated.status, 304);

    const medium = await requestCover(album.id, { query: { v: version, w: "200" } });
    assert.equal(medium.status, 200);
    assert.equal((await sharp(medium.body).metadata()).width, 256);

    const full = await requestCover(album.id, { query: { v: version } });
    assert.equal(full.status, 200);
    assert.equal((await sharp(full.body).metadata()).width, 512);

    const artistThumb = await requestCover(thumbArtist.id, {
      kind: "artists",
      query: { w: "128" },
    });
    assert.equal(artistThumb.status, 200);
    assert.equal((await sharp(artistThumb.body).metadata()).width, 128);

    await replaceFirstFile(album, largeBlue);
    const nextVersion = requireFixture(
      getLibraryArtworkVersions("album", [album.id]).get(String(album.id)),
    );
    assert.notEqual(nextVersion, version);
    const updated = await requestCover(album.id, { query: { v: nextVersion, w: "128" } });
    assert.equal(updated.status, 200);
    assert.equal((await sharp(updated.body).metadata()).width, 128);
    assert.equal(await isBlue(updated.body), true);
    const files = await fs.readdir(folder);
    assert.equal(
      files.some((name) => name.startsWith(`${version}`)),
      false,
    );

    const tiny = await albumFixture("tiny-album", [image], { artistId: thumbArtist.id });
    const tinyThumb = await requestCover(tiny.id, { query: { w: "128" } });
    assert.equal(tinyThumb.status, 200);
    assert.equal((await sharp(tinyThumb.body).metadata()).width, 16);
    const tinyFiles = await fs.readdir(
      path.join(isolatedState.dataDir, "library-artwork", `album-${tiny.id}`),
    );
    assert.equal(
      tinyFiles.some((name) => name.includes("-w128")),
      false,
    );

    const custom = await saveCustomArtworkUpload("album", album.id, largeRed, "image/png");
    const customThumb = await realFetch(
      `${baseUrl}/api/library/artwork/album/${album.id}?v=${custom.updatedAt}&w=128&token=${encodeURIComponent(requireFixture(session).token)}`,
    );
    assert.equal(customThumb.status, 200);
    assert.equal(customThumb.headers.get("content-type"), "image/webp");
    assert.equal((await sharp(Buffer.from(await customThumb.arrayBuffer())).metadata()).width, 128);
    await removeCustomArtwork("album", album.id);
  });

  test("concurrent cold album cover loads are bounded instead of running all at once", async (t) => {
    const albums = await Promise.all(
      Array.from({ length: LOCAL_ARTWORK_CONCURRENCY + 2 }, (_, index) => index + 1).map(
        async (index) => {
          const album = await albumFixture(`queued-${index}`, [null]);
          await writeFile(path.join(album.folder, "cover.png"), image);
          return album;
        },
      ),
    );

    let active = 0;
    let started = 0;
    let maxActive = 0;
    const releases: (() => void)[] = [];
    const waiters: (() => void)[] = [];
    const waitForStarts = async (count: number) => {
      while (started < count) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
    };
    const realReadFile = fs.readFile.bind(fs);
    vi.spyOn(fs, "readFile").mockImplementation((...args: Parameters<typeof fs.readFile>) => {
      if (!String(args[0]).endsWith("cover.png")) return realReadFile(...args);
      active += 1;
      started += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise<void>((resolve) => {
        releases.push(resolve);
        waiters.splice(0).forEach((wake) => wake());
      }).then(() => {
        active -= 1;
        return realReadFile(...args);
      });
    });
    t.onTestFinished(() => {
      vi.restoreAllMocks();
    });

    const requests = albums.map((album) => getLibraryArtwork("album", String(album.id)));
    await waitForStarts(LOCAL_ARTWORK_CONCURRENCY);
    for (const album of albums) {
      await fs.realpath(album.folder);
      await fs.readdir(album.folder);
      await fs.stat(path.join(album.folder, "cover.png"));
    }
    assert.equal(active, LOCAL_ARTWORK_CONCURRENCY);
    assert.equal(maxActive, LOCAL_ARTWORK_CONCURRENCY);
    for (let next = LOCAL_ARTWORK_CONCURRENCY + 1; next <= albums.length; next += 1) {
      requireFixture(releases.shift())();
      await waitForStarts(next);
    }
    while (releases.length > 0) requireFixture(releases.shift())();
    for (const artwork of await Promise.all(requests)) {
      assert.ok(artwork);
    }
    assert.equal(maxActive, LOCAL_ARTWORK_CONCURRENCY);

    const pendingRemote: (() => void)[] = [];
    const remoteWaiters: (() => void)[] = [];
    vi.stubGlobal(
      "fetch",
      () =>
        new Promise<Response>((resolve) => {
          pendingRemote.push(() =>
            resolve(
              new Response(new Uint8Array(blue), { headers: { "content-type": "image/png" } }),
            ),
          );
          remoteWaiters.splice(0).forEach((wake) => wake());
        }),
    );
    t.onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const remoteAlbums = await Promise.all(
      Array.from({ length: IMAGE_WORK_CONCURRENCY }, (_, index) => index + 1).map((index) =>
        albumFixture(`remote-slow-${index}`, [null], {
          metadata: { images: [{ remoteUrl: `https://images.example/slow-${index}.png` }] },
        }),
      ),
    );
    const localAlbum = await albumFixture("local-fast", [image]);
    const remoteRequests = remoteAlbums.map((album) =>
      getLibraryArtwork("album", String(album.id)),
    );
    while (pendingRemote.length < IMAGE_WORK_CONCURRENCY) {
      await new Promise<void>((resolve) => remoteWaiters.push(resolve));
    }
    assert.ok(await getLibraryArtwork("album", String(localAlbum.id)));
    for (const finish of pendingRemote) finish();
    for (const artwork of await Promise.all(remoteRequests)) {
      assert.ok(artwork);
    }
  });

  test("an in-flight thumbnail resize does not overwrite a reset album cover with stale art", async (t) => {
    const album = await albumFixture("reset-thumb", [null]);
    const folderCover = path.join(album.folder, "cover.png");
    await writeFile(folderCover, largeRed);
    assert.equal((await requestCover(album.id)).status, 200);
    const version = requireFixture(
      getLibraryArtworkVersions("album", [album.id]).get(String(album.id)),
    );

    const realWriteFile = fs.writeFile.bind(fs);
    const releaseThumbWrite: (() => void)[] = [];
    let paused = false;
    let thumbWriteStarted: (() => void) | null = null;
    const thumbWriteReady = new Promise<void>((resolve) => {
      thumbWriteStarted = resolve;
    });
    vi.spyOn(fs, "writeFile").mockImplementation(((...args: Parameters<typeof fs.writeFile>) => {
      if (paused || !String(args[0]).includes(`${version}-w128.webp.`))
        return realWriteFile(...args);
      paused = true;
      thumbWriteStarted?.();
      return new Promise<void>((resolve) => {
        releaseThumbWrite.push(resolve);
      }).then(() => realWriteFile(...args));
    }) as typeof fs.writeFile);
    t.onTestFinished(() => {
      vi.restoreAllMocks();
    });

    const staleThumb = requestCover(album.id, { query: { w: "128" } });
    await thumbWriteReady;
    await writeFile(folderCover, largeBlue);
    await syncAlbumFolderCovers(album.id);
    requireFixture(releaseThumbWrite.shift())();
    assert.equal((await staleThumb).status, 200);

    const freshThumb = await requestCover(album.id, { query: { w: "128" } });
    assert.equal(freshThumb.status, 200);
    assert.equal((await sharp(freshThumb.body).metadata()).width, 128);
    assert.equal(await isBlue(freshThumb.body), true);
  });

  test("warm cached library and custom covers still require sign-in", async () => {
    const album = await albumFixture("warm-private-auth", [largeRed]);
    await saveCustomArtworkUpload("album", album.id, largeRed, "image/png");

    // Warm both library cover cache and sendImageFile resized cache.
    for (let i = 0; i < 2; i += 1) {
      assert.equal((await requestCover(album.id)).status, 200);
      assert.equal((await requestCover(artist.id, { kind: "artists" })).status, 200);
      const custom = await realFetch(
        `${baseUrl}/api/library/artwork/album/${album.id}?w=128&token=${session?.token}`,
      );
      assert.equal(custom.status, 200);
      await custom.arrayBuffer();
    }

    assert.equal((await requestCover(album.id, { token: null })).status, 401);
    assert.equal((await requestCover(album.id, { token: "invalid-token" })).status, 401);
    assert.equal((await requestCover(artist.id, { kind: "artists", token: null })).status, 401);
    const anonCustom = await realFetch(`${baseUrl}/api/library/artwork/album/${album.id}?w=128`);
    assert.equal(anonCustom.status, 401);
    await anonCustom.arrayBuffer();
  });

  test("deleting a warm cover in-process, from another connection, or on disk stops serving it at once", async () => {
    const albumDeletedInDb = await albumFixture("warm-delete-db", [image]);
    assert.equal((await requestCover(albumDeletedInDb.id)).status, 200);
    assert.equal((await requestCover(albumDeletedInDb.id)).status, 200);

    const otherDb = new Database(isolatedState.dbPath);
    try {
      otherDb.prepare("DELETE FROM library_albums WHERE id = ?").run(albumDeletedInDb.id);
    } finally {
      otherDb.close();
    }
    assert.equal((await requestCover(albumDeletedInDb.id)).status, 404);

    const albumDeletedOnDisk = await albumFixture("warm-delete-disk", [image]);
    assert.equal((await requestCover(albumDeletedOnDisk.id)).status, 200);
    const stored = requireFixture(await getLibraryArtwork("album", String(albumDeletedOnDisk.id)));
    await fs.rm(stored.filePath, { force: true });
    await fs.rm(path.join(albumDeletedOnDisk.folder, "000.mp3"), { force: true });
    assert.equal((await requestCover(albumDeletedOnDisk.id)).status, 404);

    const albumCustom = await albumFixture("warm-delete-custom", [largeRed]);
    await saveCustomArtworkUpload("album", albumCustom.id, largeRed, "image/png");
    const customUrl = `${baseUrl}/api/library/artwork/album/${albumCustom.id}?w=128&token=${session?.token}`;
    for (let i = 0; i < 2; i += 1) {
      const ok = await realFetch(customUrl);
      assert.equal(ok.status, 200);
      await ok.arrayBuffer();
    }
    await removeCustomArtwork("album", albumCustom.id);
    const gone = await realFetch(customUrl);
    assert.equal(gone.status, 404);
    await gone.arrayBuffer();
  });

  test("replacing a warm cover from another connection or custom upload serves the new image at once", async () => {
    const album = await albumFixture("warm-replace-cross-conn", [image]);
    const initial = await requestCover(album.id);
    assert.equal(initial.status, 200);
    assert.equal(await isBlue(initial.body), false);
    assert.equal((await requestCover(album.id)).status, 200);

    const filePath = path.join(album.folder, "000.mp3");
    await writeFile(filePath, audioWithPicture(blue));
    const stat = await fs.stat(filePath);
    const otherDb = new Database(isolatedState.dbPath);
    try {
      otherDb
        .prepare("UPDATE library_media_files SET size = ?, mtime_ms = ? WHERE path = ?")
        .run(stat.size, stat.mtimeMs + 1000, filePath);
    } finally {
      otherDb.close();
    }
    const replaced = await requestCover(album.id);
    assert.equal(replaced.status, 200);
    assert.equal(await isBlue(replaced.body), true);

    const customAlbum = await albumFixture("warm-replace-custom", [largeRed]);
    await saveCustomArtworkUpload("album", customAlbum.id, largeRed, "image/png");
    const customUrl = `${baseUrl}/api/library/artwork/album/${customAlbum.id}?w=128&token=${session?.token}`;
    const firstCustom = await realFetch(customUrl);
    assert.equal(firstCustom.status, 200);
    assert.equal(await isBlue(Buffer.from(await firstCustom.arrayBuffer())), false);

    await saveCustomArtworkUpload("album", customAlbum.id, largeBlue, "image/png");
    const secondCustom = await realFetch(customUrl);
    assert.equal(secondCustom.status, 200);
    assert.equal(await isBlue(Buffer.from(await secondCustom.arrayBuffer())), true);
  });
});
