import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { getRequestListener } from "@hono/node-server";
import { afterAll, beforeAll, test } from "vite-plus/test";
import { serveFrontend } from "../backend/routes/frontend.ts";
import { createMockHttpServer } from "./helpers/backendTestHarness.ts";

const dist = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-frontend-dist-"));
let server: Awaited<ReturnType<typeof createMockHttpServer>>;

beforeAll(async () => {
  await fs.mkdir(path.join(dist, "assets"));
  await Promise.all(
    Object.entries({
      "index.html": "html",
      "index.html.br": "html-br",
      "index.html.gz": "html-gz",
      "assets/app.js": "js",
      "assets/app.js.gz": "js-gz",
      "assets/plain.js": "plain",
    }).map(([file, body]) => fs.writeFile(path.join(dist, file), body)),
  );
  server = await createMockHttpServer(getRequestListener(serveFrontend(dist).fetch));
});

afterAll(async () => {
  await server?.close();
  await fs.rm(dist, { recursive: true, force: true });
});

const get = (pathname: string, acceptEncoding?: string) =>
  new Promise<{ body: string; encoding?: string; type?: string; vary?: string }>(
    (resolve, reject) => {
      const headers = acceptEncoding === undefined ? {} : { "Accept-Encoding": acceptEncoding };
      http
        .get(`${server.url}${pathname}`, { headers }, (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (body += chunk));
          res.on("end", () =>
            resolve({
              body,
              encoding: res.headers["content-encoding"],
              type: res.headers["content-type"],
              vary: res.headers.vary,
            }),
          );
        })
        .on("error", reject);
    },
  );

test("serves the best precompressed file the client accepts", async () => {
  const cases = [
    ["/assets/app.js", "gzip, deflate, br", "js-gz", "gzip"],
    ["/assets/app.js", "br", "js", undefined],
    ["/assets/app.js", undefined, "js", undefined],
    ["/assets/plain.js", "gzip, br", "plain", undefined],
    ["/library", "gzip, deflate, br", "html-br", "br"],
    ["/library", "br;q=0, gzip", "html-gz", "gzip"],
    ["/library", "identity", "html", undefined],
  ] as const;
  for (const [pathname, acceptEncoding, body, encoding] of cases) {
    const res = await get(pathname, acceptEncoding);
    const label = `${pathname} with ${acceptEncoding}`;
    assert.equal(res.body, body, label);
    assert.equal(res.encoding, encoding, label);
    assert.equal(res.vary, "Accept-Encoding", label);
    assert.match(res.type ?? "", pathname.endsWith(".js") ? /javascript/ : /html/, label);
  }
});

test("injects route modulepreload links from the Vite manifest", async () => {
  const manifestDist = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-frontend-manifest-"));
  let manifestServer: Awaited<ReturnType<typeof createMockHttpServer>> | undefined;
  try {
    await fs.mkdir(path.join(manifestDist, ".vite"), { recursive: true });
    await fs.mkdir(path.join(manifestDist, "assets"), { recursive: true });
    await fs.writeFile(
      path.join(manifestDist, "index.html"),
      '<!doctype html><html><head><script type="module" crossorigin src="/assets/index.js"></script><link rel="modulepreload" crossorigin href="/assets/vendor.js"></head><body></body></html>',
    );
    await fs.writeFile(
      path.join(manifestDist, ".vite", "manifest.json"),
      JSON.stringify({
        "index.html": { file: "assets/index.js", imports: ["_vendor.js"] },
        "_vendor.js": { file: "assets/vendor.js" },
        "_library-shared.js": {
          file: "assets/library-shared.js",
          imports: ["_vendor.js"],
          css: ["assets/library-shared.css"],
        },
        "src/pages/LibraryPage.tsx": {
          file: "assets/LibraryPage.js",
          imports: ["index.html", "_library-shared.js"],
        },
        "src/pages/playlists/PlaylistDetailPage.tsx": {
          file: "assets/PlaylistDetailPage.js",
          imports: ["index.html"],
        },
      }),
    );
    manifestServer = await createMockHttpServer(
      getRequestListener(serveFrontend(manifestDist).fetch),
    );

    const fetchRaw = (pathname: string, acceptEncoding?: string) =>
      new Promise<{ buf: Buffer; encoding?: string }>((resolve, reject) => {
        const headers = acceptEncoding === undefined ? {} : { "Accept-Encoding": acceptEncoding };
        http
          .get(`${manifestServer!.url}${pathname}`, { headers }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () =>
              resolve({ buf: Buffer.concat(chunks), encoding: res.headers["content-encoding"] }),
            );
          })
          .on("error", reject);
      });

    const br = await fetchRaw("/library", "br, gzip");
    assert.equal(br.encoding, "br");
    const libraryHtml = brotliDecompressSync(br.buf).toString("utf8");
    assert.match(
      libraryHtml,
      /<link rel="modulepreload" crossorigin href="\/assets\/LibraryPage\.js">/,
    );
    assert.match(
      libraryHtml,
      /<link rel="modulepreload" crossorigin href="\/assets\/library-shared\.js">/,
    );
    assert.match(
      libraryHtml,
      /<link rel="stylesheet" crossorigin href="\/assets\/library-shared\.css">/,
    );
    assert.equal(libraryHtml.match(/\/assets\/vendor\.js/g)?.length, 1);

    const playlistBr = await fetchRaw("/library/playlists/abc", "br");
    assert.match(
      brotliDecompressSync(playlistBr.buf).toString("utf8"),
      /<link rel="modulepreload" crossorigin href="\/assets\/PlaylistDetailPage\.js">/,
    );

    const unmatched = await fetchRaw("/settings", "identity");
    assert.equal(unmatched.encoding, undefined);
    assert.equal(unmatched.buf.toString("utf8").includes("LibraryPage.js"), false);
  } finally {
    await manifestServer?.close();
    await fs.rm(manifestDist, { recursive: true, force: true });
  }
});

test("emits shell-cache opt-in header by default and disables shell caching when proxy auth is active", async () => {
  const fetchHeaders = (baseUrl: string, pathname: string) =>
    new Promise<http.IncomingHttpHeaders>((resolve, reject) => {
      http
        .get(`${baseUrl}${pathname}`, (res) => {
          res.resume();
          res.on("end", () => resolve(res.headers));
        })
        .on("error", reject);
    });

  const normalHeaders = await fetchHeaders(server.url, "/");
  assert.equal(normalHeaders["x-aurral-shell-cache"], "1");
  assert.equal(normalHeaders["x-aurral-proxy-auth"], undefined);

  const proxyServer = await createMockHttpServer(
    getRequestListener(serveFrontend(dist, { isProxyAuthEnabled: () => true }).fetch),
  );
  try {
    const proxyHeaders = await fetchHeaders(proxyServer.url, "/library/albums");
    assert.equal(proxyHeaders["x-aurral-proxy-auth"], "1");
    assert.equal(proxyHeaders["x-aurral-shell-cache"], undefined);
    assert.equal(proxyHeaders["cache-control"], "no-store");
  } finally {
    await proxyServer.close();
  }
});
