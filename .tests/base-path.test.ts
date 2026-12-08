import assert from "node:assert/strict";
import http from "node:http";
import { Hono } from "hono";
import { getRequestListener } from "@hono/node-server";
import { afterAll, beforeAll, test } from "vite-plus/test";
import { parseBasePath, stripPrefixOnUpgrade, withBasePath } from "../backend/config/basePath.ts";
import { createMockHttpServer } from "./helpers/backendTestHarness.ts";

test("normalizes BASE_PATH", () => {
  for (const [raw, expected] of [
    [undefined, ""],
    ["/", ""],
    ["aurral", "/aurral"],
    ["/aurral/", "/aurral"],
    ["/a/b", "/a/b"],
  ] as const) {
    assert.equal(parseBasePath(raw), expected);
  }
  assert.throws(() => parseBasePath("https://example.com/aurral"), /BASE_PATH must be a path/);
});

const backend = new Hono()
  .get("/hello", (c) => c.text(`hello ${new URL(c.req.url).search}`))
  .get("/go", (c) => c.redirect("/sso/complete#code=1", 302))
  .get("/away", (c) => c.redirect("//other.example/x", 302))
  .get("/external", (c) => c.redirect("https://other.example/x", 302));

let server: Awaited<ReturnType<typeof createMockHttpServer>>;
beforeAll(async () => {
  server = await createMockHttpServer(
    withBasePath(getRequestListener(backend.fetch, { overrideGlobalObjects: false }), "/aurral"),
  );
});
afterAll(() => server?.close());

const get = (pathname: string, method = "GET") =>
  new Promise<{ status?: number; location?: string; body: string }>((resolve, reject) => {
    http
      .request(`${server.url}${pathname}`, { method }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode, location: res.headers.location, body }),
        );
      })
      .on("error", reject)
      .end();
  });

test("serves only under the prefix, keeping the query string", async () => {
  assert.equal((await get("/aurral/hello?a=1")).body, "hello ?a=1");
  assert.equal((await get("/hello")).status, 404);
  assert.equal((await get("/aurralx/hello")).status, 404);
  assert.equal((await get("/aurral/missing")).status, 404);
  const root = await get("/");
  assert.equal(root.status, 302);
  assert.equal(root.location, "/aurral/");
});

test("prefixes root-absolute Location headers only", async () => {
  assert.equal((await get("/aurral/go")).location, "/aurral/sso/complete#code=1");
  assert.equal((await get("/aurral/away")).location, "//other.example/x");
  assert.equal((await get("/aurral/external")).location, "https://other.example/x");
});

test("upgrade requests lose the prefix, and requests outside it match no path", () => {
  const inside = { url: "/aurral/ws?token=x" } as http.IncomingMessage;
  stripPrefixOnUpgrade(inside, "/aurral");
  assert.equal(inside.url, "/ws?token=x");
  const outside = { url: "/ws" } as http.IncomingMessage;
  stripPrefixOnUpgrade(outside, "/aurral");
  assert.notEqual(outside.url, "/ws");
});
