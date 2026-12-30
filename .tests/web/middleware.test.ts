import assert from "node:assert/strict";
import { test } from "vite-plus/test";

type MiddlewareFn = (context: {
  request: Request;
  next: () => Promise<Response>;
}) => Promise<Response>;

const middleware: { onRequest: MiddlewareFn } = await import("../../web/functions/_middleware.js");

const callMiddleware = (url: string): Promise<Response> =>
  middleware.onRequest({
    request: new Request(url),
    next: async () => new Response("ok", { status: 200 }),
  });

test("redirects legacy /docs paths directly to docs.aurral.org", async () => {
  for (const url of [
    "https://aurral.org/docs",
    "https://aurral.org/docs/",
    "https://aurral.org/docs.html",
    "https://www.aurral.org/docs",
  ]) {
    const res = await callMiddleware(url);
    assert.equal(res.status, 301, url);
    assert.equal(res.headers.get("location"), "https://docs.aurral.org/", url);
  }
});

test("keeps non-docs paths on aurral.org and redirects www", async () => {
  const www = await callMiddleware("https://www.aurral.org/connect");
  assert.equal(www.status, 301);
  assert.equal(www.headers.get("location"), "https://aurral.org/connect");

  const connect = await callMiddleware("https://aurral.org/connect");
  assert.equal(connect.status, 200);
  assert.equal(connect.headers.get("x-robots-tag"), null);

  const preview = await callMiddleware("https://preview.aurral-web.pages.dev/connect");
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get("x-robots-tag"), "noindex, nofollow");
});

test("the shared page's button leads to the download page", async () => {
  const res = await callMiddleware("https://aurral.org/get");
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "https://aurral.org/download");
});
