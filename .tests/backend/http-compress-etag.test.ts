import assert from "node:assert/strict";
import { brotliDecompressSync, gunzipSync, inflateSync, zstdDecompressSync } from "node:zlib";
import { Hono } from "hono";
import { describe, test } from "vite-plus/test";
import { apiEtag } from "../../backend/middleware/apiEtag.ts";
import { httpCompress } from "../../backend/middleware/compress.ts";

const largePayload = {
  items: Array.from({ length: 80 }, (_, index) => ({ id: index, name: `Track ${index}` })),
};

function buildApp() {
  return new Hono()
    .use(httpCompress)
    .use(async (c, next) => {
      c.res.headers.append("Vary", "Origin");
      await next();
    })
    .use("/api/*", apiEtag)
    .get("/api/large", (c) => c.json(largePayload))
    .get("/api/small", (c) => c.json({ ok: true }))
    .get("/api/no-transform", (c) => {
      c.header("Cache-Control", "private, no-cache, no-transform");
      return c.json(largePayload);
    })
    .get("/api/no-store", (c) => {
      c.header("Cache-Control", "no-store");
      return c.json(largePayload);
    })
    .get("/api/with-cookie", (c) => {
      c.header("Set-Cookie", "sid=abc; HttpOnly");
      return c.json(largePayload);
    })
    .get("/api/binary", (c) => {
      c.header("Content-Type", "audio/mpeg");
      return c.body(new Uint8Array(2048).fill(7));
    })
    .get("/api/sse", (c) => {
      c.header("Content-Type", "text/event-stream");
      return c.body(`data: ${"x".repeat(2048)}\n\n`);
    });
}

describe("httpCompress", () => {
  test("prefers zstd over gzip and deflate and respects q=0 exclusions", async () => {
    const app = buildApp();

    const zstdRes = await app.request("/api/large", {
      headers: { "Accept-Encoding": "gzip, deflate, br, zstd" },
    });
    assert.equal(zstdRes.status, 200);
    assert.equal(zstdRes.headers.get("Content-Encoding"), "zstd");
    assert.match(zstdRes.headers.get("Vary") ?? "", /Accept-Encoding/i);
    const zstdBody = Buffer.from(await zstdRes.arrayBuffer());
    assert.deepEqual(JSON.parse(zstdDecompressSync(zstdBody).toString("utf8")), largePayload);

    const brRes = await app.request("/api/large", {
      headers: { "Accept-Encoding": "gzip, deflate, br" },
    });
    assert.equal(brRes.headers.get("Content-Encoding"), "br");
    assert.deepEqual(
      JSON.parse(brotliDecompressSync(Buffer.from(await brRes.arrayBuffer())).toString("utf8")),
      largePayload,
    );

    const gzipRes = await app.request("/api/large", {
      headers: { "Accept-Encoding": "zstd;q=0, gzip;q=0.8, deflate;q=0.5" },
    });
    assert.equal(gzipRes.headers.get("Content-Encoding"), "gzip");
    assert.deepEqual(
      JSON.parse(gunzipSync(Buffer.from(await gzipRes.arrayBuffer())).toString("utf8")),
      largePayload,
    );

    const deflateRes = await app.request("/api/large", {
      headers: { "Accept-Encoding": "deflate" },
    });
    assert.equal(deflateRes.headers.get("Content-Encoding"), "deflate");
    assert.deepEqual(
      JSON.parse(inflateSync(Buffer.from(await deflateRes.arrayBuffer())).toString("utf8")),
      largePayload,
    );
  });

  test("skips small, binary, and event-stream responses", async () => {
    const app = buildApp();
    const headers = { "Accept-Encoding": "zstd, gzip" };

    const small = await app.request("/api/small", { headers });
    assert.equal(small.headers.get("Content-Encoding"), null);

    const binary = await app.request("/api/binary", { headers });
    assert.equal(binary.headers.get("Content-Encoding"), null);

    const sse = await app.request("/api/sse", { headers });
    assert.equal(sse.headers.get("Content-Encoding"), null);
  });
});

describe("apiEtag", () => {
  test("returns weak ETag and responds 304 Not Modified on matching If-None-Match", async () => {
    const app = buildApp();

    const first = await app.request("/api/large", {
      headers: { "Accept-Encoding": "zstd, gzip" },
    });
    assert.equal(first.status, 200);
    const etag = first.headers.get("ETag");
    assert.ok(etag && etag.startsWith('W/"'));
    assert.equal(first.headers.get("Cache-Control"), "private, no-cache");
    assert.match(first.headers.get("Vary") ?? "", /Origin/i);
    assert.match(first.headers.get("Vary") ?? "", /Accept-Encoding/i);

    const second = await app.request("/api/large", {
      headers: { "Accept-Encoding": "zstd, gzip", "If-None-Match": etag },
    });
    assert.equal(second.status, 304);
    assert.equal(second.headers.get("ETag"), etag);
    assert.equal(second.headers.get("Content-Encoding"), null);
    assert.match(second.headers.get("Vary") ?? "", /Origin/i);
    assert.match(second.headers.get("Vary") ?? "", /Accept-Encoding/i);
    assert.equal((await second.arrayBuffer()).byteLength, 0);

    const strongEquivalent = etag.slice(2);
    const third = await app.request("/api/large", {
      headers: { "If-None-Match": `"other", ${strongEquivalent}` },
    });
    assert.equal(third.status, 304);

    const noTransformFirst = await app.request("/api/no-transform", {
      headers: { "Accept-Encoding": "zstd, gzip" },
    });
    const noTransformEtag = noTransformFirst.headers.get("ETag");
    assert.ok(noTransformEtag);
    assert.doesNotMatch(noTransformFirst.headers.get("Vary") ?? "", /Accept-Encoding/i);
    const noTransformSecond = await app.request("/api/no-transform", {
      headers: { "Accept-Encoding": "zstd, gzip", "If-None-Match": noTransformEtag },
    });
    assert.equal(noTransformSecond.status, 304);
    assert.doesNotMatch(noTransformSecond.headers.get("Vary") ?? "", /Accept-Encoding/i);
  });

  test("skips ETag on no-store and Set-Cookie responses", async () => {
    const app = buildApp();

    const noStore = await app.request("/api/no-store");
    assert.equal(noStore.headers.get("ETag"), null);

    const withCookie = await app.request("/api/with-cookie");
    assert.equal(withCookie.headers.get("ETag"), null);
  });
});
