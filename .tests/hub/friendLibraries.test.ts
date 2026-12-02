import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeEach, test, vi } from "vite-plus/test";
import {
  CONNECT_MAX_FRIEND_SHARES,
  generateEd25519KeyPair,
  parseFriendLibraryToken,
  verifyConnectToken,
} from "../../lib/connectTokens.ts";
import { approveLink, normalizeCode, startLink } from "../../hub/src/links.ts";
import { sha256Hex } from "../../hub/src/instances.ts";
import hub, { type Bindings } from "../../hub/src/index.ts";
import { localHub } from "../../hub/testing.ts";

const ORIGIN = "http://hub.test";
const keyPair = await generateEd25519KeyPair();
const local = await localHub();
const env: Bindings = {
  ...local.env,
  HUB_ORIGIN: ORIGIN,
  APP_ORIGIN: "https://music.aurral.org",
  CONNECT_DOMAIN: "aurral.dev",
  CONNECT_SIGNING_KEY: JSON.stringify(keyPair.privateJwk),
  AUTH_SECRET: "a-test-secret-that-is-long-enough-for-better-auth",
  GITHUB_CLIENT_ID: "github-client",
  GITHUB_CLIENT_SECRET: "github-secret",
};
afterAll(() => local.dispose());

const db = env.DB;
let githubId = 9001;

beforeEach(() => {
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.href === "https://github.com/login/oauth/access_token") {
      return Response.json({
        access_token: "gho_secret",
        token_type: "bearer",
        scope: "read:user",
      });
    }
    if (url.href === "https://api.github.com/user") {
      return Response.json({ id: githubId, login: `user${githubId}` });
    }
    return new Response(null, { status: 404 });
  });
});
afterEach(() => vi.unstubAllGlobals());

const api = (path: string, init?: RequestInit) => hub.request(`${ORIGIN}${path}`, init, env);

const cookieJar = (response: Response, jar = new Map<string, string>()) => {
  for (const cookie of response.headers.getSetCookie()) {
    const [pair = ""] = cookie.split(";");
    const [name = "", value = ""] = pair.split("=");
    if (value) jar.set(name, value);
    else jar.delete(name);
  }
  return jar;
};
const cookieHeader = (jar: Map<string, string>) =>
  [...jar].map(([name, value]) => `${name}=${value}`).join("; ");

const reset = () =>
  db.batch(
    [
      "library_shares",
      "connect_servers",
      "friends",
      "links",
      "instances",
      "handles",
      "accounts",
    ].map((table) => db.prepare(`DELETE FROM ${table}`)),
  );

async function createLinkedUser(handle: string, instanceId: string, tunnelUrl?: string) {
  githubId += 1;
  const start = await api("/account/sign-in/github");
  const state = new URL(start.headers.get("location") ?? "").searchParams.get("state");
  const jar = cookieJar(start);
  const callback = await api(`/v1/auth/callback/github?code=code&state=${state}`, {
    headers: { cookie: cookieHeader(jar) },
  });
  const authed = cookieJar(callback, jar);
  const claimed = await api("/account/handle", {
    method: "POST",
    headers: {
      cookie: cookieHeader(authed),
      origin: ORIGIN,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ handle }),
  });
  assert.equal(claimed.status, 302);
  const accountId = await db
    .prepare("SELECT account_id FROM handles WHERE handle = ?")
    .bind(handle)
    .first<string>("account_id");
  assert.ok(accountId);

  const token = randomBytes(32).toString("base64url");
  await db
    .prepare(
      "INSERT OR REPLACE INTO instances (id, secret_hash, tunnel_url, updated_at) VALUES (?, ?, ?, ?)",
    )
    .bind(instanceId, await sha256Hex("secret"), tunnelUrl ?? null, Date.now())
    .run();
  const started = await startLink(db, {
    instanceId,
    userName: handle,
    tokenHash: await sha256Hex(token),
  });
  assert.ok(started);
  const approved = await approveLink(db, normalizeCode(started.userCode)!, accountId);
  assert.equal(approved, true);
  return {
    accountId,
    handle,
    instanceId,
    token,
    headers: { Authorization: `Bearer ${token}` },
  };
}

async function befriend(
  a: { headers: Record<string, string>; handle: string },
  b: { headers: Record<string, string>; handle: string },
) {
  const first = await api(`/v1/friends/${b.handle}`, { method: "PUT", headers: a.headers });
  assert.equal(first.status, 200);
  const second = await api(`/v1/friends/${a.handle}`, { method: "PUT", headers: b.headers });
  assert.equal(second.status, 200);
}

test("send-and-accept one-way library sharing lifecycle and token minting", async () => {
  await reset();
  const maya = await createLinkedUser("maya", "inst-maya", "https://maya.trycloudflare.com");
  const devon = await createLinkedUser("devon", "inst-devon", "https://devon.trycloudflare.com");

  const notFriends = await api(`/v1/friend-libraries/${devon.handle}`, {
    method: "PUT",
    headers: maya.headers,
  });
  assert.equal(notFriends.status, 403);

  await befriend(maya, devon);

  const offerRes = await api(`/v1/friend-libraries/${devon.handle}`, {
    method: "PUT",
    headers: maya.headers,
  });
  assert.equal(offerRes.status, 200);
  const offer = (await offerRes.json()) as {
    id: string;
    handle: string;
    acceptedAt: number | null;
  };
  assert.equal(offer.handle, "devon");
  assert.equal(offer.acceptedAt, null);

  const preAcceptToken = await api(`/v1/friend-libraries/${offer.id}/token`, {
    method: "POST",
    headers: devon.headers,
  });
  assert.equal(preAcceptToken.status, 403);

  const devonList = (await (
    await api("/v1/friend-libraries", { headers: devon.headers })
  ).json()) as {
    incoming: { id: string; handle: string; acceptedAt: number | null; tunnelUrl: string | null }[];
    outgoing: unknown[];
  };
  assert.equal(devonList.incoming.length, 1);
  assert.equal(devonList.incoming[0]?.handle, "maya");
  assert.equal(devonList.incoming[0]?.acceptedAt, null);
  assert.equal(devonList.outgoing.length, 0);

  const acceptRes = await api(`/v1/friend-libraries/${offer.id}/accept`, {
    method: "POST",
    headers: devon.headers,
  });
  assert.equal(acceptRes.status, 200);
  const accepted = (await acceptRes.json()) as { id: string; acceptedAt: number | null };
  assert.ok(accepted.acceptedAt);

  const tokenRes = await api(`/v1/friend-libraries/${offer.id}/token`, {
    method: "POST",
    headers: devon.headers,
  });
  assert.equal(tokenRes.status, 200);
  const minted = (await tokenRes.json()) as {
    grantId: string;
    instanceId: string;
    tunnelUrl: string | null;
    token: string;
  };
  assert.equal(minted.instanceId, "inst-maya");
  assert.equal(minted.tunnelUrl, "https://maya.trycloudflare.com");

  const verified = await verifyConnectToken(
    minted.token,
    [keyPair.publicJwk],
    parseFriendLibraryToken,
    { expectedIss: ORIGIN, expectedAud: "inst-maya" },
  );
  assert.ok(verified);
  assert.equal(verified.sub, devon.accountId);
  assert.equal(verified.grantId, offer.id);

  const unfriend = await api(`/v1/friends/${devon.handle}`, {
    method: "DELETE",
    headers: maya.headers,
  });
  assert.equal(unfriend.status, 204);
  const afterUnfriend = await api(`/v1/friend-libraries/${offer.id}/token`, {
    method: "POST",
    headers: devon.headers,
  });
  assert.equal(afterUnfriend.status, 404);
});

test("Connect servers enforce the 5-friend share limit while quick-tunnel servers do not", async () => {
  await reset();
  const host = await createLinkedUser("hostuser", "inst-connect", "https://host.aurral.dev");
  await db
    .prepare(
      "INSERT INTO connect_servers (instance_id, owner_account_id, name, online, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)",
    )
    .bind(host.instanceId, host.accountId, "Host", Date.now(), Date.now())
    .run();

  const friends = [];
  for (let i = 0; i < CONNECT_MAX_FRIEND_SHARES + 1; i += 1) {
    const f = await createLinkedUser(`pal${i}`, `inst-pal-${i}`);
    await befriend(host, f);
    friends.push(f);
  }

  for (let i = 0; i < CONNECT_MAX_FRIEND_SHARES; i += 1) {
    const res = await api(`/v1/friend-libraries/${friends[i]!.handle}`, {
      method: "PUT",
      headers: host.headers,
    });
    assert.equal(res.status, 200);
  }

  const sixth = await api(`/v1/friend-libraries/${friends[CONNECT_MAX_FRIEND_SHARES]!.handle}`, {
    method: "PUT",
    headers: host.headers,
  });
  assert.equal(sixth.status, 403);
  assert.deepEqual(await sixth.json(), { error: "connect_limit_reached" });
});
