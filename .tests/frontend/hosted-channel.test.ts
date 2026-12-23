import assert from "node:assert/strict";
import { afterEach, test, vi } from "vite-plus/test";
import {
  channelForServerVersion,
  channelFromCookieHeader,
  HOSTED_CHANNEL_COOKIE,
} from "../../lib/hostedChannel.ts";
import { routeHostedRequest } from "../../hosted/worker.ts";
import { switchHostedChannelIfNeeded } from "../../frontend/src/hosted/channel.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

test("channelForServerVersion maps nightly tags to nightly and everything else to stable", () => {
  assert.equal(channelForServerVersion("1.19.0-nightly.20261208.42"), "nightly");
  assert.equal(channelForServerVersion("v1.19.0-nightly.20261208.42"), "nightly");
  assert.equal(channelForServerVersion("nightly.42+abcdef1"), "nightly");
  assert.equal(channelForServerVersion("1.18.4"), "stable");
  assert.equal(channelForServerVersion("v1.18.4"), "stable");
  assert.equal(channelForServerVersion("dev"), "stable");
  assert.equal(channelForServerVersion(undefined), "stable");
});

test("channelFromCookieHeader reads aurral_channel and falls back to stable", () => {
  assert.equal(channelFromCookieHeader(null), "stable");
  assert.equal(channelFromCookieHeader(""), "stable");
  assert.equal(channelFromCookieHeader("foo=bar"), "stable");
  assert.equal(channelFromCookieHeader(`${HOSTED_CHANNEL_COOKIE}=nightly`), "nightly");
  assert.equal(
    channelFromCookieHeader(`theme=dark; ${HOSTED_CHANNEL_COOKIE}=nightly; other=1`),
    "nightly",
  );
  assert.equal(channelFromCookieHeader(`${HOSTED_CHANNEL_COOKIE}=stable`), "stable");
  assert.equal(channelFromCookieHeader(`${HOSTED_CHANNEL_COOKIE}=canary`), "stable");
});

test("routeHostedRequest routes by cookie and prevents stale HTML caching", async () => {
  const calls: string[] = [];
  const env = {
    CATALOG_LIMITER: { limit: async () => ({ success: true }) },
    HUB: { fetch: async () => new Response(null, { status: 404 }) },
    STABLE: {
      fetch: async (request: Request) => {
        calls.push(`stable:${new URL(request.url).pathname}`);
        const isAsset = new URL(request.url).pathname.startsWith("/assets/");
        return new Response(isAsset ? "js" : "<html>stable</html>", {
          headers: isAsset
            ? { "Content-Type": "application/javascript", "Cache-Control": "public, immutable" }
            : { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60" },
        });
      },
    },
    NIGHTLY: {
      fetch: async (request: Request) => {
        calls.push(`nightly:${new URL(request.url).pathname}`);
        return new Response("<html>nightly</html>", {
          headers: { "Content-Type": "text/html; charset=utf-8", Vary: "Accept-Encoding" },
        });
      },
    },
  };

  const stableHtml = await routeHostedRequest(new Request("https://music.aurral.org/"), env);
  assert.equal(await stableHtml.text(), "<html>stable</html>");
  assert.equal(stableHtml.headers.get("Vary"), "Cookie");
  assert.equal(stableHtml.headers.get("Cache-Control"), "no-store");

  const nightlyHtml = await routeHostedRequest(
    new Request("https://music.aurral.org/connect", {
      headers: { Cookie: `${HOSTED_CHANNEL_COOKIE}=nightly` },
    }),
    env,
  );
  assert.equal(await nightlyHtml.text(), "<html>nightly</html>");
  assert.equal(nightlyHtml.headers.get("Vary"), "Accept-Encoding, Cookie");
  assert.equal(nightlyHtml.headers.get("Cache-Control"), "no-store");

  const asset = await routeHostedRequest(
    new Request("https://music.aurral.org/assets/index-abc123.js"),
    env,
  );
  assert.equal(asset.headers.get("Cache-Control"), "public, immutable");
  assert.equal(asset.headers.get("Vary"), null);
  assert.deepEqual(calls, ["stable:/", "nightly:/connect", "stable:/assets/index-abc123.js"]);
});

test("switchHostedChannelIfNeeded switches once, guards reload loops, and resets after matching", () => {
  const session = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => session.get(key) ?? null,
    setItem: (key: string, value: string) => session.set(key, value),
    removeItem: (key: string) => session.delete(key),
  });

  const cookies: string[] = [];
  let reloads = 0;
  const opts = (current: "stable" | "nightly") => ({
    current,
    setCookie: (channel: string) => cookies.push(channel),
    reload: () => {
      reloads += 1;
    },
  });

  assert.equal(switchHostedChannelIfNeeded("1.19.0-nightly.20261208.1", opts("stable")), true);
  assert.deepEqual(cookies, ["nightly"]);
  assert.equal(reloads, 1);

  assert.equal(switchHostedChannelIfNeeded("1.19.0-nightly.20261208.1", opts("stable")), false);
  assert.equal(reloads, 1);

  assert.equal(switchHostedChannelIfNeeded("1.19.0-nightly.20261208.1", opts("nightly")), false);
  assert.equal(switchHostedChannelIfNeeded("1.18.4", opts("nightly")), true);
  assert.deepEqual(cookies, ["nightly", "stable"]);
  assert.equal(reloads, 2);
});
