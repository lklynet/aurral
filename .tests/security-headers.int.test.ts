import assert from "node:assert/strict";
import { test, beforeAll, afterAll } from "vite-plus/test";

import {
  cleanupIsolatedState,
  setupIsolatedBackend,
  startServerProcess,
} from "./helpers/backendTestHarness.ts";

const [isolatedState] = await setupIsolatedBackend("security-headers");
let server: {
  child: import("node:child_process").ChildProcessByStdio<
    null,
    import("node:stream").Readable,
    import("node:stream").Readable
  >;
  port: number;
  logs: () => string;
  stop(): Promise<void>;
};

beforeAll(async () => {
  server = await startServerProcess({ extraEnv: { CORS_ORIGIN: "https://allowed.example" } });
});

afterAll(async () => {
  await server?.stop();
  await cleanupIsolatedState(isolatedState);
});

test("CSP permits artwork, preview audio and WebAssembly without JavaScript evaluation", async () => {
  const response = await fetch(`http://127.0.0.1:${server.port}/api/health/live`);
  const policy = response.headers.get("content-security-policy") || "";
  const sources = (name: string) =>
    (policy.split(";").find((directive: string) => directive.trim().startsWith(`${name} `)) || "")
      .trim()
      .split(/\s+/);

  assert.deepEqual(sources("script-src"), ["script-src", "'self'", "'wasm-unsafe-eval'"]);
  assert.ok(sources("img-src").includes("https:"));
  assert.ok(sources("img-src").includes("blob:"));
  assert.ok(sources("media-src").includes("https:"));
});

test("CORS allows only the hosted app, the desktop and Android apps, and configured origins on the JSON API", async () => {
  const url = `http://127.0.0.1:${server.port}/api/health/live`;
  for (const origin of [
    "https://allowed.example",
    "https://music.aurral.org",
    "aurral://app",
    "http://aurral.localhost",
  ]) {
    const allowed = await fetch(url, { headers: { Origin: origin } });
    assert.equal(allowed.headers.get("access-control-allow-origin"), origin);
    assert.match(allowed.headers.get("access-control-expose-headers") || "", /X-Aurral-Loudness/);
    assert.match(allowed.headers.get("vary") || "", /Origin/);

    const preflight = await fetch(url, {
      method: "OPTIONS",
      headers: { Origin: origin, "Access-Control-Request-Method": "POST" },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
    assert.match(preflight.headers.get("access-control-allow-methods") || "", /POST/);
    assert.match(preflight.headers.get("access-control-allow-headers") || "", /Range/);
  }

  const blocked = await fetch(url, { headers: { Origin: "https://other.example" } });
  assert.equal(blocked.headers.get("access-control-allow-origin"), null);
  const page = await fetch(`http://127.0.0.1:${server.port}/`, {
    headers: { Origin: "https://music.aurral.org" },
  });
  assert.equal(page.headers.get("access-control-allow-origin"), null);
});

test("open preview and image proxy responses load in other origins' audio and img elements", async () => {
  const policy = async (path: string) =>
    (await fetch(`http://127.0.0.1:${server.port}${path}`)).headers.get(
      "cross-origin-resource-policy",
    );
  assert.equal(await policy("/api/deezer/preview/not-a-track.mp3"), "cross-origin");
  assert.equal(await policy("/api/image-proxy/not-an-image"), "cross-origin");
  assert.equal(await policy("/api/health/live"), "same-origin");
});
