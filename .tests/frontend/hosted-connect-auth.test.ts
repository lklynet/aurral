import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, test, vi } from "vite-plus/test";
import {
  approveConnectLink,
  approveConnectLinkErrorMessage,
  completeConnectCallback,
  connectAddressFromHash,
  consumeHostedLoginNotice,
  exchangeServerSession,
  fetchConnectServers,
  normalizeConnectReturnTo,
  readConnectSession,
  removeConnectServer,
  setHostedLoginNotice,
  sha256Base64Url,
  signInWithDesktop,
  writeConnectSession,
} from "../../frontend/src/hosted/connectAuth.ts";
import {
  findMatchingLanServer,
  resolveServerConnection,
} from "../../frontend/src/hosted/lanPreference.ts";
import {
  resolveInitialSignInStep,
  resolveSignInModalProps,
} from "../../frontend/src/components/aurralAccount/AurralSignInModal.tsx";
import { DESKTOP_API_FEATURE, type ServerProbe } from "../../lib/desktop.ts";
import { isRecord } from "../../lib/isRecord.ts";
import { fakeDesktop } from "../helpers/fakeDesktop.ts";

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  clear() {
    this.map.clear();
  }
}

const originalFetch = globalThis.fetch;
const originalLocalStorage = globalThis.localStorage;
const originalSessionStorage = globalThis.sessionStorage;

beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", {
    value: new MemoryStorage(),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "sessionStorage", {
    value: new MemoryStorage(),
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  Object.defineProperty(globalThis, "localStorage", {
    value: originalLocalStorage,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "sessionStorage", {
    value: originalSessionStorage,
    configurable: true,
    writable: true,
  });
});

test("only a bare Aurral Connect address in the hash prefills the server address", () => {
  for (const [hash, expected] of [
    ["#https://home.aurral.dev", "https://home.aurral.dev"],
    ["#https://home.aurral.dev/", "https://home.aurral.dev"],
    ["", null],
    ["#%", null],
    ["#http://home.aurral.dev", null],
    ["#https://aurral.dev", null],
    ["#https://home.aurral.dev.evil.com", null],
    ["#https://music.example.com", null],
    ["#https://home.aurral.dev/api", null],
    ["#https://home.aurral.dev/?next=x", null],
    ["#https://user:pass@home.aurral.dev", null],
  ] as const) {
    assert.equal(connectAddressFromHash(hash), expected, hash);
  }
});

test("hosted login notices are address-scoped and consumed once", () => {
  setHostedLoginNotice("https://lee-home.aurral.dev", "Sign in with Aurral is off.");
  assert.equal(consumeHostedLoginNotice("https://other.aurral.dev"), null);

  setHostedLoginNotice("https://lee-home.aurral.dev", "Sign in with Aurral is off.");
  assert.equal(
    consumeHostedLoginNotice("https://lee-home.aurral.dev"),
    "Sign in with Aurral is off.",
  );
  assert.equal(consumeHostedLoginNotice("https://lee-home.aurral.dev"), null);
});

test("completeConnectCallback rejects mismatched state and stores valid sessions", async () => {
  sessionStorage.setItem(
    "aurral.connect.pkce",
    JSON.stringify({
      codeVerifier: "verifier-123",
      state: "expected-state",
      redirectUri: "https://music.aurral.org/connect/callback",
    }),
  );
  const wrong = await completeConnectCallback("code-1", "wrong-state");
  assert.equal(wrong.ok, false);

  sessionStorage.setItem(
    "aurral.connect.pkce",
    JSON.stringify({
      codeVerifier: "verifier-123",
      state: "expected-state",
      redirectUri: "https://music.aurral.org/connect/callback",
      returnTo: "/settings/profile",
      instanceId: "inst_1",
      serverAddress: "https://home.aurral.dev",
      expectedUserId: 7,
      expectedUsername: "Lee",
    }),
  );
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ token: "client-tok", expiresAt: Date.now() + 60_000 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  const ok = await completeConnectCallback("code-1", "expected-state");
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.deepEqual(ok.reauth, {
      returnTo: "/settings/profile",
      instanceId: "inst_1",
      serverAddress: "https://home.aurral.dev",
      expectedUserId: 7,
      expectedUsername: "lee",
    });
  }
  assert.equal(readConnectSession()?.token, "client-tok");

  for (const [candidate, expected] of [
    ["/settings/profile", "/settings/profile"],
    ["/settings/profile?tab=1", "/settings/profile?tab=1"],
    ["//evil.example/settings", null],
    ["https://evil.example/settings", null],
    ["/connect", null],
    ["/connect/callback?code=1", null],
    ["/pair", null],
  ] as const) {
    assert.equal(normalizeConnectReturnTo(candidate), expected, candidate);
  }
});

test("desktop sign-in sends aurral.org back to the app's loopback callback and keeps the session", async () => {
  const redirectUri = "http://127.0.0.1:53111/connect/callback";
  let authorizeUrl = "";
  const { bridge } = fakeDesktop({
    "signIn:begin": () => redirectUri,
    "signIn:finish": (url) => {
      authorizeUrl = url;
      return { code: "code-1", state: new URL(url).searchParams.get("state") ?? "" };
    },
  });
  let tokenRequest: unknown = null;
  globalThis.fetch = async (_input, init) => {
    tokenRequest = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ token: "client-tok", expiresAt: Date.now() + 60_000 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  assert.equal((await signInWithDesktop(bridge)).ok, true);
  const params = new URL(authorizeUrl).searchParams;
  assert.equal(params.get("client_id"), "desktop");
  assert.equal(params.get("redirect_uri"), redirectUri);
  assert.ok(isRecord(tokenRequest));
  assert.equal(tokenRequest.code, "code-1");
  assert.equal(tokenRequest.redirectUri, redirectUri);
  assert.equal(readConnectSession()?.token, "client-tok");

  assert.equal((await signInWithDesktop(bridge, { provider: "github" })).ok, true);
  const providerUrl = new URL(authorizeUrl);
  assert.equal(providerUrl.pathname, "/account/sign-in/github");
  assert.equal(providerUrl.searchParams.get("desktop"), "1");
  assert.equal(providerUrl.searchParams.get("redirect_uri"), redirectUri);

  const cancelled = fakeDesktop({
    "signIn:begin": () => redirectUri,
    "signIn:finish": () => ({ error: "cancelled" }),
  });
  assert.deepEqual(await signInWithDesktop(cancelled.bridge), { ok: false, cancelled: true });
});

test("fetchConnectServers clears expired session on 401 and exchangeServerSession maps server refusals", async () => {
  writeConnectSession({ token: "client-tok", expiresAt: Date.now() + 60_000, handle: "lee_k" });
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
  const unauth = await fetchConnectServers("client-tok");
  assert.deepEqual(unauth, { ok: false, reason: "unauthorized" });
  assert.equal(readConnectSession(), null);

  const server = { instanceId: "inst-1", connectUrl: "https://lee-home.aurral.dev" };
  const mapCase = async (exchangeStatus: number, exchangeBody: Record<string, unknown>) => {
    let step = 0;
    globalThis.fetch = async () => {
      step += 1;
      if (step === 1) {
        return new Response(
          JSON.stringify({ token: "assertion-jwt", expiresAt: Date.now() + 60_000 }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return new Response(JSON.stringify(exchangeBody), {
        status: exchangeStatus,
        headers: { "content-type": "application/json" },
      });
    };
    return exchangeServerSession("client-tok", server);
  };

  assert.deepEqual(await mapCase(403, { error: "connect_sign_in_disabled" }), {
    ok: false,
    reason: "sign_in_off",
  });
  assert.deepEqual(await mapCase(403, { error: "account_not_linked" }), {
    ok: false,
    reason: "account_not_linked",
  });
  assert.deepEqual(await mapCase(409, { error: "ambiguous_account_link" }), {
    ok: false,
    reason: "ambiguous_link",
  });
  assert.deepEqual(await mapCase(503, { error: "server_offline" }), {
    ok: false,
    reason: "offline",
  });
  assert.deepEqual(await mapCase(429, { error: "rate_limited" }), {
    ok: false,
    reason: "rate_limited",
  });
  assert.deepEqual(
    await mapCase(200, { token: "local-session", user: { id: 1, username: "lee", role: "admin" } }),
    {
      ok: true,
      address: server.connectUrl,
      sessionToken: "local-session",
      username: "lee",
      userId: 1,
    },
  );
});

test("exchangeServerSession prefers a verified LAN address and falls back to connectUrl", async () => {
  const server = { instanceId: "inst-1", connectUrl: "https://lee-home.aurral.dev" };
  const lan = "http://192.168.1.40:2875";
  const seen: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    seen.push(url);
    if (url.endsWith("/v1/connect/assertions")) {
      return new Response(
        JSON.stringify({ token: "assertion-jwt", expiresAt: Date.now() + 60_000 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.startsWith(lan)) {
      return new Response(
        JSON.stringify({ token: "lan-session", user: { id: 1, username: "lee", role: "admin" } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch to ${url}`);
  };

  assert.deepEqual(await exchangeServerSession("client-tok", server, { preferredAddress: lan }), {
    ok: true,
    address: lan,
    sessionToken: "lan-session",
    username: "lee",
    userId: 1,
  });
  assert.equal(
    seen.some((url) => url.startsWith(server.connectUrl)),
    false,
  );

  seen.length = 0;
  let assertionCount = 0;
  let relayAssertion = "";
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    seen.push(url);
    if (url.endsWith("/v1/connect/assertions")) {
      assertionCount += 1;
      return new Response(
        JSON.stringify({ token: `assertion-${assertionCount}`, expiresAt: Date.now() + 60_000 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.startsWith(lan)) {
      return new Response(JSON.stringify({ error: "invalid_assertion" }), { status: 401 });
    }
    const body: unknown = JSON.parse(String(init?.body ?? "{}"));
    if (isRecord(body) && typeof body.assertion === "string") relayAssertion = body.assertion;
    return new Response(
      JSON.stringify({ token: "relay-session", user: { id: 1, username: "lee", role: "admin" } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  assert.deepEqual(await exchangeServerSession("client-tok", server, { preferredAddress: lan }), {
    ok: true,
    address: server.connectUrl,
    sessionToken: "relay-session",
    username: "lee",
    userId: 1,
  });
  assert.ok(seen.some((url) => url.startsWith(lan)));
  assert.ok(seen.some((url) => url.startsWith(server.connectUrl)));
  assert.equal(assertionCount, 2);
  assert.equal(relayAssertion, "assertion-2");
});

test("LAN preference requires a matching connectInstanceId and switches between LAN and Connect", async () => {
  const mkProbe = (connectInstanceId?: string): ServerProbe => ({
    version: "1.0.0",
    apiVersion: 2,
    authRequired: true,
    onboardingRequired: false,
    features: [DESKTOP_API_FEATURE],
    ...(connectInstanceId && { connectInstanceId }),
  });

  const matched = await findMatchingLanServer(
    ["http://192.168.1.99:2875", "http://192.168.1.40:2875"],
    "inst-home",
    async (address) => {
      if (address === "http://192.168.1.99:2875") return mkProbe("inst-stranger");
      if (address === "http://192.168.1.40:2875") return mkProbe("inst-home");
      return null;
    },
  );
  assert.equal(matched?.address, "http://192.168.1.40:2875");

  const homeOnConnect = {
    address: "https://home.aurral.dev",
    instanceId: "inst-home",
    connectUrl: "https://home.aurral.dev",
    lanHints: ["http://192.168.1.40:2875"],
  };
  const upgraded = await resolveServerConnection(
    homeOnConnect,
    async (address) =>
      address === "http://192.168.1.40:2875" ? mkProbe("inst-home") : mkProbe("inst-home"),
    { allowLan: true },
  );
  assert.equal(upgraded?.address, "http://192.168.1.40:2875");

  const webStaysRemote = await resolveServerConnection(
    homeOnConnect,
    async (address) => {
      assert.equal(address, "https://home.aurral.dev");
      return mkProbe("inst-home");
    },
    { allowLan: false },
  );
  assert.equal(webStaysRemote?.address, "https://home.aurral.dev");

  const awayFromHome = await resolveServerConnection(
    { ...homeOnConnect, address: "http://192.168.1.40:2875" },
    async (address) => {
      if (address === "http://192.168.1.40:2875") return mkProbe("inst-coffee-shop");
      if (address === "https://home.aurral.dev") return mkProbe("inst-home");
      return null;
    },
    { allowLan: true },
  );
  assert.equal(awayFromHome?.address, "https://home.aurral.dev");

  // Off-network probes connectUrl in parallel with saved LAN address and other LAN hints
  const probeOrder: string[] = [];
  let releaseConnect: (() => void) | null = null;
  const connectStarted = new Promise<void>((resolve) => {
    releaseConnect = resolve;
  });
  let lanProbeSawConnect = false;
  const parallelFallback = await resolveServerConnection(
    {
      address: "http://192.168.1.40:2875",
      instanceId: "inst-home",
      connectUrl: "https://home.aurral.dev",
      lanHints: ["http://192.168.1.40:2875", "http://10.0.0.5:2875"],
    },
    async (address, timeoutMs) => {
      probeOrder.push(address);
      if (address === "https://home.aurral.dev") {
        releaseConnect?.();
        return mkProbe("inst-home");
      }
      assert.ok((timeoutMs ?? 0) <= 1_200, `LAN probe timeout should be bounded, got ${timeoutMs}`);
      await connectStarted;
      lanProbeSawConnect = true;
      return null;
    },
    { allowLan: true },
  );
  assert.equal(parallelFallback?.address, "https://home.aurral.dev");
  assert.equal(lanProbeSawConnect, true);
  assert.ok(probeOrder.includes("https://home.aurral.dev"));
  assert.ok(probeOrder.includes("http://192.168.1.40:2875"));
  assert.ok(probeOrder.includes("http://10.0.0.5:2875"));
});

test("LAN startup waits for a slow home server unless Connect has already answered", async () => {
  vi.useFakeTimers();
  try {
    const probe: ServerProbe = {
      version: "1.0.0",
      apiVersion: 2,
      authRequired: true,
      onboardingRequired: false,
      features: [DESKTOP_API_FEATURE],
      connectInstanceId: "inst-home",
    };
    const saved = {
      address: "http://192.168.1.40:2875",
      instanceId: "inst-home",
      connectUrl: "https://home.aurral.dev",
      lanHints: ["http://192.168.1.40:2875"],
    };
    const resolveWith = async (lanMs: number, connectMs: number) => {
      const startedAt = Date.now();
      const pending = resolveServerConnection(
        saved,
        (address, timeoutMs = 10_000) => {
          const delayMs = address === saved.connectUrl ? connectMs : lanMs;
          return new Promise((resolve) => {
            setTimeout(
              () => resolve(delayMs <= timeoutMs ? probe : null),
              Math.min(delayMs, timeoutMs),
            );
          });
        },
        { allowLan: true },
      ).then((result) => ({ address: result?.address, ms: Date.now() - startedAt }));
      await vi.advanceTimersByTimeAsync(20_000);
      return pending;
    };

    assert.deepEqual(await resolveWith(800, 900), { address: saved.address, ms: 800 });
    assert.deepEqual(await resolveWith(60_000, 100), { address: saved.connectUrl, ms: 450 });
    assert.deepEqual(await resolveWith(60_000, 700), { address: saved.connectUrl, ms: 700 });
    assert.deepEqual(await resolveWith(800, 60_000), { address: saved.address, ms: 800 });
  } finally {
    vi.useRealTimers();
  }
});

test("approveConnectLink posts the link code with the client token and clears expired sessions on 401", async () => {
  writeConnectSession({ token: "client-tok", expiresAt: Date.now() + 60_000, handle: "lee_k" });
  let seenAuth = "";
  let seenBody: unknown = null;
  globalThis.fetch = async (_input, init) => {
    seenAuth = new Headers(init?.headers).get("authorization") ?? "";
    seenBody = JSON.parse(String(init?.body ?? "{}"));
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  assert.deepEqual(await approveConnectLink("client-tok", "ABCD-2345"), { ok: true });
  assert.equal(seenAuth, "Bearer client-tok");
  assert.deepEqual(seenBody, { code: "ABCD-2345" });

  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: "handle_required" }), { status: 403 });
  assert.deepEqual(await approveConnectLink("client-tok", "ABCD-2345"), {
    ok: false,
    reason: "handle_required",
  });
  assert.equal(
    approveConnectLinkErrorMessage("handle_required"),
    "Pick a handle for your Aurral account before linking this server.",
  );
  assert.equal(
    approveConnectLinkErrorMessage("unauthorized"),
    "Your Aurral sign-in expired. Try linking again.",
  );
  assert.equal(
    approveConnectLinkErrorMessage("failed"),
    "Couldn't finish linking your Aurral account. Try again.",
  );

  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
  assert.deepEqual(await approveConnectLink("client-tok", "ABCD-2345"), {
    ok: false,
    reason: "unauthorized",
  });
  assert.equal(readConnectSession(), null);
});

test("AurralSignInModal keeps requireHandle and other defaults when callers pass undefined props", () => {
  const resolved = resolveSignInModalProps({
    open: true,
    hubOrigin: "https://aurral.org",
    title: undefined,
    subtitle: undefined,
    confirmLabel: undefined,
    forceFresh: undefined,
    requireHandle: undefined,
    onComplete: () => {},
    onClose: () => {},
  });

  assert.equal(resolved.requireHandle, true);
  assert.equal(resolved.forceFresh, false);
  assert.equal(resolved.title, "Sign in to Aurral");
  assert.equal(resolved.confirmLabel("lee"), "Continue as @lee");
  assert.equal(
    resolveInitialSignInStep(
      { token: "client-tok", expiresAt: Date.now() + 60_000, handle: null },
      resolved.requireHandle,
    ),
    "handle",
  );

  const withoutHandle = resolveSignInModalProps({
    open: true,
    requireHandle: false,
    onComplete: () => {},
    onClose: () => {},
  });
  assert.equal(withoutHandle.requireHandle, false);
  assert.equal(
    resolveInitialSignInStep(
      { token: "client-tok", expiresAt: Date.now() + 60_000, handle: null },
      withoutHandle.requireHandle,
    ),
    "signin",
  );
});

test("removeConnectServer sends DELETE with client token and clears session on 401", async () => {
  writeConnectSession({ token: "client-tok", expiresAt: Date.now() + 60_000, handle: "lee_k" });
  let seenMethod = "";
  let seenUrl = "";
  let seenAuth = "";
  globalThis.fetch = async (input, init) => {
    seenUrl = String(input);
    seenMethod = init?.method ?? "GET";
    seenAuth = new Headers(init?.headers).get("authorization") ?? "";
    return new Response(null, { status: 204 });
  };

  assert.deepEqual(await removeConnectServer("client-tok", "inst-42"), { ok: true });
  assert.equal(seenMethod, "DELETE");
  assert.ok(seenUrl.endsWith("/v1/connect/servers/inst-42"));
  assert.equal(seenAuth, "Bearer client-tok");

  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
  assert.deepEqual(await removeConnectServer("client-tok", "inst-42"), {
    ok: false,
    reason: "unauthorized",
  });
  assert.equal(readConnectSession(), null);
});

test("sha256Base64Url matches RFC 7636 S256 when crypto.subtle is unavailable on plain HTTP LAN origins", async () => {
  const sample = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  const expected = createHash("sha256").update(sample).digest("base64url");
  assert.equal(await sha256Base64Url(sample), expected);

  const originalCrypto = globalThis.crypto;
  Object.defineProperty(globalThis, "crypto", {
    value: { getRandomValues: originalCrypto.getRandomValues.bind(originalCrypto) },
    configurable: true,
  });
  try {
    assert.equal(await sha256Base64Url(sample), expected);
    assert.equal(
      await sha256Base64Url("a".repeat(130)),
      createHash("sha256").update("a".repeat(130)).digest("base64url"),
    );
  } finally {
    Object.defineProperty(globalThis, "crypto", {
      value: originalCrypto,
      configurable: true,
    });
  }
});
