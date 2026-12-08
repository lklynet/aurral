import { requireFixture } from "../playlists/fixtures.ts";
import { hashPassword } from "../../backend/services/passwordHash.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { createHash, createSign, generateKeyPairSync } from "node:crypto";
import * as v from "valibot";

import {
  createMockHttpServer,
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  dbHelpers,
  authModule,
  sessionModule,
  oidcModule,
  { api },
  { default: sso },
  { default: subsonic },
] = await setupIsolatedBackend(
  "oidc-auth",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/auth.ts"),
  () => import("../../backend/config/session-helpers.ts"),
  () => import("../../backend/services/oidcAuth.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/routes/sso.ts"),
  () => import("../../backend/routes/subsonic.ts"),
);

const { dbOps, userOps, userIdentityOps } = dbHelpers;
const { ensureExternalUser, isAuthRequiredByConfig, isOidcAuthEnabled } = authModule;
const { getSessionByToken } = sessionModule;
const {
  exchangeOidcCallback,
  isOidcEnabled,
  resolveOidcUsername,
  resolveOidcRole,
  getOidcBootstrapInfo,
  handleOidcCallback,
  startOidcLogin,
} = oidcModule;

const completeOnboarding = () => dbOps.updateSettings({ onboardingComplete: true });

const exchangeRequest = ({
  headers = {},
  ip = null,
}: {
  headers?: { cookie?: string; "user-agent"?: string };
  ip?: string | null;
}) => ({ cookie: headers.cookie, ip, userAgent: headers["user-agent"] ?? null });

async function startLogin(options?: Parameters<typeof startOidcLogin>[0]) {
  const login = await startOidcLogin(options);
  assert.ok(login, "OIDC must be enabled");
  return {
    redirect: new URL(login.authUrl),
    cookie: requireFixture(login.cookie.split(";", 1)[0]),
  };
}

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const oidcKey = {
  ...publicKey.export({ format: "jwk" }),
  kid: "test-key",
  use: "sig",
  alg: "RS256",
};

const createIdToken = (
  issuer: string,
  nonce: string | null,
  claimOverrides: Record<string, unknown> = {},
) => {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "RS256", kid: oidcKey.kid, typ: "JWT" });
  const payload = encode({
    iss: issuer,
    aud: "aurral",
    sub: "oidc-subject",
    preferred_username: "callback-user",
    nonce,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 300,
    ...claimOverrides,
  });
  const input = `${header}.${payload}`;
  const signature = createSign("RSA-SHA256").update(input).sign(privateKey).toString("base64url");
  return `${input}.${signature}`;
};

function resetOidcEnv() {
  delete process.env.OIDC_ENABLED;
  delete process.env.OIDC_ISSUER;
  delete process.env.OIDC_CLIENT_ID;
  delete process.env.OIDC_CLIENT_SECRET;
  delete process.env.OIDC_REDIRECT_URI;
  delete process.env.OIDC_SCOPES;
  delete process.env.OIDC_USERNAME_CLAIM;
  delete process.env.OIDC_DEFAULT_ROLE;
  delete process.env.OIDC_ADMIN_USERS;
  delete process.env.OIDC_GROUPS_CLAIM;
  delete process.env.OIDC_ADMIN_GROUPS;
  delete process.env.OIDC_ALLOWED_GROUPS;
  delete process.env.OIDC_LOGOUT_URL;
  delete process.env.OIDC_ONLY;
  delete process.env.OIDC_TOKEN_ENDPOINT_AUTH_METHOD;
  delete process.env.AUTH_PROXY_ENABLED;
  delete process.env.AUTH_PROXY_HEADER;
}

function enableOidcEnv(overrides: NodeJS.ProcessEnv = {}) {
  process.env.OIDC_ENABLED = "true";
  process.env.OIDC_ISSUER = "https://auth.example.com/application/o/aurral/";
  process.env.OIDC_CLIENT_ID = "aurral";
  process.env.OIDC_CLIENT_SECRET = "secret";
  process.env.OIDC_REDIRECT_URI = "https://aurral.example.com/sso/callback";
  Object.assign(process.env, overrides);
}

async function createPendingOidcLogin(
  options: {
    idTokenClaims?: Record<string, unknown>;
    claimOverrides?: Record<string, unknown>;
    userInfo?: Record<string, unknown>;
    userInfoError?: boolean;
    envOverrides?: NodeJS.ProcessEnv;
    start?: () => Promise<{ redirect: URL; cookie: string }>;
  } = {},
) {
  let issuer: string;
  let nonce: string | null;
  const idTokenClaims = options.idTokenClaims || options.claimOverrides || {};
  const userInfo = options.userInfo || null;
  const userInfoError = options.userInfoError === true;
  const capturedTokenRequest: { authorizationHeader?: string | null; body?: string } = {};
  const discoveryServer = await createMockHttpServer((request, response) => {
    if (request.url === "/jwks") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ keys: [oidcKey] }));
      return;
    }
    if (request.method === "POST" && request.url === "/token") {
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        capturedTokenRequest.authorizationHeader = request.headers.authorization || null;
        capturedTokenRequest.body = body;
        response.end(
          JSON.stringify({
            access_token: "access-token",
            token_type: "Bearer",
            id_token: createIdToken(issuer, nonce, idTokenClaims),
          }),
        );
      });
      return;
    }
    if (request.url === "/userinfo") {
      response.writeHead(userInfoError ? 500 : 200, { "content-type": "application/json" });
      response.end(JSON.stringify(userInfoError ? { error: "userinfo_unavailable" } : userInfo));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        issuer,
        authorization_endpoint: `${issuer}authorize`,
        token_endpoint: `${issuer}token`,
        ...(userInfo && { userinfo_endpoint: `${issuer}userinfo` }),
        jwks_uri: `${issuer}jwks`,
      }),
    );
  });
  issuer = `${discoveryServer.url}/`;
  enableOidcEnv({
    OIDC_ISSUER: issuer,
    OIDC_REDIRECT_URI: `${issuer}callback`,
    ...(options.envOverrides || {}),
  });

  const { redirect, cookie } = await (options.start ?? startLogin)();
  const state = redirect.searchParams.get("state");
  assert.ok(state);
  nonce = redirect.searchParams.get("nonce");
  assert.ok(state, "OIDC login redirect must include state");
  assert.ok(cookie, "OIDC login must set a transaction cookie");
  return {
    state,
    nonce,
    cookie,
    close: discoveryServer.close,
    capturedTokenRequest,
  };
}

async function completeOidcLogin(pending: { state: string; cookie: string }) {
  const callback = await handleOidcCallback(
    { state: pending.state, code: "authorization-code" },
    pending.cookie,
  );
  return exchangeOidcCallback(
    callback.code,
    exchangeRequest({
      headers: { cookie: pending.cookie, "user-agent": "test-agent" },
      ip: "127.0.0.1",
    }),
  );
}

beforeEach(() => {
  resetDatabase(db);
  resetOidcEnv();
  dbOps.updateSettings({ onboardingComplete: false });
});

afterAll(async () => {
  resetOidcEnv();
  await cleanupIsolatedState(isolatedState);
});

test("OIDC username prefers configured claim then email", () => {
  assert.equal(
    resolveOidcUsername({ preferred_username: "Alice", email: "alice@example.com" }),
    "alice",
  );
  assert.equal(resolveOidcUsername({ email: "Alice@example.com" }), "alice@example.com");

  process.env.OIDC_USERNAME_CLAIM = "nickname";
  assert.equal(resolveOidcUsername({ nickname: "Bob", email: "bob@example.com" }), "bob");
  assert.equal(resolveOidcUsername({}), "");
});

test("OIDC role mapping uses admin users and groups claim", () => {
  assert.equal(resolveOidcRole("carol", {}), "user");

  process.env.OIDC_ADMIN_USERS = "carol";
  assert.equal(resolveOidcRole("carol", {}), "admin");

  delete process.env.OIDC_ADMIN_USERS;
  process.env.OIDC_GROUPS_CLAIM = "groups";
  process.env.OIDC_ADMIN_GROUPS = "aurral-admins";
  assert.equal(resolveOidcRole("dave", { groups: ["users", "aurral-admins"] }), "admin");
  assert.equal(resolveOidcRole("erin", { groups: "users,aurral-admins" }), "admin");
  assert.equal(resolveOidcRole("frank", { groups: ["users"] }), "user");
  assert.equal(resolveOidcRole("gina", { groups: ["admin"] }), "user");

  process.env.OIDC_DEFAULT_ROLE = "admin";
  assert.equal(resolveOidcRole("hank", { groups: ["users"] }), "admin");
});

test("ensureExternalUser JIT-creates and re-syncs role", () => {
  const created = ensureExternalUser("oidc-user", "user");
  assert.ok(created);
  assert.equal(created.username, "oidc-user");
  assert.equal(created.role, "user");
  assert.equal(userOps.getAllUsers().length, 1);

  const promoted = ensureExternalUser("oidc-user", "admin");
  assert.ok(promoted != null);
  assert.equal(promoted.id, created.id);
  assert.equal(promoted.role, "admin");
  assert.equal(userOps.getUserByUsername("oidc-user")?.role, "admin");
  assert.equal(userOps.getAllUsers().length, 1);
});

test("OIDC enablement requires full config and marks auth required after onboarding", () => {
  process.env.OIDC_ENABLED = "true";
  assert.equal(isOidcEnabled(), false);
  assert.equal(getOidcBootstrapInfo().oidcEnabled, false);

  enableOidcEnv();
  assert.equal(isOidcEnabled(), true);
  assert.equal(isOidcAuthEnabled(), true);
  assert.equal(getOidcBootstrapInfo().oidcEnabled, true);

  assert.equal(isAuthRequiredByConfig(), false);
  completeOnboarding();
  assert.equal(isAuthRequiredByConfig(), true);
});

test("OIDC bootstrap exposes logout URL when configured", () => {
  enableOidcEnv({ OIDC_LOGOUT_URL: "https://auth.example.com/logout" });
  assert.deepEqual(getOidcBootstrapInfo(), {
    oidcEnabled: true,
    oidcLogoutUrl: "https://auth.example.com/logout",
    oidcOnly: false,
  });
});

test("OIDC_ONLY refuses password sign-in only while OIDC is fully configured", async () => {
  userOps.createUser("alice", hashPassword("password123"), "user", null);
  const app = signedInAs(undefined).route("/", api);
  const signIn = () =>
    app.request("/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "alice", password: "password123" }),
    });
  const basic = {
    headers: { authorization: `Basic ${Buffer.from("alice:password123").toString("base64")}` },
  };
  const basicUser = () => authModule.resolveRequestUser(basic)?.username;
  const subsonicPing = async () => {
    const query = new URLSearchParams({
      u: "alice",
      p: "password123",
      v: "1.16.1",
      c: "test",
      f: "json",
    });
    const response = await subsonic.request(`/rest/ping.view?${query}`);
    const pong = v.object({ "subsonic-response": v.object({ status: v.string() }) });
    return v.parse(pong, await response.json())["subsonic-response"].status;
  };

  enableOidcEnv({ OIDC_ONLY: "true" });
  const refused = await signIn();
  assert.equal(refused.status, 403);
  const body: unknown = await refused.json();
  assert.deepEqual(body, {
    error: "password_sign_in_disabled",
    message: "Password sign-in is turned off. Sign in with SSO.",
  });
  assert.equal(getOidcBootstrapInfo().oidcOnly, true);
  assert.equal(basicUser(), undefined);
  assert.equal(authModule.resolveTokenUser(basic), null);
  assert.equal(await subsonicPing(), "ok");

  resetOidcEnv();
  process.env.OIDC_ENABLED = "true";
  process.env.OIDC_ONLY = "true";
  assert.equal((await signIn()).status, 200);
  assert.equal(getOidcBootstrapInfo().oidcOnly, false);

  resetOidcEnv();
  enableOidcEnv();
  assert.equal((await signIn()).status, 200);
  assert.equal(basicUser(), "alice");
});

test("OIDC callback issues a cookie-bound one-time session exchange", async () => {
  const pending = await createPendingOidcLogin();

  try {
    const callback = await handleOidcCallback(
      { state: pending.state, code: "authorization-code" },
      pending.cookie,
    );
    assert.ok(callback.code);
    assert.equal(
      db.prepare<[], { count: number }>("SELECT COUNT(*) AS count FROM sessions").get()?.count,
      0,
    );

    assert.throws(
      () =>
        exchangeOidcCallback(
          callback.code,
          exchangeRequest({
            headers: { cookie: "aurral_oidc_transaction=wrong" },
          }),
        ),
      { status: 400, message: "OIDC login session expired" },
    );
    assert.throws(() => exchangeOidcCallback(callback.code, exchangeRequest({}), "a".repeat(43)), {
      status: 400,
      message: "OIDC login session expired",
    });
    assert.equal(
      db.prepare<[], { count: number }>("SELECT COUNT(*) AS count FROM sessions").get()?.count,
      0,
    );

    const session = exchangeOidcCallback(
      callback.code,
      exchangeRequest({
        headers: { cookie: pending.cookie, "user-agent": "test-agent" },
        ip: "127.0.0.1",
      }),
    );
    assert.ok(session.token);
    assert.equal(getSessionByToken(session.token)?.user?.username, "callback-user");
    assert.throws(
      () =>
        exchangeOidcCallback(
          callback.code,
          exchangeRequest({ headers: { cookie: pending.cookie } }),
        ),
      { status: 400, message: "OIDC login session expired" },
    );
  } finally {
    await pending.close();
  }
});

test("OIDC routes keep the transaction cookie Secure over HTTPS and clear it after the exchange", async () => {
  const pending = await createPendingOidcLogin();
  const app = signedInAs(undefined)
    .use(async (c, next) => {
      c.set("protocol", "https");
      await next();
    })
    .route("/", api);

  try {
    const start = await app.request("/auth/oidc/login");
    assert.equal(start.status, 302);
    assert.match(String(start.headers.get("location")), /\/authorize\?/);
    assert.match(
      String(start.headers.get("set-cookie")),
      /^aurral_oidc_transaction=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Secure$/,
    );

    const callback = await handleOidcCallback(
      { state: pending.state, code: "authorization-code" },
      pending.cookie,
    );
    const exchange = await app.request("/auth/oidc/exchange", {
      method: "POST",
      headers: { cookie: pending.cookie, "content-type": "application/json" },
      body: JSON.stringify({ code: callback.code }),
    });
    assert.equal(exchange.status, 200);
    assert.ok((await exchange.json()).token);
    assert.equal(
      exchange.headers.get("set-cookie"),
      "aurral_oidc_transaction=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0",
    );
  } finally {
    await pending.close();
  }
});

test("an app's OIDC login returns to the app and trades its code with the PKCE verifier, not the cookie", async () => {
  const verifier = "app-verifier-".padEnd(43, "x");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const app = signedInAs(undefined).route("/", api).route("/", sso);
  const startApp = async () => {
    const start = await app.request(
      `/auth/oidc/login?app_redirect=aurralpocket://sso&code_challenge=${challenge}`,
    );
    assert.equal(start.status, 302);
    return {
      redirect: new URL(String(start.headers.get("location"))),
      cookie: requireFixture(String(start.headers.get("set-cookie")).split(";", 1)[0]),
    };
  };
  const pending = await createPendingOidcLogin({ start: startApp });
  const exchange = (body: Record<string, string>, cookie?: string) =>
    app.request("/auth/oidc/exchange", {
      method: "POST",
      headers: { "content-type": "application/json", ...(cookie && { cookie }) },
      body: JSON.stringify(body),
    });

  try {
    for (const query of [
      `app_redirect=https://evil.example/sso&code_challenge=${challenge}`,
      `app_redirect=aurralpocket://sso/&code_challenge=${challenge}`,
      `app_redirect=http://127.0.0.1:4321/wrong&code_challenge=${challenge}`,
      `app_redirect=http://127.0.0.1/api/auth/oidc/callback&code_challenge=${challenge}`,
      `app_redirect=http://localhost:4321/api/auth/oidc/callback&code_challenge=${challenge}`,
      `app_redirect=http://127.0.0.1:4321/api/auth/oidc/callback?foo=1&code_challenge=${challenge}`,
      "app_redirect=aurralpocket://sso",
      "app_redirect=aurralpocket://sso&code_challenge=short",
      `code_challenge=${challenge}`,
    ]) {
      assert.equal((await app.request(`/auth/oidc/login?${query}`)).status, 400, query);
    }

    const callback = await app.request(
      `/sso/callback?state=${pending.state}&code=authorization-code`,
      { headers: { cookie: pending.cookie } },
    );
    const location = String(callback.headers.get("location"));
    assert.match(location, /^aurralpocket:\/\/sso#code=/);
    const code = requireFixture(new URLSearchParams(location.split("#")[1]).get("code"));

    assert.equal((await exchange({ code }, pending.cookie)).status, 400);
    assert.equal((await exchange({ code, code_verifier: "x".repeat(43) })).status, 400);
    const signedIn = await exchange({ code, code_verifier: verifier });
    assert.equal(signedIn.status, 200);
    const { token } = v.parse(v.object({ token: v.string() }), await signedIn.json());
    assert.equal(getSessionByToken(token)?.user?.username, "callback-user");

    const denied = await startApp();
    const failed = await app.request(
      `/sso/callback?state=${denied.redirect.searchParams.get("state")}&error=access_denied`,
      { headers: { cookie: denied.cookie } },
    );
    assert.match(String(failed.headers.get("location")), /^aurralpocket:\/\/sso#error=/);

    const loopbackRedirect = "http://127.0.0.1:45678/api/auth/oidc/callback";
    const startDesktop = async () => {
      const start = await app.request(
        `/auth/oidc/login?app_redirect=${encodeURIComponent(loopbackRedirect)}&code_challenge=${challenge}`,
      );
      assert.equal(start.status, 302);
      return {
        redirect: new URL(String(start.headers.get("location"))),
        cookie: requireFixture(String(start.headers.get("set-cookie")).split(";", 1)[0]),
      };
    };
    const desktopPending = await createPendingOidcLogin({ start: startDesktop });
    try {
      const desktopCallback = await app.request(
        `/sso/callback?state=${desktopPending.state}&code=authorization-code`,
        { headers: { cookie: desktopPending.cookie } },
      );
      const desktopLocation = new URL(String(desktopCallback.headers.get("location")));
      assert.equal(`${desktopLocation.origin}${desktopLocation.pathname}`, loopbackRedirect);
      assert.equal(desktopLocation.hash, "");
      const desktopCode = requireFixture(desktopLocation.searchParams.get("code"));
      const desktopSignedIn = await exchange({ code: desktopCode, code_verifier: verifier });
      assert.equal(desktopSignedIn.status, 200);
      const { token: desktopToken } = v.parse(
        v.object({ token: v.string() }),
        await desktopSignedIn.json(),
      );
      assert.equal(getSessionByToken(desktopToken)?.user?.username, "callback-user-2");

      const desktopDenied = await startDesktop();
      const desktopFailed = await app.request(
        `/sso/callback?state=${desktopDenied.redirect.searchParams.get("state")}&error=access_denied`,
        { headers: { cookie: desktopDenied.cookie } },
      );
      const desktopErrorLocation = new URL(String(desktopFailed.headers.get("location")));
      assert.equal(
        `${desktopErrorLocation.origin}${desktopErrorLocation.pathname}`,
        loopbackRedirect,
      );
      assert.ok(desktopErrorLocation.searchParams.get("error"));
    } finally {
      await desktopPending.close();
    }
  } finally {
    await pending.close();
  }
});

test("OIDC exchange never leaks passwordHash, for new or returning users", async () => {
  const first = await createPendingOidcLogin();
  try {
    const callback = await handleOidcCallback(
      { state: first.state, code: "authorization-code" },
      first.cookie,
    );
    const session = exchangeOidcCallback(
      callback.code,
      exchangeRequest({
        headers: { cookie: first.cookie, "user-agent": "test-agent" },
        ip: "127.0.0.1",
      }),
    );
    assert.equal(
      Object.hasOwn(session.user ?? {}, "passwordHash"),
      false,
      "newly provisioned user must be sanitized",
    );
  } finally {
    await first.close();
  }

  const second = await createPendingOidcLogin();
  try {
    const callback = await handleOidcCallback(
      { state: second.state, code: "authorization-code" },
      second.cookie,
    );
    const session = exchangeOidcCallback(
      callback.code,
      exchangeRequest({
        headers: { cookie: second.cookie, "user-agent": "test-agent" },
        ip: "127.0.0.1",
      }),
    );
    assert.equal(
      Object.hasOwn(session.user ?? {}, "passwordHash"),
      false,
      "returning user must also be sanitized",
    );
  } finally {
    await second.close();
  }
});

test("OIDC callback combines UserInfo with ID-token claims", async () => {
  process.env.OIDC_GROUPS_CLAIM = "groups";
  process.env.OIDC_ADMIN_GROUPS = "aurral-admins";
  const pending = await createPendingOidcLogin({
    idTokenClaims: { preferred_username: undefined, groups: ["aurral-admins"] },
    userInfo: {
      sub: "oidc-subject",
      preferred_username: "userinfo-user",
      groups: ["regular-users"],
    },
  });

  try {
    const callback = await handleOidcCallback(
      { state: pending.state, code: "authorization-code" },
      pending.cookie,
    );
    assert.ok(callback.user);
    assert.equal(callback.user.username, "userinfo-user");
    assert.ok(callback.user);
    assert.equal(callback.user.role, "admin");
  } finally {
    await pending.close();
  }
});

test("OIDC callback falls back to ID-token claims when UserInfo fails", async () => {
  const pending = await createPendingOidcLogin({
    idTokenClaims: { preferred_username: "id-token-user" },
    userInfo: { sub: "oidc-subject" },
    userInfoError: true,
  });

  try {
    const callback = await handleOidcCallback(
      { state: pending.state, code: "authorization-code" },
      pending.cookie,
    );
    assert.ok(callback.user);
    assert.equal(callback.user.username, "id-token-user");
  } finally {
    await pending.close();
  }
});

test("OIDC groups claim ignores UserInfo-only admin groups", async () => {
  process.env.OIDC_GROUPS_CLAIM = "groups";
  process.env.OIDC_ADMIN_GROUPS = "aurral-admins";
  const pending = await createPendingOidcLogin({
    idTokenClaims: { preferred_username: "id-token-user" },
    userInfo: {
      sub: "oidc-subject",
      preferred_username: "userinfo-user",
      groups: ["aurral-admins"],
    },
  });

  try {
    const callback = await handleOidcCallback(
      { state: pending.state, code: "authorization-code" },
      pending.cookie,
    );
    assert.ok(callback.user);
    assert.equal(callback.user.username, "userinfo-user");
    assert.ok(callback.user);
    assert.equal(callback.user.role, "user");
  } finally {
    await pending.close();
  }
});

test("OIDC callback rejects a user outside the allowed groups without creating an account", async () => {
  process.env.OIDC_GROUPS_CLAIM = "groups";
  process.env.OIDC_ALLOWED_GROUPS = "media";
  const pending = await createPendingOidcLogin({
    idTokenClaims: { preferred_username: "outsider", groups: ["other"] },
    userInfo: { sub: "oidc-subject", groups: ["media"] },
  });

  try {
    await assert.rejects(
      () =>
        handleOidcCallback({ state: pending.state, code: "authorization-code" }, pending.cookie),
      { status: 403 },
    );
    assert.equal(userOps.getUserByUsername("outsider"), null);
  } finally {
    await pending.close();
  }
});

test("OIDC callback rejects an expired state without creating a session", async () => {
  const pending = await createPendingOidcLogin();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now + 11 * 60 * 1000);

  try {
    await assert.rejects(() => handleOidcCallback({ state: pending.state }, pending.cookie), {
      status: 400,
      message: "OIDC login session expired",
    });
    assert.equal(
      db.prepare<[], { count: number }>("SELECT COUNT(*) AS count FROM sessions").get()?.count,
      0,
    );
  } finally {
    clock.mockRestore();
    await pending.close();
  }
});

test("OIDC callback rejects a mismatched state without creating a session", async () => {
  const pending = await createPendingOidcLogin();

  try {
    await assert.rejects(
      () => handleOidcCallback({ state: `${pending.state}-mismatched` }, pending.cookie),
      { status: 400, message: "OIDC login session expired" },
    );
    assert.equal(
      db.prepare<[], { count: number }>("SELECT COUNT(*) AS count FROM sessions").get()?.count,
      0,
    );
  } finally {
    await pending.close();
  }
});

test("OIDC login falls back to the UserInfo endpoint when the ID token omits profile claims", async () => {
  let issuer: string;
  let nonce: string | null;
  const discoveryServer = await createMockHttpServer((request, response) => {
    if (request.url === "/jwks") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ keys: [oidcKey] }));
      return;
    }
    if (request.method === "POST" && request.url === "/token") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          access_token: "access-token",
          token_type: "Bearer",
          id_token: createIdToken(issuer, nonce, {
            preferred_username: undefined,
            email: undefined,
          }),
        }),
      );
      return;
    }
    if (request.url === "/userinfo") {
      assert.equal(request.headers.authorization, "Bearer access-token");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ sub: "oidc-subject", preferred_username: "authelia-user" }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        issuer,
        authorization_endpoint: `${issuer}authorize`,
        token_endpoint: `${issuer}token`,
        userinfo_endpoint: `${issuer}userinfo`,
        jwks_uri: `${issuer}jwks`,
      }),
    );
  });

  try {
    issuer = `${discoveryServer.url}/`;
    enableOidcEnv({ OIDC_ISSUER: issuer, OIDC_REDIRECT_URI: `${issuer}callback` });

    const { redirect, cookie } = await startLogin();
    nonce = redirect.searchParams.get("nonce");
    const state = redirect.searchParams.get("state");
    assert.ok(state);
    const callback = await handleOidcCallback({ state, code: "authorization-code" }, cookie);
    const session = exchangeOidcCallback(
      callback.code,
      exchangeRequest({
        headers: { cookie, "user-agent": "test-agent" },
        ip: "127.0.0.1",
      }),
    );
    const loggedInUser = getSessionByToken(session.token)?.user;
    assert.equal(
      loggedInUser?.username,
      "authelia-user",
      "must resolve the username from UserInfo when the ID token carries none",
    );
  } finally {
    await discoveryServer.close();
  }
});

test("OIDC login resolves returning users by issuer+subject, not by username claim", async () => {
  let issuer: string;
  let nonce: string | null;
  let claimOverrides = {};
  const discoveryServer = await createMockHttpServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    if (request.url === "/jwks") {
      response.end(JSON.stringify({ keys: [oidcKey] }));
      return;
    }
    if (request.method === "POST" && request.url === "/token") {
      response.end(
        JSON.stringify({
          access_token: "access-token",
          token_type: "Bearer",
          id_token: createIdToken(issuer, nonce, claimOverrides),
        }),
      );
      return;
    }
    response.end(
      JSON.stringify({
        issuer,
        authorization_endpoint: `${issuer}authorize`,
        token_endpoint: `${issuer}token`,
        jwks_uri: `${issuer}jwks`,
      }),
    );
  });

  try {
    issuer = `${discoveryServer.url}/`;
    enableOidcEnv({ OIDC_ISSUER: issuer, OIDC_REDIRECT_URI: `${issuer}callback` });

    const login = async () => {
      const { redirect, cookie } = await startLogin();
      nonce = redirect.searchParams.get("nonce");
      const state = redirect.searchParams.get("state");
      assert.ok(state);
      const callback = await handleOidcCallback({ state, code: "authorization-code" }, cookie);
      const session = exchangeOidcCallback(
        callback.code,
        exchangeRequest({
          headers: { cookie, "user-agent": "test-agent" },
          ip: "127.0.0.1",
        }),
      );
      return getSessionByToken(session.token)?.user;
    };

    const firstUser = await login();
    assert.ok(firstUser?.id);
    assert.equal(userOps.getAllUsers().length, 1);

    claimOverrides = { preferred_username: "renamed-user" };
    const secondUser = await login();
    assert.equal(secondUser?.id, firstUser.id, "same subject must resolve to the same user");
    assert.equal(
      secondUser?.username,
      "callback-user",
      "username claim changing after first login must not rename or re-provision the user",
    );
    assert.equal(userOps.getAllUsers().length, 1, "returning login must not create a second user");
  } finally {
    await discoveryServer.close();
  }
});

test("OIDC provisioning auto-suffixes a colliding username instead of linking to the existing account", async () => {
  const first = await createPendingOidcLogin({ claimOverrides: { sub: "subject-one" } });
  let firstUserId: number | undefined;
  try {
    const session = await completeOidcLogin(first);
    firstUserId = getSessionByToken(session.token)?.user?.id;
  } finally {
    await first.close();
  }

  const second = await createPendingOidcLogin({ claimOverrides: { sub: "subject-two" } });
  try {
    const session = await completeOidcLogin(second);
    const loggedInUser = getSessionByToken(session.token)?.user;
    assert.notEqual(
      loggedInUser?.id,
      firstUserId,
      "a different subject with a colliding username must never log in as the existing account",
    );
    assert.equal(loggedInUser?.username, "callback-user-2");
  } finally {
    await second.close();
  }

  assert.equal(userOps.getAllUsers().length, 2);
  assert.equal(userOps.getUserByUsername("callback-user")?.id, firstUserId);
});

test("OIDC login owns role changes, preserves local permissions, and protects recovery accounts", async () => {
  let issuer: string;
  let nonce: string | null;
  const discoveryServer = await createMockHttpServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    if (request.url === "/jwks") {
      response.end(JSON.stringify({ keys: [oidcKey] }));
      return;
    }
    if (request.method === "POST" && request.url === "/token") {
      response.end(
        JSON.stringify({
          access_token: "access-token",
          token_type: "Bearer",
          id_token: createIdToken(issuer, nonce),
        }),
      );
      return;
    }
    response.end(
      JSON.stringify({
        issuer,
        authorization_endpoint: `${issuer}authorize`,
        token_endpoint: `${issuer}token`,
        jwks_uri: `${issuer}jwks`,
      }),
    );
  });

  try {
    issuer = `${discoveryServer.url}/`;
    enableOidcEnv({ OIDC_ISSUER: issuer, OIDC_REDIRECT_URI: `${issuer}callback` });

    const login = async () => {
      const { redirect, cookie } = await startLogin();
      nonce = redirect.searchParams.get("nonce");
      const state = redirect.searchParams.get("state");
      assert.ok(state);
      const callback = await handleOidcCallback({ state, code: "authorization-code" }, cookie);
      const session = exchangeOidcCallback(
        callback.code,
        exchangeRequest({
          headers: { cookie, "user-agent": "test-agent" },
          ip: "127.0.0.1",
        }),
      );
      return getSessionByToken(session.token)?.user;
    };

    const user = await login();
    assert.equal(user?.role, "user");
    assert.equal(userOps.getUserById(user.id)?.roleSource, "oidc");

    const localPermissions = {
      accessSettings: false,
      accessPlaylists: true,
      requestDownloads: false,
    };
    userOps.updateUser(user.id, {
      role: "admin",
      roleSource: "local",
      permissions: localPermissions,
    });
    const storedLocalPermissions = userOps.getUserById(user.id)?.permissions;
    const demotedByOidc = await login();
    assert.equal(demotedByOidc?.role, "user");
    assert.equal(userOps.getUserById(user.id)?.roleSource, "oidc");
    assert.deepEqual(userOps.getUserById(user.id)?.permissions, storedLocalPermissions);

    process.env.OIDC_ADMIN_USERS = "callback-user";
    userOps.updateUser(user.id, { role: "user", roleSource: "local" });
    const promotedByOidc = await login();
    assert.equal(promotedByOidc?.role, "admin");
    assert.equal(userOps.getUserById(user.id)?.roleSource, "oidc");
    assert.deepEqual(userOps.getUserById(user.id)?.permissions, storedLocalPermissions);

    db.prepare("UPDATE users SET is_protected = 1 WHERE id = ?").run(user.id);
    delete process.env.OIDC_ADMIN_USERS;
    const loggedInAgain = await login();
    assert.equal(
      loggedInAgain?.role,
      "admin",
      "OIDC must never demote or otherwise change a protected account's role",
    );

    userOps.updateUser(user.id, { status: "suspended" });
    await assert.rejects(() => login(), {
      status: 403,
      message: "This account has been suspended or disabled",
    });
  } finally {
    await discoveryServer.close();
  }
});

test("OIDC token exchange defaults to client_secret_basic and honors OIDC_TOKEN_ENDPOINT_AUTH_METHOD", async () => {
  const basicPending = await createPendingOidcLogin();
  try {
    await completeOidcLogin(basicPending);
    assert.ok(
      basicPending.capturedTokenRequest.authorizationHeader?.startsWith("Basic "),
      "default token endpoint auth method must be client_secret_basic",
    );
    assert.ok(
      !String(basicPending.capturedTokenRequest.body || "").includes("client_secret="),
      "client_secret_basic must not put the secret in the request body",
    );
  } finally {
    await basicPending.close();
  }

  const postPending = await createPendingOidcLogin({
    claimOverrides: { sub: "subject-post" },
    envOverrides: { OIDC_TOKEN_ENDPOINT_AUTH_METHOD: "client_secret_post" },
  });
  try {
    await completeOidcLogin(postPending);
    assert.ok(
      String(postPending.capturedTokenRequest.body || "").includes("client_secret="),
      "client_secret_post must include the secret in the request body",
    );
  } finally {
    await postPending.close();
  }
});

test("OIDC token exchange supports the none auth method with an empty client secret", async () => {
  const nonePending = await createPendingOidcLogin({
    claimOverrides: { sub: "subject-none" },
    envOverrides: { OIDC_TOKEN_ENDPOINT_AUTH_METHOD: "none", OIDC_CLIENT_SECRET: "" },
  });
  try {
    assert.equal(isOidcEnabled(), true, "OIDC must stay enabled with an empty secret for none");
    const session = await completeOidcLogin(nonePending);
    assert.ok(session.token);
    assert.equal(nonePending.capturedTokenRequest.authorizationHeader, null);
    const tokenRequestParams = new URLSearchParams(nonePending.capturedTokenRequest.body || "");
    assert.equal(tokenRequestParams.get("client_secret"), null);
    assert.equal(
      tokenRequestParams.get("client_id"),
      "aurral",
      "a public client must still identify itself with client_id in the request body",
    );
  } finally {
    await nonePending.close();
  }
});

test("OIDC rejects an unrecognized token endpoint auth method instead of silently defaulting", async () => {
  enableOidcEnv({ OIDC_TOKEN_ENDPOINT_AUTH_METHOD: "client_secert_basic" });
  await assert.rejects(() => startOidcLogin(), /Unsupported OIDC_TOKEN_ENDPOINT_AUTH_METHOD/);
});

test("OIDC login start names the issuer and the reason discovery failed", async () => {
  const notFound = await createMockHttpServer((_request, response) => {
    response.writeHead(404);
    response.end();
  });
  const refused = await createMockHttpServer(() => {});
  await refused.close();

  try {
    for (const [issuer, reason] of [
      [`${notFound.url}/realms/aurral`, "HTTP 404"],
      [`${refused.url}/realms/aurral`, "ECONNREFUSED"],
    ] as const) {
      enableOidcEnv({ OIDC_ISSUER: issuer });
      await assert.rejects(
        () => startOidcLogin(),
        (error: Error) => error.message.includes(issuer) && error.message.includes(reason),
      );
    }
  } finally {
    await notFound.close();
  }
});

async function createReusableOidcProvider() {
  let issuer: string;
  let nonce: string | null;
  const server = await createMockHttpServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    if (request.url === "/jwks") {
      response.end(JSON.stringify({ keys: [oidcKey] }));
      return;
    }
    if (request.method === "POST" && request.url === "/token") {
      response.end(
        JSON.stringify({
          access_token: "access-token",
          token_type: "Bearer",
          id_token: createIdToken(issuer, nonce),
        }),
      );
      return;
    }
    response.end(
      JSON.stringify({
        issuer,
        authorization_endpoint: `${issuer}authorize`,
        token_endpoint: `${issuer}token`,
        jwks_uri: `${issuer}jwks`,
      }),
    );
  });
  issuer = `${server.url}/`;
  enableOidcEnv({ OIDC_ISSUER: issuer, OIDC_REDIRECT_URI: `${issuer}callback` });
  const signIn = async (startOptions: Parameters<typeof startOidcLogin>[0] = {}) => {
    const { redirect, cookie } = await startLogin(startOptions);
    nonce = redirect.searchParams.get("nonce");
    const state = redirect.searchParams.get("state");
    assert.ok(state);
    return completeOidcLogin({ state, cookie });
  };
  return { signIn, close: server.close };
}

const linkTo = (userId: number): Parameters<typeof startOidcLogin>[0] => ({
  mode: "link",
  linkUserId: userId,
});

test("linking attaches the SSO identity to the signed-in user, and later SSO sign-ins use that account", async () => {
  completeOnboarding();
  const user = userOps.createUser("alice", "hash", "user", null);
  assert.ok(user != null);
  const provider = await createReusableOidcProvider();
  try {
    const linkResult = await provider.signIn(linkTo(user.id));
    assert.equal(linkResult.linked, true);
    assert.ok(linkResult.user);
    assert.equal(linkResult.token, undefined);
    assert.equal(linkResult.user.id, user.id);
    assert.equal(userIdentityOps.countForUser(user.id), 1);

    const loginResult = await provider.signIn();
    assert.equal(loginResult.linked, false);
    assert.ok(loginResult.user);
    assert.equal(loginResult.user.id, user.id);
    assert.equal(getSessionByToken(loginResult.token)?.userId, user.id);
    assert.equal(userOps.countUsers(), 1);
  } finally {
    await provider.close();
  }
});

test("linking an SSO identity that another user already has is rejected with 409", async () => {
  completeOnboarding();
  const provider = await createReusableOidcProvider();
  try {
    const owner = (await provider.signIn()).user;
    assert.ok(owner != null);
    const other = userOps.createUser("bob", "hash", "user", null);
    assert.ok(other != null);
    await assert.rejects(() => provider.signIn(linkTo(other.id)), { status: 409 });
    assert.equal(userIdentityOps.countForUser(other.id), 0);
    assert.equal(userIdentityOps.countForUser(owner.id), 1);
  } finally {
    await provider.close();
  }
});

test("a suspended user cannot complete an SSO link", async () => {
  completeOnboarding();
  const user = userOps.createUser("carol", "hash", "user", null);
  assert.ok(user != null);
  userOps.updateUser(user.id, { status: "suspended" });
  const provider = await createReusableOidcProvider();
  try {
    await assert.rejects(() => provider.signIn(linkTo(user.id)), { status: 403 });
    assert.equal(userIdentityOps.countForUser(user.id), 0);
  } finally {
    await provider.close();
  }
});
