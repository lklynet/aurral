import { requireFixture } from "./playlists/fixtures.ts";
import { listeningAddress } from "./helpers/backendTestHarness.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { Hono } from "hono";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { test, vi } from "vite-plus/test";
import { randomBytes } from "node:crypto";
import type { AppEnv } from "../backend/middleware/requestUser.ts";
import { createIsolatedStateDir } from "./helpers/backendTestHarness.ts";
import { listen } from "./helpers/honoApp.ts";

test(
  "cached artwork remains available while a remote refresh fails",
  { timeout: 10000 },
  async () => {
    const state = await createIsolatedStateDir("cached-image-refresh");
    const previousDataDir = process.env.AURRAL_DATA_DIR;
    const originalFetch = global.fetch;
    const refreshStarted = Promise.withResolvers<void>();
    const refreshGate = Promise.withResolvers<void>();
    let localStarted = Promise.withResolvers<void>();
    let server:
      | import("node:http").Server<
          typeof import("node:http").IncomingMessage,
          typeof import("node:http").ServerResponse
        >
      | undefined;
    let refresh: Promise<void> | undefined;
    process.env.AURRAL_DATA_DIR = state.dataDir;
    try {
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      );
      global.fetch = async () => new Response(png, { headers: { "content-type": "image/png" } });
      vi.resetModules();
      const seed = await import("../backend/services/imageProxyService.ts");
      const sourceUrl = "https://images.example/cached-refresh.png";
      const cached = await seed.warmImageProxy(sourceUrl);
      const legacyPath = cached.imagePath.replace(/\.webp$/, ".png");
      await fs.writeFile(legacyPath, png);
      await fs.writeFile(
        path.join(state.dataDir, "image-proxy", `${cached.cacheKey}.json`),
        JSON.stringify({
          ...cached.meta,
          extension: "png",
          contentType: "image/png",
          size: png.length,
          fetchedAt: 0,
        }),
      );
      await fs.unlink(cached.imagePath);
      vi.resetModules();
      const { warmImageProxy } = await import("../backend/services/imageProxyService.ts");
      const { default: imageProxy } = await import("../backend/routes/imageProxy.ts");
      server = await listen(
        new Hono<AppEnv>()
          .use(async (_c, next) => {
            localStarted.resolve();
            await next();
          })
          .route("/api", imageProxy),
      );
      const base = `http://127.0.0.1:${listeningAddress(server).port}`;
      const missing = await originalFetch(
        `${base}/api/image-proxy/${randomBytes(32).toString("hex")}.webp`,
      );
      assert.equal(missing.status, 404);
      await missing.arrayBuffer();
      global.fetch = async () => {
        refreshStarted.resolve();
        await refreshGate.promise;
        throw new Error("remote refresh unavailable");
      };
      refresh = assert.rejects(warmImageProxy(sourceUrl), /remote refresh unavailable/);
      await refreshStarted.promise;
      localStarted = Promise.withResolvers<void>();
      const local = originalFetch(`${base}${cached.localUrl}`);
      await localStarted.promise;
      await new Promise(setImmediate);
      refreshGate.resolve();
      await refresh;
      const response = await local;
      assert.equal(response.status, 200, "a failed refresh must not hide an existing cached image");
      assert.equal(response.headers.get("content-type"), "image/webp");
      assert.ok((await response.arrayBuffer()).byteLength > 0);
      assert.ok(
        (await fs.readdir(path.join(state.dataDir, "image-proxy"))).some((name: string) =>
          name.endsWith(".webp"),
        ),
      );
    } finally {
      refreshGate.resolve();
      await refresh;
      global.fetch = originalFetch;
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
      if (previousDataDir === undefined) delete process.env.AURRAL_DATA_DIR;
      else process.env.AURRAL_DATA_DIR = previousDataDir;
      await fs.rm(state.baseDir, { recursive: true, force: true });
    }
  },
);

test(
  "image bursts limit upstream work, share duplicates, and release slots after failures",
  { timeout: 10000 },
  async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-image-burst-"));
    const previousDataDir = process.env.AURRAL_DATA_DIR;
    const originalFetch = global.fetch;
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    let requests: Promise<PromiseSettledResult<unknown>[]> | undefined;
    process.env.AURRAL_DATA_DIR = dataDir;
    try {
      vi.resetModules();
      const { warmImageProxy, IMAGE_WORK_CONCURRENCY } =
        await import("../backend/services/imageProxyService.ts");
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      );
      const calls: string[] = [];
      let fail = true;
      global.fetch = async (url) => {
        calls.push(String(url));
        if (calls.length === IMAGE_WORK_CONCURRENCY) started.resolve();
        await gate.promise;
        if (String(url).endsWith("/fail.png") && fail) throw new Error("upstream unavailable");
        return new Response(png, { headers: { "content-type": "image/png" } });
      };
      const names = [
        "fail",
        ...Array.from({ length: IMAGE_WORK_CONCURRENCY + 1 }, (_, index) => `item-${index}`),
        "fail",
      ];
      const urls = names.map((name) => `https://images.example/${name}.png`);
      requests = Promise.allSettled(urls.map((url) => warmImageProxy(url)));
      await started.promise;
      await new Promise(setImmediate);
      assert.equal(
        calls.length,
        IMAGE_WORK_CONCURRENCY,
        "queued requests must not hold source image bytes",
      );
      gate.resolve();
      const results = await requests;
      assert.deepEqual(
        results.map((result) => result.status),
        ["rejected", ...Array(IMAGE_WORK_CONCURRENCY + 1).fill("fulfilled"), "rejected"],
      );
      assert.equal(calls.filter((url: string) => url.endsWith("/fail.png")).length, 1);
      const uniqueCount = IMAGE_WORK_CONCURRENCY + 2;
      fail = false;
      const retried = await warmImageProxy(requireFixture(urls[0]));
      assert.equal(retried.meta.contentType, "image/webp");
      assert.equal(calls.length, uniqueCount + 1);
      await warmImageProxy(requireFixture(urls[1]));
      assert.equal(calls.length, uniqueCount + 1, "cached artwork must not be fetched again");
    } finally {
      gate.resolve();
      await requests;
      global.fetch = originalFetch;
      if (previousDataDir === undefined) delete process.env.AURRAL_DATA_DIR;
      else process.env.AURRAL_DATA_DIR = previousDataDir;
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  },
);

test("image proxy caches one library-sized webp instead of full-resolution sources", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-image-library-"));
  const previousDataDir = process.env.AURRAL_DATA_DIR;
  const originalFetch = global.fetch;
  process.env.AURRAL_DATA_DIR = dataDir;
  try {
    const sharp = (await import("sharp")).default;
    vi.resetModules();
    const { warmImageProxy } = await import("../backend/services/imageProxyService.ts");
    const source = await sharp({
      create: {
        width: 2000,
        height: 1600,
        channels: 3,
        background: { r: 40, g: 80, b: 120 },
      },
    })
      .png()
      .toBuffer();

    global.fetch = async () => new Response(source, { headers: { "content-type": "image/png" } });

    const cached = await warmImageProxy("https://images.example/large-library.png");
    assert.equal(cached.meta.contentType, "image/webp");
    assert.ok(requireFixture(cached.meta.size) <= 150 * 1024);

    const meta = await sharp(cached.imagePath).metadata();
    assert.equal(meta.format, "webp");
    assert.ok(Math.max(meta.width, meta.height) <= 512);
  } finally {
    global.fetch = originalFetch;
    if (previousDataDir === undefined) delete process.env.AURRAL_DATA_DIR;
    else process.env.AURRAL_DATA_DIR = previousDataDir;
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("image proxy serves cached images from hidden worktree paths", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), ".aurral-image-hidden-"));
  const previousDataDir = process.env.AURRAL_DATA_DIR;
  const originalFetch = global.fetch;
  let server:
    | import("node:http").Server<
        typeof import("node:http").IncomingMessage,
        typeof import("node:http").ServerResponse
      >
    | undefined;
  process.env.AURRAL_DATA_DIR = dataDir;
  try {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    global.fetch = async () => new Response(png, { headers: { "content-type": "image/png" } });

    vi.resetModules();
    const { warmImageProxy } = await import("../backend/services/imageProxyService.ts");
    const { default: imageProxy } = await import("../backend/routes/imageProxy.ts");
    const cached = await warmImageProxy("https://images.example/hidden-path.png");
    global.fetch = originalFetch;

    server = await listen(new Hono<AppEnv>().route("/api", imageProxy));

    const response = await fetch(
      `http://127.0.0.1:${listeningAddress(server).port}${cached.localUrl}`,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/webp");
    assert.ok((await response.arrayBuffer()).byteLength > 0);
  } finally {
    global.fetch = originalFetch;
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    if (previousDataDir === undefined) delete process.env.AURRAL_DATA_DIR;
    else process.env.AURRAL_DATA_DIR = previousDataDir;
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("image proxy cache prunes oldest entries over the size cap", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-image-cap-"));
  const previousDataDir = process.env.AURRAL_DATA_DIR;
  const previousMaxBytes = process.env.AURRAL_IMAGE_PROXY_MAX_BYTES;
  const originalFetch = global.fetch;
  process.env.AURRAL_DATA_DIR = dataDir;
  process.env.AURRAL_IMAGE_PROXY_MAX_BYTES = String(200 * 1024);
  try {
    const sharp = (await import("sharp")).default;
    vi.resetModules();
    const { warmImageProxy, getImageProxyCacheSizeBytes } =
      await import("../backend/services/imageProxyService.ts");
    const noise = Buffer.alloc(512 * 512 * 3);
    for (let i = 0; i < noise.length; i += 1) {
      noise[i] = (i * 37 + (i % 251) * 13) % 256;
    }

    for (let i = 0; i < 6; i += 1) {
      for (let j = 0; j < noise.length; j += 97) {
        noise[j] = (requireFixture(noise[j]) + i + 1) % 256;
      }
      const variant = await sharp(noise, {
        raw: { width: 512, height: 512, channels: 3 },
      })
        .png({ compressionLevel: 0 })
        .toBuffer();
      global.fetch = async () =>
        new Response(variant, { headers: { "content-type": "image/png" } });
      await warmImageProxy(`https://images.example/cap-${i}.png`);
    }

    const size = await getImageProxyCacheSizeBytes();
    assert.ok(size <= 200 * 1024, `cache size ${size} exceeded 200KiB cap`);
    const files = await fs.readdir(path.join(dataDir, "image-proxy"));
    const images = files.filter((name: string) => name.endsWith(".webp"));
    assert.ok(images.length >= 1);
    assert.ok(images.length < 6);
  } finally {
    global.fetch = originalFetch;
    if (previousDataDir === undefined) delete process.env.AURRAL_DATA_DIR;
    else process.env.AURRAL_DATA_DIR = previousDataDir;
    if (previousMaxBytes === undefined) delete process.env.AURRAL_IMAGE_PROXY_MAX_BYTES;
    else process.env.AURRAL_IMAGE_PROXY_MAX_BYTES = previousMaxBytes;
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("image proxy writes and size checks do not rescan the cache directory after startup", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-image-no-rescan-"));
  const previousDataDir = process.env.AURRAL_DATA_DIR;
  const originalFetch = global.fetch;
  process.env.AURRAL_DATA_DIR = dataDir;
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  global.fetch = async () => new Response(png, { headers: { "content-type": "image/png" } });
  const opendirSpy = vi.spyOn(fs, "opendir");
  try {
    vi.resetModules();
    const { warmImageProxy, getImageProxyCacheSizeBytes } =
      await import("../backend/services/imageProxyService.ts");

    await warmImageProxy("https://images.example/scan-0.png");
    const scansAfterFirst = opendirSpy.mock.calls.length;
    assert.equal(scansAfterFirst, 1);

    for (let i = 1; i <= 5; i += 1) {
      await warmImageProxy(`https://images.example/scan-${i}.png`);
    }
    const size = await getImageProxyCacheSizeBytes();
    assert.ok(size > 0);
    assert.equal(opendirSpy.mock.calls.length, scansAfterFirst);
  } finally {
    opendirSpy.mockRestore();
    global.fetch = originalFetch;
    if (previousDataDir === undefined) delete process.env.AURRAL_DATA_DIR;
    else process.env.AURRAL_DATA_DIR = previousDataDir;
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("image proxy reconciles cap and reported size across separate processes", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-image-multiprocess-"));
  const previousDataDir = process.env.AURRAL_DATA_DIR;
  const previousMaxBytes = process.env.AURRAL_IMAGE_PROXY_MAX_BYTES;
  const originalFetch = global.fetch;
  const pngBase64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const png = Buffer.from(pngBase64, "base64");
  process.env.AURRAL_DATA_DIR = dataDir;
  process.env.AURRAL_IMAGE_PROXY_MAX_BYTES = "250";
  global.fetch = async () => new Response(png, { headers: { "content-type": "image/png" } });
  try {
    vi.resetModules();
    const { warmImageProxy, getImageProxyCacheSizeBytes } =
      await import("../backend/services/imageProxyService.ts");

    await warmImageProxy("https://images.example/proc-1.png");
    const sizeAfterFirst = await getImageProxyCacheSizeBytes();
    assert.ok(sizeAfterFirst > 0);

    await promisify(execFile)(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        const png = Buffer.from(${JSON.stringify(pngBase64)}, "base64");
        globalThis.fetch = async () => new Response(png, { headers: { "content-type": "image/png" } });
        const { warmImageProxy } = await import("./backend/services/imageProxyService.ts");
        await warmImageProxy("https://images.example/proc-2.png");
        `,
      ],
      {
        env: { ...process.env, AURRAL_DATA_DIR: dataDir, AURRAL_IMAGE_PROXY_MAX_BYTES: "250" },
        timeout: 15000,
      },
    );

    const cacheDir = path.join(dataDir, "image-proxy");
    const files = (await fs.readdir(cacheDir)).filter((name) => !name.startsWith("."));
    let diskBytes = 0;
    let imageBytes = 0;
    for (const name of files) {
      const stat = await fs.stat(path.join(cacheDir, name));
      diskBytes += stat.size;
      if (!name.endsWith(".json")) imageBytes += stat.size;
    }
    assert.ok(diskBytes <= 250, `expected <= 250 bytes on disk, got ${diskBytes}`);
    assert.equal(await getImageProxyCacheSizeBytes(), imageBytes);
  } finally {
    global.fetch = originalFetch;
    if (previousDataDir === undefined) delete process.env.AURRAL_DATA_DIR;
    else process.env.AURRAL_DATA_DIR = previousDataDir;
    if (previousMaxBytes === undefined) delete process.env.AURRAL_IMAGE_PROXY_MAX_BYTES;
    else process.env.AURRAL_IMAGE_PROXY_MAX_BYTES = previousMaxBytes;
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("a cached image whose saved extension points outside the cache is never served", async () => {
  const state = await createIsolatedStateDir("image-cache-extension");
  const previousDataDir = process.env.AURRAL_DATA_DIR;
  process.env.AURRAL_DATA_DIR = state.dataDir;
  try {
    vi.resetModules();
    const { findCachedImage } = await import("../backend/services/imageProxyService.ts");
    const cacheKey = "a".repeat(64);
    await fs.mkdir(path.join(state.dataDir, "image-proxy"), { recursive: true });
    await fs.writeFile(path.join(state.dataDir, "outside.txt"), "not an image");
    await fs.writeFile(
      path.join(state.dataDir, "image-proxy", `${cacheKey}.json`),
      JSON.stringify({
        extension: "/../../outside.txt",
        contentType: "image/webp",
        profile: "library",
        fetchedAt: Date.now(),
        size: 12,
      }),
    );

    assert.equal(await findCachedImage(cacheKey), null);
  } finally {
    if (previousDataDir === undefined) delete process.env.AURRAL_DATA_DIR;
    else process.env.AURRAL_DATA_DIR = previousDataDir;
    await fs.rm(state.baseDir, { recursive: true, force: true });
  }
});

test("Cover Art Archive thumbnails that 404 fall back to the original image", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-image-fallbacks-"));
  const previousDataDir = process.env.AURRAL_DATA_DIR;
  const originalFetch = global.fetch;
  process.env.AURRAL_DATA_DIR = dataDir;
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  try {
    vi.resetModules();
    const { fetchRemoteImage } = await import("../backend/services/imageProxyService.ts");
    const requested: string[] = [];
    global.fetch = async (url, init) => {
      const target = String(url);
      requested.push(`${init?.method || "GET"} ${target}`);
      if (target.endsWith("/46721848595-1200.jpg")) {
        return new Response("missing", { status: 404 });
      }
      if (target.endsWith("/46721848595.jpg")) {
        return new Response(png, { status: 200, headers: { "content-type": "image/png" } });
      }
      return new Response("unexpected", { status: 500 });
    };

    const recovered = await fetchRemoteImage(
      "https://coverartarchive.org/release/740528de-181a-4b07-985b-34284afc1504/46721848595-1200.jpg",
    );
    assert.equal(recovered.contentType, "image/png");
    assert.deepEqual(requested, [
      "GET https://caa.aurral.org/release/740528de-181a-4b07-985b-34284afc1504/46721848595-1200.jpg",
      "GET https://coverartarchive.org/release/740528de-181a-4b07-985b-34284afc1504/46721848595-1200.jpg",
      "GET https://coverartarchive.org/release/740528de-181a-4b07-985b-34284afc1504/46721848595.jpg",
    ]);
  } finally {
    global.fetch = originalFetch;
    if (previousDataDir === undefined) delete process.env.AURRAL_DATA_DIR;
    else process.env.AURRAL_DATA_DIR = previousDataDir;
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("frequent hits every 30s still refresh the cached image's on-disk timestamp about once a minute", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-image-utimes-"));
  const previousDataDir = process.env.AURRAL_DATA_DIR;
  const originalFetch = global.fetch;
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  process.env.AURRAL_DATA_DIR = dataDir;
  global.fetch = async () => new Response(png, { headers: { "content-type": "image/png" } });
  const baseNow = new Date("2026-06-01T00:00:00Z").getTime();
  let fakeNow = baseNow;
  const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
  const utimesSpy = vi.spyOn(fs, "utimes");
  try {
    vi.resetModules();
    const { warmImageProxy, findCachedImage } =
      await import("../backend/services/imageProxyService.ts");

    const cached = await warmImageProxy("https://images.example/popular-cover.png");
    utimesSpy.mockClear();

    // Serve every 30s for 3 minutes (6 hits): disk timestamp must refresh at 60s, 120s, and 180s.
    for (let step = 1; step <= 6; step += 1) {
      fakeNow = baseNow + step * 30_000;
      const hit = await findCachedImage(cached.cacheKey);
      assert.ok(hit);
    }

    assert.equal(utimesSpy.mock.calls.length, 3);
  } finally {
    utimesSpy.mockRestore();
    nowSpy.mockRestore();
    global.fetch = originalFetch;
    if (previousDataDir === undefined) delete process.env.AURRAL_DATA_DIR;
    else process.env.AURRAL_DATA_DIR = previousDataDir;
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
