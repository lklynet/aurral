import assert from "node:assert/strict";
import * as v from "valibot";
import { afterAll, afterEach, beforeEach, test, vi } from "vite-plus/test";
import {
  CONNECT_SLUG_HOLD_MS,
  CONNECT_TRIAL_MS,
  generateEd25519KeyPair,
  parseAuthAssertion,
  parseConnectJwks,
  parseTunnelTicket,
  sha256Base64Url,
  verifyConnectToken,
} from "../../lib/connectTokens.ts";
import {
  isAllowedRedirectUri,
  setConnectEntitlement,
  startConnectTrial,
} from "../../hub/src/connect.ts";
import { deleteAccount } from "../../hub/src/handles.ts";
import { approveLink, startLink } from "../../hub/src/links.ts";
import { sha256Hex } from "../../hub/src/instances.ts";
import hub, { type Bindings } from "../../hub/src/index.ts";
import { localHub } from "../../hub/testing.ts";
import {
  cookieHeader,
  cookieJar,
  createGitHubAccount,
  githubOAuthResponse,
  HUB_AUTH_ENV,
  HUB_ORIGIN as ORIGIN,
  postHubForm,
  resetHubTables,
} from "./helpers.ts";

const APP_ORIGIN = "https://music.aurral.org";
const CONNECT_DOMAIN = "aurral.dev";
const RELAY_SECRET = "relay-secret-value-for-connect-tests";

const keyPair = await generateEd25519KeyPair();
const local = await localHub();
const env: Bindings = {
  ...local.env,
  ...HUB_AUTH_ENV,
  APP_ORIGIN,
  CONNECT_DOMAIN,
  CONNECT_RELAY_URL: "wss://relay.aurral.dev/tunnel",
  CONNECT_SIGNING_KEY: JSON.stringify(keyPair.privateJwk),
  CONNECT_RELAY_SECRET: RELAY_SECRET,
};
afterAll(() => local.dispose());

const db = env.DB;
let githubId = 7001;

beforeEach(() => {
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return (
      githubOAuthResponse(url, () => ({ id: githubId, login: `user${githubId}` })) ??
      new Response(null, { status: 404 })
    );
  });
});
afterEach(() => vi.unstubAllGlobals());

const api = (path: string, init?: RequestInit) => hub.request(`${ORIGIN}${path}`, init, env);
const form = (path: string, jar: Map<string, string>, fields: Record<string, string>) =>
  postHubForm(env, path, fields, { jar });

const reset = () =>
  resetHubTables(db, [
    "connect_client_tokens",
    "connect_auth_codes",
    "connect_slugs",
    "connect_servers",
    "connect_entitlements",
    "listening",
    "friends",
    "publications",
    "links",
    "instances",
    "handles",
    "accounts",
  ]);

function createAccount(id: number, handle: string) {
  githubId = id;
  return createGitHubAccount(env, handle);
}

async function linkServer(
  accountId: string,
  instanceId: string,
  userName: string,
  tokenSeed: string,
  now = Date.now(),
) {
  const token = tokenSeed.padEnd(43, "a").slice(0, 43);
  const started = await startLink(
    db,
    { instanceId, userName, tokenHash: await sha256Hex(token) },
    now,
  );
  assert.ok(started);
  const approved = await approveLink(db, started.userCode.replace("-", ""), accountId, now);
  assert.equal(approved, true);
  return token;
}

const makeInstance = (n: number) => ({
  instanceId: `inst${String(n).padStart(12, "0")}`,
  secret: `sec${String(n).padStart(40, "0")}`,
});

test("Connect registration enforces trial/entitlement, server limits, reserved slugs, and 90-day holds", async () => {
  await reset();
  const owner = await createAccount(7001, "owner_one");
  const other = await createAccount(7002, "other_two");
  const inst1 = makeInstance(1);
  const inst2 = makeInstance(2);
  const inst3 = makeInstance(3);
  const inst4 = makeInstance(4);

  const ownerLink1 = await linkServer(owner.accountId, inst1.instanceId, "lee", "tok1_");

  const withoutPlan = await api("/v1/connect/servers", {
    method: "POST",
    headers: { authorization: `Bearer ${ownerLink1}`, "content-type": "application/json" },
    body: JSON.stringify({ ...inst1, slug: "home-mac", name: "Home Mac" }),
  });
  assert.equal(withoutPlan.status, 403);
  assert.deepEqual(await withoutPlan.json(), { error: "subscription_required" });

  for (const [badSlug, expectedStatus, expectedError] of [
    ["relay", 422, "slug_reserved"],
    ["home", 422, "slug_reserved"],
    ["myaurral", 422, "slug_reserved"],
    ["xn--home", 400, "slug_invalid"],
    ["-bad-", 400, "slug_invalid"],
    ["ab", 400, "slug_invalid"],
  ] as const) {
    const res = await api("/v1/connect/servers", {
      method: "POST",
      headers: { authorization: `Bearer ${ownerLink1}`, "content-type": "application/json" },
      body: JSON.stringify({ ...inst1, slug: badSlug, name: "Home", startTrial: true }),
    });
    assert.equal(res.status, expectedStatus, `slug ${badSlug}`);
    assert.deepEqual(await res.json(), { error: expectedError });
  }
  const trialUsedAt = (accountId: string) =>
    db
      .prepare("SELECT trial_used_at FROM connect_entitlements WHERE account_id = ?")
      .bind(accountId)
      .first<number | null>("trial_used_at");
  assert.equal(await trialUsedAt(owner.accountId), null);

  const registered = await api("/v1/connect/servers", {
    method: "POST",
    headers: { authorization: `Bearer ${ownerLink1}`, "content-type": "application/json" },
    body: JSON.stringify({
      ...inst1,
      slug: "Lee-Home",
      name: "Home Mac",
      lanHints: ["http://192.168.1.50:3001/", "javascript:alert(1)", "http://192.168.1.50:3001"],
      startTrial: true,
    }),
  });
  assert.equal(registered.status, 201);
  const regBody = v.parse(
    v.object({
      server: v.object({
        instanceId: v.string(),
        slug: v.string(),
        connectUrl: v.string(),
        name: v.string(),
        lanHints: v.array(v.string()),
      }),
      entitlement: v.object({
        status: v.string(),
        active: v.boolean(),
        trialAvailable: v.boolean(),
      }),
    }),
    await registered.json(),
  );
  assert.deepEqual(regBody.server, {
    instanceId: inst1.instanceId,
    slug: "lee-home",
    connectUrl: "https://lee-home.aurral.dev",
    name: "Home Mac",
    lanHints: ["http://192.168.1.50:3001"],
  });
  assert.equal(regBody.entitlement.status, "trial");
  assert.equal(regBody.entitlement.active, true);
  assert.equal(regBody.entitlement.trialAvailable, false);

  const renamed = await api(`/v1/connect/servers/${inst1.instanceId}`, {
    method: "PATCH",
    headers: { authorization: `Bearer ${ownerLink1}`, "content-type": "application/json" },
    body: JSON.stringify({ slug: "studio-box", name: "Studio" }),
  });
  assert.equal(renamed.status, 200);

  const otherLink = await linkServer(other.accountId, inst2.instanceId, "sam", "tok2_");
  const heldSlug = await api("/v1/connect/servers", {
    method: "POST",
    headers: { authorization: `Bearer ${otherLink}`, "content-type": "application/json" },
    body: JSON.stringify({ ...inst2, slug: "lee-home", name: "Steal", startTrial: true }),
  });
  assert.equal(heldSlug.status, 409);
  assert.deepEqual(await heldSlug.json(), { error: "slug_taken" });
  assert.equal(await trialUsedAt(other.accountId), null);

  const takenBack = await api(`/v1/connect/servers/${inst1.instanceId}`, {
    method: "PATCH",
    headers: { authorization: `Bearer ${ownerLink1}`, "content-type": "application/json" },
    body: JSON.stringify({ slug: "lee-home" }),
  });
  assert.equal(takenBack.status, 200);

  await db
    .prepare("UPDATE connect_slugs SET released_at = ? WHERE slug = 'studio-box'")
    .bind(Date.now() - CONNECT_SLUG_HOLD_MS - 1000)
    .run();
  const afterHold = await api("/v1/connect/servers", {
    method: "POST",
    headers: { authorization: `Bearer ${otherLink}`, "content-type": "application/json" },
    body: JSON.stringify({ ...inst2, slug: "studio-box", name: "After Hold", startTrial: true }),
  });
  assert.equal(afterHold.status, 201);

  const ownerLink2 = await linkServer(owner.accountId, inst3.instanceId, "lee", "tok3_");
  const ownerLink3 = await linkServer(owner.accountId, inst4.instanceId, "lee", "tok4_");
  const inst5 = makeInstance(5);
  const ownerLink4 = await linkServer(owner.accountId, inst5.instanceId, "lee", "tok5_");
  assert.equal(
    (
      await api("/v1/connect/servers", {
        method: "POST",
        headers: { authorization: `Bearer ${ownerLink2}`, "content-type": "application/json" },
        body: JSON.stringify({ ...inst3, slug: "box-two", name: "Box 2" }),
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await api("/v1/connect/servers", {
        method: "POST",
        headers: { authorization: `Bearer ${ownerLink3}`, "content-type": "application/json" },
        body: JSON.stringify({ ...inst4, slug: "box-three", name: "Box 3" }),
      })
    ).status,
    201,
  );
  const fourth = await api("/v1/connect/servers", {
    method: "POST",
    headers: { authorization: `Bearer ${ownerLink4}`, "content-type": "application/json" },
    body: JSON.stringify({ ...inst5, slug: "box-four", name: "Box 4" }),
  });
  assert.equal(fourth.status, 403);
  assert.deepEqual(await fourth.json(), { error: "server_limit_reached" });

  const turnedOff = await api(`/v1/connect/servers/${inst3.instanceId}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${ownerLink2}` },
  });
  assert.equal(turnedOff.ok, true);
  const turnedBackOn = await api("/v1/connect/servers", {
    method: "POST",
    headers: { authorization: `Bearer ${ownerLink2}`, "content-type": "application/json" },
    body: JSON.stringify({ ...inst3, slug: "box-two", name: "Box 2" }),
  });
  assert.equal(turnedBackOn.status, 201);

  await deleteAccount(db, other.accountId, 1_700_000_000_000);
  const releasedRow = await db
    .prepare("SELECT instance_id, released_at FROM connect_slugs WHERE slug = 'studio-box'")
    .first<{ instance_id: string | null; released_at: number | null }>();
  assert.deepEqual(releasedRow, { instance_id: null, released_at: 1_700_000_000_000 });

  const racer = await createAccount(7003, "racer_three");
  await setConnectEntitlement(db, racer.accountId, {
    status: "active",
    maxServers: 1,
    currentPeriodEnd: Date.now() + 86_400_000,
  });
  const raceA = makeInstance(6);
  const raceB = makeInstance(7);
  const [linkA, linkB] = await Promise.all([
    linkServer(racer.accountId, raceA.instanceId, "racer", "tok6_"),
    linkServer(racer.accountId, raceB.instanceId, "racer", "tok7_"),
  ]);
  const [resA, resB] = await Promise.all([
    api("/v1/connect/servers", {
      method: "POST",
      headers: { authorization: `Bearer ${linkA}`, "content-type": "application/json" },
      body: JSON.stringify({ ...raceA, slug: "race-one", name: "Race 1" }),
    }),
    api("/v1/connect/servers", {
      method: "POST",
      headers: { authorization: `Bearer ${linkB}`, "content-type": "application/json" },
      body: JSON.stringify({ ...raceB, slug: "race-two", name: "Race 2" }),
    }),
  ]);
  assert.deepEqual([resA.status, resB.status].sort(), [201, 403]);
  const racerCount = await db
    .prepare("SELECT COUNT(*) AS count FROM connect_servers WHERE owner_account_id = ?")
    .bind(racer.accountId)
    .first<number>("count");
  assert.equal(racerCount, 1);
});

test("tunnel tickets and sign-in assertions verify via JWKS and cannot cross-replay", async () => {
  await reset();
  const owner = await createAccount(7101, "ticket_owner");
  const inst = makeInstance(11);
  const linkToken = await linkServer(owner.accountId, inst.instanceId, "lee", "ttok_");

  const unenabled = await api("/v1/connect/ticket", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(inst),
  });
  assert.equal(unenabled.status, 404);

  const beforeAccount = await api("/v1/connect/account", {
    headers: { authorization: `Bearer ${linkToken}` },
  });
  assert.equal(beforeAccount.status, 200);
  const beforeAccountBody = v.parse(
    v.object({
      entitlement: v.object({
        active: v.boolean(),
        trialAvailable: v.boolean(),
        maxServers: v.number(),
      }),
      serverCount: v.number(),
    }),
    await beforeAccount.json(),
  );
  assert.equal(beforeAccountBody.entitlement.active, false);
  assert.equal(beforeAccountBody.entitlement.trialAvailable, true);
  assert.equal(beforeAccountBody.serverCount, 0);

  assert.equal(
    (
      await api("/v1/connect/servers", {
        method: "POST",
        headers: { authorization: `Bearer ${linkToken}`, "content-type": "application/json" },
        body: JSON.stringify({ ...inst, slug: "nas-box", name: "Home NAS", startTrial: true }),
      })
    ).status,
    201,
  );

  const afterAccount = await api("/v1/connect/account", {
    headers: { authorization: `Bearer ${linkToken}` },
  });
  assert.equal(afterAccount.status, 200);
  const afterAccountBody = v.parse(
    v.object({
      entitlement: v.object({ active: v.boolean(), trialAvailable: v.boolean() }),
      serverCount: v.number(),
    }),
    await afterAccount.json(),
  );
  assert.equal(afterAccountBody.entitlement.active, true);
  assert.equal(afterAccountBody.entitlement.trialAvailable, false);
  assert.equal(afterAccountBody.serverCount, 1);

  const wrongSecret = await api("/v1/connect/ticket", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ instanceId: inst.instanceId, secret: "z".repeat(43) }),
  });
  assert.equal(wrongSecret.status, 403);

  const ticketRes = await api("/v1/connect/ticket", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...inst, lanHints: ["http://10.0.0.5:3001"] }),
  });
  assert.equal(ticketRes.status, 200);
  const ticketBody = v.parse(
    v.object({
      ticket: v.string(),
      expiresAt: v.number(),
      slug: v.string(),
      connectUrl: v.string(),
      relayUrl: v.string(),
    }),
    await ticketRes.json(),
  );
  assert.equal(ticketBody.slug, "nas-box");
  assert.equal(ticketBody.connectUrl, "https://nas-box.aurral.dev");
  assert.equal(ticketBody.relayUrl, "wss://relay.aurral.dev/tunnel");

  const jwksRes = await api("/v1/connect/keys");
  assert.equal(jwksRes.status, 200);
  const jwks = parseConnectJwks(await jwksRes.json());
  assert.ok(jwks);
  const { keys } = jwks;
  assert.equal(keys.length, 1);

  const verifiedTicket = await verifyConnectToken(ticketBody.ticket, keys, parseTunnelTicket, {
    expectedIss: ORIGIN,
    expectedAud: "aurral-relay",
  });
  assert.ok(verifiedTicket);
  assert.equal(verifiedTicket.sub, inst.instanceId);
  assert.equal(verifiedTicket.slug, "nas-box");

  const replayedAsAuth = await verifyConnectToken(ticketBody.ticket, keys, parseAuthAssertion, {
    expectedIss: ORIGIN,
  });
  assert.equal(replayedAsAuth, null);

  await setConnectEntitlement(db, owner.accountId, {
    status: "canceled",
    currentPeriodEnd: Date.now() - 1000,
  });
  const lapsedTicket = await api("/v1/connect/ticket", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(inst),
  });
  assert.equal(lapsedTicket.status, 403);
  assert.deepEqual(await lapsedTicket.json(), { error: "subscription_required" });

  assert.equal(
    await startConnectTrial(db, owner.accountId, Date.now() + CONNECT_TRIAL_MS),
    "already_used",
  );
});

test("PKCE client flow, CORS, server discovery, household cap, and relay status work end to end", async () => {
  await reset();
  assert.equal(isAllowedRedirectUri("hosted", `${APP_ORIGIN}/connect/callback`, APP_ORIGIN), true);
  assert.equal(
    isAllowedRedirectUri("hosted", "https://evil.example/connect/callback", APP_ORIGIN),
    false,
  );
  assert.equal(isAllowedRedirectUri("mobile", "aurral://connect/callback", APP_ORIGIN), true);
  assert.equal(
    isAllowedRedirectUri("desktop", "http://127.0.0.1:45123/connect/callback", APP_ORIGIN),
    true,
  );
  assert.equal(
    isAllowedRedirectUri("desktop", "http://127.0.0.1:80/connect/callback", APP_ORIGIN),
    false,
  );

  const owner = await createAccount(7201, "house_owner");
  const inst = makeInstance(21);
  const ownerLink = await linkServer(owner.accountId, inst.instanceId, "lee", "hl_owner_", 1000);
  await setConnectEntitlement(db, owner.accountId, {
    status: "active",
    currentPeriodEnd: Date.now() + 86_400_000,
  });
  assert.equal(
    (
      await api("/v1/connect/servers", {
        method: "POST",
        headers: { authorization: `Bearer ${ownerLink}`, "content-type": "application/json" },
        body: JSON.stringify({ ...inst, slug: "family-box", name: "Family Server" }),
      })
    ).status,
    201,
  );

  const badStatus = await api("/v1/connect/relay/status", {
    method: "POST",
    headers: { authorization: "Bearer wrong", "content-type": "application/json" },
    body: JSON.stringify({ updates: [{ instanceId: inst.instanceId, online: true }] }),
  });
  assert.equal(badStatus.status, 401);

  const onlineRes = await api("/v1/connect/relay/status", {
    method: "POST",
    headers: { authorization: `Bearer ${RELAY_SECRET}`, "content-type": "application/json" },
    body: JSON.stringify({ updates: [{ instanceId: inst.instanceId, online: true }] }),
  });
  assert.equal(onlineRes.status, 204);

  const preflight = await api("/v1/connect/servers", {
    method: "OPTIONS",
    headers: { origin: APP_ORIGIN },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), APP_ORIGIN);
  for (const origin of ["aurral://app", "http://aurral.localhost"]) {
    const installedApp = await api("/v1/connect/servers", {
      method: "OPTIONS",
      headers: { origin },
    });
    assert.equal(installedApp.status, 204);
    assert.equal(installedApp.headers.get("access-control-allow-origin"), origin);
  }

  const verifier = "v".repeat(64);
  const challenge = await sha256Base64Url(verifier);
  const redirectUri = `${APP_ORIGIN}/connect/callback`;

  const badRedirect = await api(
    `/connect/authorize?client_id=hosted&redirect_uri=https://evil.example/cb&code_challenge=${challenge}&state=abc`,
  );
  assert.equal(badRedirect.status, 400);

  const authorizeQuery = new URLSearchParams({
    client_id: "hosted",
    redirect_uri: redirectUri,
    code_challenge: challenge,
    state: "state-123",
  });
  const confirmGet = await api(`/connect/authorize?${authorizeQuery}`, {
    headers: { cookie: cookieHeader(owner.jar) },
  });
  assert.equal(confirmGet.status, 200);
  assert.match(
    confirmGet.headers.get("content-security-policy") ?? "",
    new RegExp(`form-action 'self' ${APP_ORIGIN.replace(/\./g, "\\.")}`),
  );
  assert.match(await confirmGet.text(), /Sign in to music\.aurral\.org as @house_owner\?/);

  const approvePost = await form("/connect/authorize", owner.jar, {
    client_id: "hosted",
    redirect_uri: redirectUri,
    code_challenge: challenge,
    state: "state-123",
  });
  assert.equal(approvePost.status, 302);
  const location = new URL(approvePost.headers.get("location") ?? "");
  assert.equal(location.origin + location.pathname, redirectUri);
  assert.equal(location.searchParams.get("state"), "state-123");
  const authCode = location.searchParams.get("code") ?? "";
  assert.ok(authCode.length === 43);

  const wrongVerifier = await api("/v1/connect/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: authCode, codeVerifier: "w".repeat(64), redirectUri }),
  });
  assert.equal(wrongVerifier.status, 400);

  const tokenRes = await api("/v1/connect/token", {
    method: "POST",
    headers: { origin: APP_ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ code: authCode, codeVerifier: verifier, redirectUri }),
  });
  assert.equal(tokenRes.status, 200);
  assert.equal(tokenRes.headers.get("access-control-allow-origin"), APP_ORIGIN);
  const { token: clientToken } = v.parse(
    v.object({ token: v.string(), expiresAt: v.number() }),
    await tokenRes.json(),
  );

  const replayCode = await api("/v1/connect/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: authCode, codeVerifier: verifier, redirectUri }),
  });
  assert.equal(replayCode.status, 400);

  const discovered = await api("/v1/connect/servers", {
    headers: { authorization: `Bearer ${clientToken}` },
  });
  assert.equal(discovered.status, 200);
  const discoveredBody = v.parse(
    v.object({
      account: v.object({ id: v.string(), handle: v.nullable(v.string()) }),
      servers: v.array(
        v.object({
          instanceId: v.string(),
          name: v.string(),
          slug: v.string(),
          connectUrl: v.string(),
          online: v.boolean(),
          isOwner: v.boolean(),
          localUserName: v.string(),
        }),
      ),
    }),
    await discovered.json(),
  );
  assert.equal(discoveredBody.account.handle, "house_owner");
  assert.equal(discoveredBody.servers.length, 1);
  assert.equal(discoveredBody.servers[0]?.online, true);
  assert.equal(discoveredBody.servers[0]?.isOwner, true);
  assert.equal(discoveredBody.servers[0]?.connectUrl, "https://family-box.aurral.dev");

  const assertionRes = await api("/v1/connect/assertions", {
    method: "POST",
    headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
    body: JSON.stringify({ instanceId: inst.instanceId }),
  });
  assert.equal(assertionRes.status, 200);
  const { token: assertionJwt } = v.parse(
    v.object({ token: v.string(), expiresAt: v.number(), connectUrl: v.string() }),
    await assertionRes.json(),
  );
  const jwks2 = parseConnectJwks(await (await api("/v1/connect/keys")).json());
  assert.ok(jwks2);
  const verifiedAssertion = await verifyConnectToken(assertionJwt, jwks2.keys, parseAuthAssertion, {
    expectedIss: ORIGIN,
    expectedAud: inst.instanceId,
  });
  assert.ok(verifiedAssertion);
  assert.equal(verifiedAssertion.sub, owner.accountId);
  assert.equal(verifiedAssertion.handle, "house_owner");
  const tokenCreatedAt = await db
    .prepare("SELECT created_at FROM connect_client_tokens WHERE token_hash = ?")
    .bind(await sha256Hex(clientToken))
    .first<number>("created_at");
  assert.ok(tokenCreatedAt);
  assert.equal(verifiedAssertion.auth_time, Math.floor(tokenCreatedAt / 1000));

  const members: { accountId: string; jar: Map<string, string> }[] = [];
  for (let index = 1; index <= 10; index += 1) {
    const member = await createAccount(7300 + index, `member_${index}`);
    await linkServer(
      member.accountId,
      inst.instanceId,
      `user${index}`,
      `hl_m${index}_`,
      2000 + index,
    );
    members.push(member);
  }

  const getMemberToken = async (jar: Map<string, string>) => {
    const post = await form("/connect/authorize", jar, {
      client_id: "hosted",
      redirect_uri: redirectUri,
      code_challenge: challenge,
      state: "member-state",
    });
    const code = new URL(post.headers.get("location") ?? "").searchParams.get("code") ?? "";
    const tok = await api("/v1/connect/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, codeVerifier: verifier, redirectUri }),
    });
    return v.parse(v.object({ token: v.string() }), await tok.json()).token;
  };

  const ninthMemberToken = await getMemberToken(members[8]!.jar);
  const ninthAssertion = await api("/v1/connect/assertions", {
    method: "POST",
    headers: { authorization: `Bearer ${ninthMemberToken}`, "content-type": "application/json" },
    body: JSON.stringify({ instanceId: inst.instanceId }),
  });
  assert.equal(ninthAssertion.status, 200);

  const tenthMemberToken = await getMemberToken(members[9]!.jar);
  const tenthDiscovery = await api("/v1/connect/servers", {
    headers: { authorization: `Bearer ${tenthMemberToken}` },
  });
  assert.deepEqual(
    v.parse(v.object({ servers: v.array(v.unknown()) }), await tenthDiscovery.json()).servers,
    [],
  );
  const tenthAssertion = await api("/v1/connect/assertions", {
    method: "POST",
    headers: { authorization: `Bearer ${tenthMemberToken}`, "content-type": "application/json" },
    body: JSON.stringify({ instanceId: inst.instanceId }),
  });
  assert.equal(tenthAssertion.status, 403);
  assert.deepEqual(await tenthAssertion.json(), { error: "server_user_limit_reached" });

  assert.equal(
    (
      await api("/v1/connect/sign-out", {
        method: "POST",
        headers: { authorization: `Bearer ${clientToken}` },
      })
    ).status,
    204,
  );
  assert.equal(
    (await api("/v1/connect/servers", { headers: { authorization: `Bearer ${clientToken}` } }))
      .status,
    401,
  );
});

test("Connect client token approves a pending server link code once without a second browser flow", async () => {
  await reset();
  const { jar } = await createAccount(7901, "desktop_link");
  const verifier = "v".repeat(48);
  const challenge = await sha256Base64Url(verifier);
  const redirectUri = "http://127.0.0.1:43210/connect/callback";
  const approvePost = await form("/connect/authorize", jar, {
    client_id: "desktop",
    redirect_uri: redirectUri,
    code_challenge: challenge,
    state: "state-desktop-link",
  });
  assert.equal(approvePost.status, 302);
  const authCode =
    new URL(approvePost.headers.get("location") ?? "").searchParams.get("code") ?? "";
  const exchanged = await api("/v1/connect/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: authCode, codeVerifier: verifier, redirectUri }),
  });
  assert.equal(exchanged.status, 200);
  const { token: clientToken } = v.parse(v.object({ token: v.string() }), await exchanged.json());

  const inst = makeInstance(99);
  const serverLinkToken = "desktop-auto-link-token".padEnd(43, "a").slice(0, 43);
  const started = await startLink(db, {
    instanceId: inst.instanceId,
    userName: "admin",
    tokenHash: await sha256Hex(serverLinkToken),
  });
  assert.ok(started);

  const unauth = await api("/v1/connect/links/approve", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: started.userCode }),
  });
  assert.equal(unauth.status, 401);

  const invalid = await api("/v1/connect/links/approve", {
    method: "POST",
    headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
    body: JSON.stringify({ code: "1234" }),
  });
  assert.equal(invalid.status, 400);

  const beforeServers = await api("/v1/connect/servers", {
    headers: { authorization: `Bearer ${clientToken}` },
  });
  assert.equal(beforeServers.status, 200);
  assert.deepEqual(
    v.parse(
      v.object({ hasLinkedServers: v.boolean(), servers: v.array(v.unknown()) }),
      await beforeServers.json(),
    ),
    { hasLinkedServers: false, servers: [] },
  );

  const approved = await api("/v1/connect/links/approve", {
    method: "POST",
    headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
    body: JSON.stringify({ code: started.userCode }),
  });
  assert.equal(approved.status, 200);
  assert.deepEqual(await approved.json(), { ok: true });

  const afterServers = await api("/v1/connect/servers", {
    headers: { authorization: `Bearer ${clientToken}` },
  });
  assert.equal(afterServers.status, 200);
  assert.deepEqual(
    v.parse(
      v.object({ hasLinkedServers: v.boolean(), servers: v.array(v.unknown()) }),
      await afterServers.json(),
    ),
    { hasLinkedServers: true, servers: [] },
  );

  const linkCheck = await api("/v1/link", {
    headers: { authorization: `Bearer ${serverLinkToken}` },
  });
  assert.equal(linkCheck.status, 200);
  const linkBody = v.parse(
    v.object({ status: v.literal("linked"), handle: v.string(), accountId: v.string() }),
    await linkCheck.json(),
  );
  assert.equal(linkBody.handle, "desktop_link");

  const replayed = await api("/v1/connect/links/approve", {
    method: "POST",
    headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
    body: JSON.stringify({ code: started.userCode }),
  });
  assert.equal(replayed.status, 404);
});

test("connect account suggests available handle slug and client token can remove an owned server", async () => {
  await reset();
  const owner = await createAccount(7910, "lee_kelly");
  const other = await createAccount(7911, "other_user");
  const instA = makeInstance(101);
  const instB = makeInstance(102);
  const linkA = await linkServer(owner.accountId, instA.instanceId, "lee", "sugA_");
  const linkB = await linkServer(owner.accountId, instB.instanceId, "lee", "sugB_");

  const firstAccount = await api("/v1/connect/account", {
    headers: { authorization: `Bearer ${linkA}` },
  });
  assert.equal(firstAccount.status, 200);
  const firstBody = v.parse(
    v.object({ suggestedSlug: v.nullable(v.string()) }),
    await firstAccount.json(),
  );
  assert.equal(firstBody.suggestedSlug, "lee-kelly");

  assert.equal(
    (
      await api("/v1/connect/servers", {
        method: "POST",
        headers: { authorization: `Bearer ${linkA}`, "content-type": "application/json" },
        body: JSON.stringify({ ...instA, slug: "lee-kelly", name: "MacBook", startTrial: true }),
      })
    ).status,
    201,
  );

  const secondAccount = await api("/v1/connect/account", {
    headers: { authorization: `Bearer ${linkB}` },
  });
  assert.equal(secondAccount.status, 200);
  const secondBody = v.parse(
    v.object({ suggestedSlug: v.nullable(v.string()) }),
    await secondAccount.json(),
  );
  assert.equal(secondBody.suggestedSlug, "lee-kelly-2");

  const mintClientToken = async (jar: Map<string, string>, state: string) => {
    const verifier = `${state}${"v".repeat(48)}`.slice(0, 48);
    const challenge = await sha256Base64Url(verifier);
    const redirectUri = "http://127.0.0.1:43211/connect/callback";
    const approvePost = await form("/connect/authorize", jar, {
      client_id: "desktop",
      redirect_uri: redirectUri,
      code_challenge: challenge,
      state,
    });
    assert.equal(approvePost.status, 302);
    const authCode =
      new URL(approvePost.headers.get("location") ?? "").searchParams.get("code") ?? "";
    const exchanged = await api("/v1/connect/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: authCode, codeVerifier: verifier, redirectUri }),
    });
    assert.equal(exchanged.status, 200);
    return v.parse(v.object({ token: v.string() }), await exchanged.json()).token;
  };

  const ownerClientToken = await mintClientToken(owner.jar, "state-rm-owner");
  const otherClientToken = await mintClientToken(other.jar, "state-rm-other");

  const unauthDel = await api(`/v1/connect/servers/${instA.instanceId}`, {
    method: "DELETE",
    headers: { authorization: "Bearer bogus-token" },
  });
  assert.equal(unauthDel.status, 401);

  const forbiddenDel = await api(`/v1/connect/servers/${instA.instanceId}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${otherClientToken}` },
  });
  assert.equal(forbiddenDel.status, 403);

  const okDel = await api(`/v1/connect/servers/${instA.instanceId}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${ownerClientToken}` },
  });
  assert.equal(okDel.status, 204);

  const listed = await api("/v1/connect/servers", {
    headers: { authorization: `Bearer ${ownerClientToken}` },
  });
  assert.equal(listed.status, 200);
  const listedBody = v.parse(
    v.object({ servers: v.array(v.object({ instanceId: v.string() })) }),
    await listed.json(),
  );
  assert.deepEqual(listedBody.servers, []);
});

test("popup OAuth, handle_required link guard, and Manage Account client APIs", async () => {
  await reset();
  const selfOrigin = "https://music.myhome.example";
  const verifier = `popup-verifier-${"v".repeat(48)}`.slice(0, 48);
  const challenge = await sha256Base64Url(verifier);
  const redirectUri = `popup:${selfOrigin}`;

  assert.equal(isAllowedRedirectUri("web", redirectUri, APP_ORIGIN), true);
  assert.equal(isAllowedRedirectUri("web", "popup:javascript:alert(1)", APP_ORIGIN), false);

  githubId = 8101;
  const oauthStart = await api(
    `/account/sign-in/github?popup=1&origin=${encodeURIComponent(selfOrigin)}&code_challenge=${encodeURIComponent(challenge)}&state=popstate1`,
  );
  assert.equal(oauthStart.status, 302);
  const oauthLoc = new URL(oauthStart.headers.get("location") ?? "");
  const oauthState = oauthLoc.searchParams.get("state");
  assert.ok(oauthState);
  const jar = cookieJar(oauthStart);

  const oauthCb = await api(`/v1/auth/callback/github?code=code&state=${oauthState}`, {
    headers: { cookie: cookieHeader(jar) },
  });
  assert.equal(oauthCb.status, 302);
  const authedJar = cookieJar(oauthCb, jar);
  const nextLoc = oauthCb.headers.get("location") ?? "";
  assert.ok(nextLoc.includes("/account/popup-complete?tx="));

  const forgedDirect = await api(`/account/popup-complete?tx=forged`, {
    headers: { cookie: cookieHeader(authedJar) },
  });
  assert.equal(forgedDirect.status, 400);

  const approvePromptRes = await api(nextLoc, {
    headers: { cookie: cookieHeader(authedJar) },
  });
  assert.equal(approvePromptRes.status, 200);
  const approveHtml = await approvePromptRes.text();
  assert.match(approveHtml, /Continue to music\.myhome\.example/);
  assert.doesNotMatch(approveHtml, /aurral-connect-auth/);

  const txParam = new URL(nextLoc, ORIGIN).searchParams.get("tx") ?? "";
  const popupPageRes = await form("/account/popup-complete", authedJar, {
    tx: txParam,
    action: "approve",
  });
  assert.equal(popupPageRes.status, 200);
  const popupHtml = await popupPageRes.text();
  assert.match(popupHtml, /aurral-connect-auth/);
  assert.ok(popupHtml.includes(selfOrigin));
  const codeMatch = /"code":"([^"]+)"/.exec(popupHtml);
  assert.ok(codeMatch?.[1]);

  const replayPopup = await form("/account/popup-complete", authedJar, {
    tx: txParam,
    action: "approve",
  });
  assert.equal(replayPopup.status, 400);

  const tokenRes = await api("/v1/connect/token", {
    method: "POST",
    headers: { origin: selfOrigin, "content-type": "application/json" },
    body: JSON.stringify({
      code: codeMatch[1],
      codeVerifier: verifier,
      redirectUri,
    }),
  });
  assert.equal(tokenRes.status, 200);
  assert.equal(tokenRes.headers.get("access-control-allow-origin"), selfOrigin);
  const tokenBody = (await tokenRes.json()) as {
    token: string;
    account: { id: string; handle: string | null; provider: string | null };
  };
  assert.equal(tokenBody.account.handle, null);
  assert.equal(tokenBody.account.provider, "github");

  const inst = makeInstance(42);
  const startedLink = await startLink(db, {
    instanceId: inst.instanceId,
    userName: "lee",
    tokenHash: await sha256Hex("l".repeat(43)),
  });
  assert.ok(startedLink);

  const noHandleApprove = await api("/v1/connect/links/approve", {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokenBody.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ code: startedLink.userCode }),
  });
  assert.equal(noHandleApprove.status, 403);
  assert.equal(((await noHandleApprove.json()) as { error: string }).error, "handle_required");

  const claimed = await api("/v1/connect/handle", {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokenBody.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ handle: "popup_user" }),
  });
  assert.equal(claimed.status, 200);

  const approvedLink = await api("/v1/connect/links/approve", {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokenBody.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ code: startedLink.userCode }),
  });
  assert.equal(approvedLink.status, 200);

  const meRes = await api("/v1/connect/me", {
    headers: { authorization: `Bearer ${tokenBody.token}` },
  });
  assert.equal(meRes.status, 200);
  const meBody = (await meRes.json()) as {
    account: { id: string; handle: string | null; email: string | null; provider: string | null };
    links: Array<{ id: string; userName: string }>;
  };
  assert.equal(meBody.account.handle, "popup_user");
  assert.equal(meBody.account.provider, "github");
  assert.equal(meBody.links.length, 1);
  assert.equal(meBody.links[0]?.userName, "lee");

  const unlinkRes = await api(`/v1/connect/links/${meBody.links[0]?.id}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${tokenBody.token}` },
  });
  assert.equal(unlinkRes.status, 204);

  const meAfterUnlink = (await (
    await api("/v1/connect/me", {
      headers: { authorization: `Bearer ${tokenBody.token}` },
    })
  ).json()) as { links: unknown[] };
  assert.equal(meAfterUnlink.links.length, 0);

  const portalFallback = await api("/v1/connect/billing/portal", {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokenBody.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ returnUrl: `${selfOrigin}/settings/connect` }),
  });
  assert.equal(portalFallback.status, 200);
  const portalBody = (await portalFallback.json()) as { url: string };
  assert.match(portalBody.url, /^https:\/\//);

  const checkoutUnconfigured = await api("/v1/connect/billing/checkout", {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokenBody.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ plan: "monthly", returnUrl: `${selfOrigin}/settings/connect` }),
  });
  assert.equal(checkoutUnconfigured.status, 503);

  const badDelete = await api("/v1/connect/account", {
    method: "DELETE",
    headers: {
      authorization: `Bearer ${tokenBody.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ confirm: "wrong_handle" }),
  });
  assert.equal(badDelete.status, 400);

  const okDelete = await api("/v1/connect/account", {
    method: "DELETE",
    headers: {
      authorization: `Bearer ${tokenBody.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ confirm: "@popup_user" }),
  });
  assert.equal(okDelete.status, 204);

  const afterDeleteMe = await api("/v1/connect/me", {
    headers: { authorization: `Bearer ${tokenBody.token}` },
  });
  assert.equal(afterDeleteMe.status, 401);
});

test("desktop direct provider OAuth skips aurral.org approval page and redirects straight back to loopback", async () => {
  await reset();
  const redirectUri = "http://127.0.0.1:53219/connect/callback";
  const verifier = `desktop-verifier-${"v".repeat(48)}`.slice(0, 48);
  const challenge = await sha256Base64Url(verifier);

  githubId = 8201;
  const badRedirect = await api(
    `/account/sign-in/github?desktop=1&redirect_uri=${encodeURIComponent("https://evil.example/cb")}&code_challenge=${encodeURIComponent(challenge)}&state=deskstate0`,
  );
  assert.equal(badRedirect.status, 400);

  const oauthStart = await api(
    `/account/sign-in/github?desktop=1&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(challenge)}&state=deskstate1`,
  );
  assert.equal(oauthStart.status, 302);
  const oauthLoc = new URL(oauthStart.headers.get("location") ?? "");
  const oauthState = oauthLoc.searchParams.get("state");
  assert.ok(oauthState);
  const jar = cookieJar(oauthStart);

  const oauthCb = await api(`/v1/auth/callback/github?code=code&state=${oauthState}`, {
    headers: { cookie: cookieHeader(jar) },
  });
  assert.equal(oauthCb.status, 302);
  const authedJar = cookieJar(oauthCb, jar);
  const nextLoc = oauthCb.headers.get("location") ?? "";
  assert.ok(nextLoc.includes("/account/desktop-complete?tx="));

  const forgedComplete = await api(`/account/desktop-complete?tx=forged`, {
    headers: { cookie: cookieHeader(authedJar) },
  });
  assert.equal(forgedComplete.status, 400);

  const completeRes = await api(nextLoc, {
    headers: { cookie: cookieHeader(authedJar) },
  });
  assert.equal(completeRes.status, 302);
  const callbackLoc = new URL(completeRes.headers.get("location") ?? "");
  assert.equal(`${callbackLoc.origin}${callbackLoc.pathname}`, redirectUri);
  assert.equal(callbackLoc.searchParams.get("state"), "deskstate1");
  const authCode = callbackLoc.searchParams.get("code") ?? "";
  assert.ok(authCode.length > 10);

  const replayRes = await api(nextLoc, {
    headers: { cookie: cookieHeader(authedJar) },
  });
  assert.equal(replayRes.status, 400);

  const tokenRes = await api("/v1/connect/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: authCode, codeVerifier: verifier, redirectUri }),
  });
  assert.equal(tokenRes.status, 200);
  const tokenBody = (await tokenRes.json()) as { token: string; account: { provider: string } };
  assert.ok(tokenBody.token);
  assert.equal(tokenBody.account.provider, "github");
});

test("ticket refresh skips connect_servers write when lanHints are unchanged and CORS caches preflights for 2h", async () => {
  await reset();
  const owner = await createAccount(8301, "ticket_cache");
  const inst = makeInstance(120);
  const linkToken = await linkServer(owner.accountId, inst.instanceId, "lee", "tkt_");

  const reg = await api("/v1/connect/servers", {
    method: "POST",
    headers: { authorization: `Bearer ${linkToken}`, "content-type": "application/json" },
    body: JSON.stringify({
      ...inst,
      slug: "ticket-cache",
      name: "Cache Box",
      lanHints: ["http://192.168.1.50:2875"],
      startTrial: true,
    }),
  });
  assert.equal(reg.status, 201);

  const initialUpdatedAt = await db
    .prepare("SELECT updated_at FROM connect_servers WHERE instance_id = ?")
    .bind(inst.instanceId)
    .first<number>("updated_at");
  assert.ok(initialUpdatedAt !== null);

  await new Promise((resolve) => setTimeout(resolve, 10));
  const sameHints = await api("/v1/connect/ticket", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...inst, lanHints: ["http://192.168.1.50:2875/"] }),
  });
  assert.equal(sameHints.status, 200);
  const afterSameUpdatedAt = await db
    .prepare("SELECT updated_at FROM connect_servers WHERE instance_id = ?")
    .bind(inst.instanceId)
    .first<number>("updated_at");
  assert.equal(afterSameUpdatedAt, initialUpdatedAt);

  const changedHints = await api("/v1/connect/ticket", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...inst, lanHints: ["http://192.168.1.51:2875"] }),
  });
  assert.equal(changedHints.status, 200);
  const afterChanged = await db
    .prepare("SELECT lan_hints, updated_at FROM connect_servers WHERE instance_id = ?")
    .bind(inst.instanceId)
    .first<{ lan_hints: string; updated_at: number }>();
  assert.deepEqual(JSON.parse(afterChanged?.lan_hints ?? "[]"), ["http://192.168.1.51:2875"]);
  assert.ok((afterChanged?.updated_at ?? 0) > initialUpdatedAt);

  const preflight = await api("/v1/connect/servers", {
    method: "OPTIONS",
    headers: {
      origin: APP_ORIGIN,
      "access-control-request-method": "GET",
      "access-control-request-headers": "authorization",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-max-age"), "7200");
});
