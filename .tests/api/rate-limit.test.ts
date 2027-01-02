import assert from "node:assert/strict";
import { Hono } from "hono";
import { afterEach, beforeEach, test, vi } from "vite-plus/test";
import { rateLimit } from "../../backend/middleware/rateLimit.ts";
import type { AppEnv } from "../../backend/middleware/requestUser.ts";
import { testUser } from "../helpers/userFixtures.ts";

beforeEach(() => vi.useFakeTimers({ toFake: ["Date", "setInterval"] }));
afterEach(() => vi.useRealTimers());

function signIn() {
  const app = new Hono<AppEnv>()
    .use(async (c, next) => {
      c.set("clientIp", c.req.header("x-client-ip") ?? "203.0.113.9");
      await next();
    })
    .use(rateLimit({ windowMs: 60_000, limit: 2, skipSuccessfulRequests: true }))
    .post("/login", (c) => c.body(null, c.req.query("ok") ? 200 : 401));
  return (ok: boolean, clientIp?: string) =>
    app.request(`/login${ok ? "?ok=1" : ""}`, {
      method: "POST",
      headers: clientIp ? { "x-client-ip": clientIp } : {},
    });
}

test("failed sign-ins are limited per client for one window, and successful ones are free", async () => {
  const attempt = signIn();
  for (let i = 0; i < 3; i++) assert.equal((await attempt(true)).status, 200);
  assert.equal((await attempt(false)).status, 401);
  assert.equal((await attempt(false)).status, 401);

  const limited = await attempt(false);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
  assert.equal((await attempt(false, "198.51.100.1")).status, 401);

  vi.advanceTimersByTime(60_000);
  assert.equal((await attempt(false)).status, 401);
});

test("IPv6 clients in one /56 share a limit, and IPv4-mapped addresses count as IPv4", async () => {
  const attempt = signIn();
  assert.equal((await attempt(false, "2001:db8:0:1::1")).status, 401);
  assert.equal((await attempt(false, "2001:db8:0:2::1")).status, 401);
  assert.equal((await attempt(false, "2001:db8:0:3::5")).status, 429);
  assert.equal((await attempt(false, "2001:db8:0:100::1")).status, 401);

  assert.equal((await attempt(false, "::ffff:192.0.2.4")).status, 401);
  assert.equal((await attempt(false, "192.0.2.4")).status, 401);
  assert.equal((await attempt(false, "192.0.2.4")).status, 429);
});

test("signed-in requests count against their account, and every other request against the client address", async () => {
  const app = new Hono<AppEnv>()
    .use(async (c, next) => {
      c.set("clientIp", "203.0.113.9");
      await next();
    })
    .use(rateLimit({ windowMs: 60_000, limit: 2, scope: "anonymous" }))
    .use(async (c, next) => {
      const account = c.req.header("x-account");
      if (account) c.set("user", testUser(Number(account)));
      if (c.req.header("x-bypass")) c.set("localBypass", true);
      await next();
    })
    .use(rateLimit({ windowMs: 60_000, limit: 2, scope: "account" }))
    .get("/", (c) => c.body(null, 200));
  const send = (account?: number, bypass = false) =>
    app.request("/", {
      headers: {
        ...(account !== undefined && { "x-account": String(account) }),
        ...(bypass && { "x-bypass": "1" }),
      },
    });

  for (const account of [1, 2, 3]) {
    assert.equal((await send(account)).status, 200);
    assert.equal((await send(account)).status, 200);
  }
  const limited = await send(1);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
  assert.equal((await send(4)).status, 200);

  assert.equal((await send(5, true)).status, 200);
  assert.equal((await send(0)).status, 200);
  assert.equal((await send()).status, 429);

  vi.advanceTimersByTime(60_000);
  assert.equal((await send(1)).status, 200);
});

test("a client over the limit is reported once per window, even when an earlier request then succeeds", async () => {
  const reported: string[] = [];
  const pending = Promise.withResolvers<void>();
  const app = new Hono<AppEnv>()
    .use(async (c, next) => {
      c.set("clientIp", "203.0.113.9");
      await next();
    })
    .use(
      rateLimit({
        windowMs: 60_000,
        limit: 1,
        skipSuccessfulRequests: true,
        onLimit: (c) => reported.push(c.req.path),
      }),
    )
    .post("/slow", async (c) => {
      await pending.promise;
      return c.body(null, 200);
    })
    .post("/login", (c) => c.body(null, 401));
  const attempt = async () => (await app.request("/login", { method: "POST" })).status;

  const slow = app.request("/slow", { method: "POST" });
  assert.equal(await attempt(), 429);
  pending.resolve();
  assert.equal((await slow).status, 200);
  assert.equal(await attempt(), 429);
  assert.deepEqual(reported, ["/login"]);

  vi.advanceTimersByTime(60_000);
  assert.equal(await attempt(), 401);
  assert.equal(await attempt(), 429);
  assert.equal(reported.length, 2);
});
