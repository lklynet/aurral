import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";

import bcrypt from "bcrypt";
import { Hono } from "hono";
import type { AppEnv } from "../../backend/middleware/requestUser.ts";

import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { userOps, dbOps },
  { createSession },
  auth,
  authMethods,
  guards,
  { hashPassword },
  { encryptWithKey },
  { default: subsonic },
  { default: authRoutes },
  { default: hubLinkRoutes },
  { SHARE_ORIGIN },
] = await setupIsolatedBackend(
  "recent-auth",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/config/session-helpers.ts"),
  () => import("../../backend/services/auth.ts"),
  () => import("../../backend/services/authMethods.ts"),
  () => import("../../backend/middleware/guards.ts"),
  () => import("../../backend/services/passwordHash.ts"),
  () => import("../../backend/config/encryption.ts"),
  () => import("../../backend/routes/subsonic.ts"),
  () => import("../../backend/routes/auth.ts"),
  () => import("../../backend/routes/hubLink.ts"),
  () => import("../../backend/services/shareLinks/store.ts"),
);

const reauthApp = new Hono<AppEnv>()
  .use(guards.authenticate)
  .route("/api", authRoutes)
  .route("/api", hubLinkRoutes);

beforeEach(() => resetDatabase(db));
afterAll(() => cleanupIsolatedState(isolatedState));

async function subsonicPing(
  params: { u: string; t: string; s: string } | { u: string; p: string },
) {
  const query = new URLSearchParams({ v: "1.16.1", c: "auth-test", f: "json", ...params });
  const response = await subsonic.request(`/rest/ping.view?${query}`);
  return (await response.json())["subsonic-response"];
}

const subsonicToken = (password: string | null | undefined, salt: string) =>
  crypto.createHash("md5").update(`${password}${salt}`).digest("hex");

function watchPasswordHashing(t: import("vite-plus/test").TestContext) {
  const scrypt = vi.spyOn(crypto, "scryptSync");
  syncBuiltinESMExports();
  t.onTestFinished(() => {
    scrypt.mockRestore();
    syncBuiltinESMExports();
  });
  return scrypt;
}

test("recent authentication requires a valid bearer session", () => {
  const user = userOps.createUser("recent-user", bcrypt.hashSync("password123", 4));
  assert.ok(user != null);
  const session = createSession(user.id);

  assert.equal(auth.isRecentlyAuthenticated(undefined), false);
  assert.equal(auth.isRecentlyAuthenticated(`Bearer ${session.token}`), true);
  const paired = createSession(user.id, null, null, { reauthenticated: false });
  assert.equal(auth.isRecentlyAuthenticated(`Bearer ${paired.token}`), false);
});

test("stream requests need sign-in once an account exists, even without a stored single password", () => {
  const anonymous = { headers: {}, ip: "203.0.113.9" };
  assert.equal(auth.isAuthRequiredByConfig(), false);

  dbOps.updateSettings({ onboardingComplete: true });
  const user = userOps.createUser("stream-owner", bcrypt.hashSync("password123", 4), "admin");
  assert.ok(user != null);
  assert.equal(auth.isAuthRequiredByConfig(), true);
  assert.equal(auth.resolveTokenUser(anonymous), null);

  const session = createSession(user.id);
  assert.equal(
    auth.resolveTokenUser({ ...anonymous, query: { token: session.token } })?.id,
    user.id,
  );
});

test("password and Subsonic authentication reject inactive users", () => {
  const password = "password123";
  const user = userOps.createUser(
    "inactive-user",
    bcrypt.hashSync(password, 4),
    "user",
    null,
    true,
    false,
    password,
  );
  assert.ok(user != null);
  userOps.updateUser(user.id, { status: "suspended" });

  assert.equal(userOps.getUserCredentialsByUsername("inactive-user"), null);
  assert.equal(auth.resolveUser("inactive-user", password), null);
  const salt = "test-salt";
  const token = crypto.createHash("md5").update(`${password}${salt}`).digest("hex");
  assert.equal(auth.resolveSubsonicTokenUser("inactive-user", token, salt), null);
});

test("Subsonic requests reuse the stored password instead of hashing it on every call", async (t) => {
  const user = userOps.createUser("listener", hashPassword("listener-password"));
  assert.ok(user != null);
  const salt = "listener-salt";
  const scrypt = watchPasswordHashing(t);

  assert.equal((await subsonicPing({ u: "listener", p: "listener-password" })).status, "ok");
  assert.equal(scrypt.mock.calls.length, 1);

  assert.equal(
    (await subsonicPing({ u: "listener", t: subsonicToken("listener-password", salt), s: salt }))
      .status,
    "ok",
  );
  assert.equal((await subsonicPing({ u: "listener", p: "listener-password" })).status, "ok");
  assert.equal(
    (
      await subsonicPing({
        u: "listener",
        p: `enc:${Buffer.from("listener-password").toString("hex")}`,
      })
    ).status,
    "ok",
  );
  assert.equal(scrypt.mock.calls.length, 1);

  assert.equal((await subsonicPing({ u: "listener", p: "listener-passwore" })).error.code, 40);
  assert.equal((await subsonicPing({ u: "listener", p: "wrong" })).error.code, 40);
  assert.equal(
    (await subsonicPing({ u: "listener", t: subsonicToken("wrong", salt), s: salt })).error.code,
    41,
  );

  userOps.updateUser(user.id, { status: "disabled" });
  assert.equal(
    (await subsonicPing({ u: "listener", t: subsonicToken("listener-password", salt), s: salt }))
      .error.code,
    41,
  );
  assert.equal((await subsonicPing({ u: "listener", p: "listener-password" })).error.code, 40);
});

test("Subsonic stops accepting a password once the account password hash changes", async () => {
  const user = userOps.createUser(
    "rotator",
    hashPassword("old-password"),
    "user",
    null,
    true,
    false,
    "old-password",
  );
  assert.ok(user != null);
  const salt = "rotator-salt";
  assert.equal(
    (await subsonicPing({ u: "rotator", t: subsonicToken("old-password", salt), s: salt })).status,
    "ok",
  );

  userOps.updateUser(user.id, { passwordHash: hashPassword("new-password") });

  assert.equal(
    (await subsonicPing({ u: "rotator", t: subsonicToken("old-password", salt), s: salt })).error
      .code,
    41,
  );
  assert.equal((await subsonicPing({ u: "rotator", p: "old-password" })).error.code, 40);
  assert.equal((await subsonicPing({ u: "rotator", p: "new-password" })).status, "ok");
  assert.equal(
    (await subsonicPing({ u: "rotator", t: subsonicToken("new-password", salt), s: salt })).status,
    "ok",
  );
});

test("Subsonic never accepts a stored password it cannot decrypt", async () => {
  const user = userOps.createUser("restored", hashPassword("restored-password"));
  assert.ok(user != null);
  const unreadable = encryptWithKey("restored-password", crypto.randomBytes(32));
  assert.ok(unreadable);
  db.prepare("UPDATE users SET subsonic_password = ? WHERE id = ?").run(unreadable, user.id);
  const salt = "restored-salt";

  assert.equal((await subsonicPing({ u: "restored", p: unreadable })).error.code, 40);
  assert.equal(
    (await subsonicPing({ u: "restored", t: subsonicToken(unreadable, salt), s: salt })).error.code,
    41,
  );
  assert.equal((await subsonicPing({ u: "restored", p: "restored-password" })).status, "ok");
  assert.equal(
    (await subsonicPing({ u: "restored", t: subsonicToken("restored-password", salt), s: salt }))
      .status,
    "ok",
  );
});

test("Basic authentication cannot restore legacy admin access for an inactive database user", () => {
  const password = "legacy-password";
  dbOps.updateSettings({
    onboardingComplete: true,
    integrations: {
      general: { authUser: "configured-admin", authPassword: password },
    },
  });
  const user = userOps.createUser("configured-admin", bcrypt.hashSync(password, 4), "admin");
  assert.ok(user != null);
  userOps.updateUser(user.id, { status: "suspended" });
  const basic = Buffer.from(`configured-admin:${password}`).toString("base64");

  assert.equal(auth.resolveRequestUser({ headers: { authorization: `Basic ${basic}` } }), null);
});

test("trusted-local bypass rejects an inactive sole administrator", () => {
  const user = userOps.createUser("local-admin", bcrypt.hashSync("password123", 4), "admin");
  assert.ok(user != null);
  userOps.updateUser(user.id, { status: "disabled" });
  dbOps.updateSettings({
    onboardingComplete: true,
    security: { localNetworkBypass: { enabled: true } },
  });
  const req = {
    ip: "127.0.0.1",
    headers: {},
    socket: { remoteAddress: "127.0.0.1" },
    connection: { remoteAddress: "127.0.0.1" },
  };

  assert.equal(auth.resolveLocalNetworkBypassUser(req), null);
});

test("trusted-local bypass accepts only direct, same-site requests from the server's private subnet", (t) => {
  userOps.createUser("lan-admin", bcrypt.hashSync("password123", 4), "admin");
  dbOps.updateSettings({
    onboardingComplete: true,
    security: { localNetworkBypass: { enabled: true } },
  });
  vi.spyOn(os, "networkInterfaces").mockImplementation(() => ({
    lo: [
      {
        address: "127.0.0.1",
        netmask: "255.0.0.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal: true,
        cidr: "127.0.0.1/8",
      },
    ],
    eth0: [
      {
        address: "192.168.4.115",
        netmask: "255.255.255.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal: false,
        cidr: "192.168.4.115/24",
      },
    ],
    eth1: [
      {
        address: "192.168.4.116",
        netmask: "255.255.255.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal: false,
        cidr: "192.168.4.116/24",
      },
    ],
  }));
  const readFileSync = fs.readFileSync;
  vi.spyOn(fs, "readFileSync").mockImplementation((file, options) =>
    file === "/proc/net/route"
      ? "Iface\tDestination\tGateway\neth0\t00000000\t0104A8C0\neth0\t0004A8C0\t00000000\n"
      : readFileSync(file, options),
  );
  syncBuiltinESMExports();
  t.onTestFinished(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });
  const from = (address: string, headers: Record<string, string> = {}) => ({
    ip: address,
    headers,
    socket: { remoteAddress: address },
    connection: { remoteAddress: address },
  });

  assert.equal(auth.resolveLocalNetworkBypassUser(from("192.168.4.20"))?.username, "lan-admin");
  assert.equal(
    auth.resolveLocalNetworkBypassUser(from("::ffff:192.168.4.20"))?.username,
    "lan-admin",
  );
  assert.equal(auth.resolveLocalNetworkBypassUser(from("127.0.0.1"))?.username, "lan-admin");
  assert.equal(auth.resolveLocalNetworkBypassUser(from("192.168.5.20")), null);
  assert.equal(auth.resolveLocalNetworkBypassUser(from("8.8.8.8")), null);
  assert.equal(auth.resolveLocalNetworkBypassUser(from("192.168.4.1")), null);
  for (const [header, value] of [
    ["x-forwarded-for", "127.0.0.1"],
    ["x-forwarded-for", "192.168.4.20"],
    ["forwarded", "for=127.0.0.1"],
    ["x-forwarded-host", "aurral.tailnet.ts.net"],
    ["x-real-ip", "127.0.0.1"],
    ["cf-connecting-ip", "198.51.100.7"],
  ] as const) {
    assert.equal(auth.resolveLocalNetworkBypassUser(from("127.0.0.1", { [header]: value })), null);
    assert.equal(
      auth.resolveLocalNetworkBypassUser(from("192.168.4.20", { [header]: value })),
      null,
    );
    assert.equal(auth.resolveLocalNetworkBypassUser(from("8.8.8.8", { [header]: value })), null);
  }
  const fromPage = (headers: Record<string, string>) =>
    auth.resolveLocalNetworkBypassUser(
      from("192.168.4.20", { host: "192.168.4.115:3001", ...headers }),
    );
  for (const [header, value] of [
    ["sec-fetch-site", "cross-site"],
    ["sec-fetch-site", "same-site"],
    ["origin", "https://elsewhere.example"],
    ["origin", "null"],
  ] as const) {
    assert.equal(fromPage({ [header]: value }), null);
  }
  assert.equal(
    fromPage({ "sec-fetch-site": "same-origin", origin: "http://192.168.4.115:3001" })?.username,
    "lan-admin",
  );
  assert.equal(fromPage({ origin: "http://192.168.4.115:3001" })?.username, "lan-admin");
});

test("reauth_required advertises usable methods and accepts direct hub reauth for the signed-in user", async (t) => {
  dbOps.updateSettings({ onboardingComplete: true });
  const pwUser = userOps.createUser("pw-user", bcrypt.hashSync("password123", 4), "admin");
  const hubUser = userOps.createUser("hub-user", bcrypt.hashSync("unused", 4), "user", null, false);
  assert.ok(pwUser != null && hubUser != null);

  db.prepare(
    "INSERT INTO hub_links (user_id, origin, token, handle, account_id, linked_at, broken, share_listening, allow_sign_in) VALUES (?, ?, ?, ?, ?, ?, 0, 1, 1)",
  ).run(hubUser.id, SHARE_ORIGIN, "hub-token-1", "hubhandle", "acct-hub-1", Date.now());

  assert.deepEqual(authMethods.getReauthMethods(pwUser.id), ["password"]);
  assert.deepEqual(authMethods.getReauthMethods(hubUser.id), ["hub"]);

  const staleSession = createSession(hubUser.id, null, null, { reauthenticated: false });
  const guardedRes = await reauthApp.request("/api/hub-link/sign-in", {
    method: "PUT",
    headers: {
      authorization: `Bearer ${staleSession.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ allowSignIn: true }),
  });
  assert.equal(guardedRes.status, 401);
  const guardedBody = (await guardedRes.json()) as { error: string; methods: string[] };
  assert.equal(guardedBody.error, "reauth_required");
  assert.deepEqual(guardedBody.methods, ["hub"]);

  let exchangeAccountId = "acct-hub-1";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/v1/sign-in")) {
      return new Response(
        JSON.stringify({ requestId: "req-reauth-1", expiresAt: Date.now() + 60_000 }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/v1/sign-in/exchange")) {
      return new Response(JSON.stringify({ accountId: exchangeAccountId, handle: "hubhandle" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/v1/link")) {
      return new Response(
        JSON.stringify({ status: "linked", handle: "hubhandle", accountId: exchangeAccountId }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(null, { status: 404 });
  };
  t.onTestFinished(() => {
    globalThis.fetch = originalFetch;
  });

  const startRes = await reauthApp.request("/api/auth/hub/direct/start", {
    method: "POST",
    headers: { host: "127.0.0.1:2875" },
  });
  assert.equal(startRes.status, 200);
  const started = (await startRes.json()) as { state: string; verifier: string };

  const reauthRes = await reauthApp.request("/api/auth/reauth", {
    method: "POST",
    headers: {
      authorization: `Bearer ${staleSession.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      hub: { code: "hub-code-1", state: started.state, verifier: started.verifier },
    }),
  });
  assert.equal(reauthRes.status, 200);
  assert.equal(auth.isRecentlyAuthenticated(`Bearer ${staleSession.token}`), true);

  const otherStale = createSession(pwUser.id, null, null, { reauthenticated: false });
  const start2 = (await (
    await reauthApp.request("/api/auth/hub/direct/start", {
      method: "POST",
      headers: { host: "127.0.0.1:2875" },
    })
  ).json()) as { state: string; verifier: string };
  exchangeAccountId = "acct-hub-1";
  const mismatchRes = await reauthApp.request("/api/auth/reauth", {
    method: "POST",
    headers: {
      authorization: `Bearer ${otherStale.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      hub: { code: "hub-code-2", state: start2.state, verifier: start2.verifier },
    }),
  });
  assert.equal(mismatchRes.status, 403);
  assert.equal(((await mismatchRes.json()) as { error: string }).error, "account_mismatch");
  assert.equal(auth.isRecentlyAuthenticated(`Bearer ${otherStale.token}`), false);
});
