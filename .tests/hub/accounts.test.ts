import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import * as v from "valibot";
import { afterAll, afterEach, beforeEach, test, vi } from "vite-plus/test";
import { HANDLE_HOLD_MS, claimHandle, deleteAccount } from "../../hub/src/handles.ts";
import { creditKey } from "../../lib/publicPlaylist.ts";
import { shelf as publicationShelf } from "../../hub/src/publications.ts";
import { sha256Hex } from "../../hub/src/instances.ts";
import { LINK_CODE_MS, approveLink, linkStatus, startLink } from "../../hub/src/links.ts";
import { authorizeShareInstance } from "../../web/functions/_shareInstances.js";
import hub, { signInProviders, type Bindings } from "../../hub/src/index.ts";
import { localHub, missingAuthSchema } from "../../hub/testing.ts";

const ORIGIN = "http://hub.test";
const local = await localHub();
const env: Bindings = {
  ...local.env,
  HUB_ORIGIN: ORIGIN,
  AUTH_SECRET: "a-test-secret-that-is-long-enough-for-better-auth",
  GITHUB_CLIENT_ID: "github-client",
  GITHUB_CLIENT_SECRET: "github-secret",
  DISCORD_CLIENT_ID: "discord-client",
  DISCORD_CLIENT_SECRET: "discord-secret",
};
afterAll(() => local.dispose());

const db = env.DB;
let githubId = 4242;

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
      return Response.json({
        id: githubId,
        login: "lee",
        name: "Real Name",
        avatar_url: "https://avatars.example/4242",
      });
    }
    return new Response(null, { status: 404 });
  });
});
afterEach(() => vi.unstubAllGlobals());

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

async function signInWithGitHub() {
  const start = await hub.request(`${ORIGIN}/account/sign-in/github`, {}, env);
  assert.equal(start.status, 302);
  const state = new URL(start.headers.get("location") ?? "").searchParams.get("state");
  const jar = cookieJar(start);
  const callback = await hub.request(
    `${ORIGIN}/v1/auth/callback/github?code=code&state=${state}`,
    { headers: { cookie: cookieHeader(jar) } },
    env,
  );
  assert.equal(callback.headers.get("location"), "/account");
  return cookieJar(callback, jar);
}

const rows = async () => ({
  accounts: (await db.prepare("SELECT id, name, email, image FROM accounts").all()).results,
  identities: (
    await db
      .prepare(
        "SELECT provider, provider_account_id, access_token, refresh_token, id_token, scope FROM identities",
      )
      .all()
  ).results,
  sessions: (await db.prepare("SELECT user_agent, ip_address FROM sessions").all()).results,
});

const reset = () =>
  db.batch(
    [
      "listening",
      "friends",
      "publications",
      "sign_in_requests",
      "links",
      "instances",
      "handles",
      "accounts",
    ].map((table) => db.prepare(`DELETE FROM ${table}`)),
  );

test("schema in the migrations matches what better-auth expects", async () => {
  assert.deepEqual(await missingAuthSchema(env), []);
});

test("signing in with GitHub keeps only the provider account ID, on every sign-in", async () => {
  await reset();
  await signInWithGitHub();
  await signInWithGitHub();
  const stored = await rows();
  assert.equal(stored.accounts.length, 1);
  assert.deepEqual(
    stored.accounts.map(({ name, email, image }) => ({ name, email, image })),
    [{ name: "", email: "github-4242@users.aurral.org", image: null }],
  );
  assert.deepEqual(stored.identities, [
    {
      provider: "github",
      provider_account_id: "4242",
      access_token: null,
      refresh_token: null,
      id_token: null,
      scope: null,
    },
  ]);
  assert.ok(stored.sessions.every((session) => !session.user_agent && !session.ip_address));

  const [deleted] = stored.accounts;
  await deleteAccount(db, String(deleted?.id));
  assert.deepEqual(await rows(), { accounts: [], identities: [], sessions: [] });
  await signInWithGitHub();
  const fresh = await rows();
  assert.equal(fresh.accounts.length, 1);
  assert.notEqual(fresh.accounts[0]?.id, deleted?.id);
});

test("a sign-up cut off before its identity was saved finishes on the next sign-in", async () => {
  await reset();
  const now = new Date().toISOString();
  await db
    .prepare(
      "INSERT INTO accounts (id, name, email, email_verified, created_at, updated_at) VALUES ('orphan', '', ?, 1, ?, ?)",
    )
    .bind("github-4242@users.aurral.org", now, now)
    .run();
  await signInWithGitHub();
  const stored = await rows();
  assert.deepEqual(
    stored.accounts.map(({ id }) => id),
    ["orphan"],
  );
  assert.equal(stored.identities.length, 1);
  assert.equal(stored.identities[0]?.access_token, null);
});

test("routes that would store provider tokens or edit the account are off", async () => {
  const jar = await signInWithGitHub();
  for (const path of ["/link-social", "/unlink-account", "/update-user"]) {
    const response = await hub.request(
      `${ORIGIN}/v1/auth${path}`,
      {
        method: "POST",
        headers: { cookie: cookieHeader(jar), origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ provider: "github", name: "x" }),
      },
      env,
    );
    assert.equal(response.status, 404, path);
  }
});

test("only configured providers sign in unless Eden configures its own provider", () => {
  assert.deepEqual(signInProviders(env), ["github", "discord"]);
  assert.deepEqual(
    signInProviders({ ...env, GOOGLE_CLIENT_ID: "g-id", GOOGLE_CLIENT_SECRET: "g-secret" }),
    ["google", "github", "discord"],
  );
  assert.deepEqual(signInProviders({ ...env, GITHUB_CLIENT_ID: undefined }), ["discord"]);
  assert.deepEqual(signInProviders({ ...env, EDEN_OIDC_ISSUER: "http://127.0.0.1:1" }), [
    "github",
    "discord",
    "eden",
  ]);
});

test("handles follow the rules, belong to one account, and stay held after the account is deleted", async () => {
  await reset();
  const now = new Date().toISOString();
  await db.batch(
    ["a", "b"].map((id) =>
      db
        .prepare(
          "INSERT INTO accounts (id, name, email, email_verified, created_at, updated_at) VALUES (?, '', ?, 1, ?, ?)",
        )
        .bind(id, `test-${id}@users.aurral.org`, now, now),
    ),
  );
  const cases: [string, string, string][] = [
    ["a", "ab", "invalid"],
    ["a", "has space", "invalid"],
    ["a", "admin", "reserved"],
    ["a", "aurral_fan", "reserved"],
    ["a", "@LklyNet", "reserved"],
    ["a", "lklynet_official", "reserved"],
    ["a", "@Lee_K", "claimed"],
    ["a", "second", "taken"],
    ["b", "LEE_K", "taken"],
  ];
  for (const [account, input, expected] of cases) {
    assert.equal(await claimHandle(db, account, input), expected, input);
  }
  const deletedAt = Date.now();
  await deleteAccount(db, "a", deletedAt);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM accounts").first("n")) ?? 0, 1);
  assert.equal(await claimHandle(db, "b", "lee_k", deletedAt + HANDLE_HOLD_MS - 1), "taken");
  assert.equal(await claimHandle(db, "b", "lee_k", deletedAt + HANDLE_HOLD_MS), "claimed");
});

test("visiting the account page renews a session that is close to expiring", async () => {
  await reset();
  const jar = await signInWithGitHub();
  const soon = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
  await db.prepare("UPDATE sessions SET expires_at = ?").bind(soon).run();
  const page = await hub.request(
    `${ORIGIN}/account`,
    { headers: { cookie: cookieHeader(jar) } },
    env,
  );
  const renewed = page.headers.getSetCookie().find((cookie) => cookie.includes("session_token="));
  assert.match(renewed ?? "", /Max-Age=604800/);
});

test("account forms refuse posts from another origin", async () => {
  const jar = await signInWithGitHub();
  const post = (origin: string) =>
    hub.request(
      `${ORIGIN}/account/sign-out`,
      {
        method: "POST",
        headers: {
          cookie: cookieHeader(jar),
          origin,
          "content-type": "application/x-www-form-urlencoded",
        },
      },
      env,
    );
  assert.equal((await post("https://evil.example")).status, 403);
  assert.equal((await post(ORIGIN)).status, 302);
});

const INSTANCE = { instanceId: "inst_aaaaaaaaaaa", secret: "s".repeat(43) };
const linkToken = "t".repeat(43);

const api = (path: string, init: RequestInit = {}) => hub.request(`${ORIGIN}${path}`, init, env);
const form = (path: string, jar: Map<string, string>, fields: Record<string, string>) =>
  api(path, {
    method: "POST",
    headers: {
      cookie: cookieHeader(jar),
      origin: ORIGIN,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(fields),
  });
const startServerLink = async (secret = INSTANCE.secret) =>
  api("/v1/links", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...INSTANCE, secret, token: linkToken, userName: "lee\u0000 " }),
  });
const serverStatus = async () =>
  api("/v1/link", { headers: { authorization: `Bearer ${linkToken}` } });

test("a server links a user once a signed-in account approves its code, and either side can undo it", async () => {
  await reset();
  githubId = 4242;
  assert.equal(await authorizeShareInstance(db, INSTANCE.instanceId, INSTANCE.secret), true);
  assert.equal((await startServerLink("x".repeat(43))).status, 403);

  const started = await startServerLink();
  assert.equal(started.status, 201);
  const { userCode } = v.parse(v.object({ userCode: v.string() }), await started.json());
  assert.ok(v.is(v.object({ status: v.literal("pending") }), await (await serverStatus()).json()));

  const signedOut = await api(`/link?code=${userCode.toLowerCase()}`);
  assert.match(
    await signedOut.text(),
    new RegExp(`sign-in/github\\?code=${userCode.replace("-", "")}`),
  );

  const jar = await signInWithGitHub();
  const code = userCode.replace("-", "");
  const claimed = await form("/account/handle", jar, { handle: "lee_k", code });
  assert.equal(claimed.headers.get("location"), `/link?code=${code}`);
  const confirm = await (
    await api(`/link?code=${code}`, { headers: { cookie: cookieHeader(jar) } })
  ).text();
  assert.match(confirm, /Link local account lee to @lee_k\?/);

  assert.equal((await form("/link", jar, { code })).headers.get("location"), "/account?linked=1");
  assert.equal((await form("/link", jar, { code })).status, 404);
  const linkedAccountPage = await (
    await api("/account?linked=1", { headers: { cookie: cookieHeader(jar) } })
  ).text();
  assert.match(linkedAccountPage, /Linked! You can return to your Aurral tab/);
  const linkedAccountId = await db
    .prepare("SELECT account_id FROM links")
    .first<string>("account_id");
  assert.deepEqual(await (await serverStatus()).json(), {
    status: "linked",
    handle: "lee_k",
    accountId: linkedAccountId,
  });

  const linkId = await db.prepare("SELECT id FROM links").first<string>("id");
  const unlinkConfirm = await (
    await api(`/account/unlink/${linkId}`, { headers: { cookie: cookieHeader(jar) } })
  ).text();
  assert.match(unlinkConfirm, /set a local password there first/i);
  const deleteConfirm = await (
    await api("/account/delete", { headers: { cookie: cookieHeader(jar) } })
  ).text();
  assert.match(deleteConfirm, /set a local password there first/i);
  githubId = 5151;
  const stranger = await signInWithGitHub();
  await form(`/account/unlink/${linkId}`, stranger, {});
  assert.equal((await serverStatus()).status, 200);
  await form(`/account/unlink/${linkId}`, jar, {});
  const revoked = await serverStatus();
  assert.equal(revoked.status, 401);
  assert.deepEqual(await revoked.text(), JSON.stringify({ error: "link_revoked" }));

  await startServerLink();
  const tokenHash = await sha256Hex(linkToken);
  const revoke = (secret: string) =>
    api("/v1/links/revoke", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...INSTANCE, secret, tokenHash }),
    });
  assert.equal((await revoke("x".repeat(43))).status, 403);
  assert.equal((await revoke(INSTANCE.secret)).status, 204);
  assert.equal((await serverStatus()).status, 401);
});

test("linked servers add friends by handle, both asking makes friends, friends see what each other plays, and either side ends it", async () => {
  await reset();
  const now = new Date().toISOString();
  const tokens = { ann: "a".repeat(43), bob: "b".repeat(43) };
  for (const [handle, token] of Object.entries(tokens)) {
    await db
      .prepare(
        "INSERT INTO accounts (id, name, email, email_verified, created_at, updated_at) VALUES (?, '', ?, 1, ?, ?)",
      )
      .bind(handle, `test-${handle}@users.aurral.org`, now, now)
      .run();
    await claimHandle(db, handle, handle);
    await db
      .prepare(
        "INSERT INTO links (id, instance_id, user_name, token_hash, account_id, linked_at) VALUES (?, 'inst', ?, ?, ?, 1)",
      )
      .bind(handle, handle, await sha256Hex(token), handle)
      .run();
  }
  const friends = (token: string, method = "GET", handle = "") =>
    api(`/v1/friends${handle && `/${handle}`}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
    });
  const timed = v.object({
    handle: v.string(),
    sentAt: v.nullable(v.number()),
    receivedAt: v.nullable(v.number()),
  });
  const listsSchema = v.object({
    friends: v.array(v.looseObject(timed.entries)),
    incoming: v.array(timed),
    outgoing: v.array(timed),
  });
  const timesOf = async (token: string) =>
    v.parse(listsSchema, await (await friends(token)).json());
  const lists = async (token: string) => {
    const untimed = <Row extends { sentAt: unknown; receivedAt: unknown }>(rows: Row[]) =>
      rows.map(({ sentAt: _sent, receivedAt: _received, ...row }) => row);
    const { friends: mutual, incoming, outgoing } = await timesOf(token);
    return { friends: untimed(mutual), incoming: untimed(incoming), outgoing: untimed(outgoing) };
  };
  const rowCount = async () =>
    (await db.prepare("SELECT COUNT(*) AS n FROM friends").first("n")) ?? 0;

  assert.equal((await friends("x".repeat(43))).status, 401);
  assert.equal((await friends(tokens.ann, "PUT", "nobody")).status, 404);
  assert.equal((await friends(tokens.ann, "PUT", "ANN")).status, 422);
  assert.deepEqual(await (await friends(tokens.ann, "PUT", "Bob")).json(), { status: "sent" });
  assert.deepEqual(await lists(tokens.ann), {
    friends: [],
    incoming: [],
    outgoing: [{ handle: "bob" }],
  });
  assert.deepEqual(await lists(tokens.bob), {
    friends: [],
    incoming: [{ handle: "ann" }],
    outgoing: [],
  });

  const share = (
    link: string,
    nowPlaying: object | null,
    until: number,
    top: object,
    at: number,
    blend: string[] = [],
    playedAt: number | null = null,
  ) =>
    db
      .prepare(
        "INSERT INTO listening (link_id, now_playing, played_at, playing_until, top_plays, top_plays_at, blend_tracks) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        link,
        nowPlaying && JSON.stringify(nowPlaying),
        playedAt,
        until,
        JSON.stringify(top),
        at,
        blend.length
          ? JSON.stringify(blend.map((title) => ({ title, artist: "Radiohead" })))
          : null,
      )
      .run();
  const blendTracks = (token: string) =>
    api("/v1/friends/blend-tracks", { headers: { authorization: `Bearer ${token}` } });
  const time = Date.now();
  const radiohead = "a74b1b7f-71a5-4011-9441-d0b5e4122711";
  const top = (plays: number, artists = 1) => ({
    artists: [{ name: "Radiohead", plays, mbid: radiohead }],
    albums: [],
    tracks: [{ title: "Nude", artist: "Radiohead", plays }],
    stats: {
      plays,
      minutes: plays * 4,
      artists,
      hours: Array.from({ length: 24 }, (_, hour) => (hour === 20 ? plays : 0)),
    },
  });
  await share(
    "bob",
    { title: "Nude", artist: "Radiohead", album: null, albumMbid: radiohead },
    time + 60_000,
    top(3),
    time,
    ["Nude", "Reckoner"],
  );
  assert.deepEqual(await (await blendTracks(tokens.ann)).json(), { friends: [] });
  assert.deepEqual(await lists(tokens.ann), {
    friends: [],
    incoming: [],
    outgoing: [{ handle: "bob" }],
  });

  const requested = (await timesOf(tokens.bob)).incoming[0]?.receivedAt;
  assert.equal(typeof requested, "number");
  assert.deepEqual(await (await friends(tokens.bob, "PUT", "ann")).json(), { status: "friends" });
  const accepted = (await timesOf(tokens.ann)).friends[0];
  assert.ok(accepted);
  assert.equal(accepted.sentAt, requested);
  assert.ok(Number(accepted.receivedAt) >= Number(requested));
  await db
    .prepare(
      "INSERT INTO links (id, instance_id, user_name, token_hash, account_id, linked_at) VALUES ('bob-2', 'inst', 'bob', 'h2', 'bob', 1), ('bob-3', 'inst', 'bob', 'h3', 'bob', 1)",
    )
    .run();
  await share(
    "bob-2",
    { title: "Old", artist: "Radiohead", album: null },
    time - 1,
    {
      ...top(2, 2),
      artists: [
        { name: "radiohead", plays: 2 },
        { name: "Björk", plays: 4 },
      ],
    },
    time - 1,
    ["nude", "Lucky"],
    time - 300_000,
  );
  await share("bob-3", null, 0, top(50), time - 8 * 86_400_000, ["Creep"]);
  assert.deepEqual(await (await blendTracks(tokens.ann)).json(), {
    friends: [
      {
        handle: "bob",
        tracks: ["Nude", "Reckoner", "Lucky"].map((title) => ({ title, artist: "Radiohead" })),
      },
    ],
  });
  assert.deepEqual(await (await blendTracks(tokens.bob)).json(), { friends: [] });
  assert.deepEqual(await lists(tokens.ann), {
    friends: [
      {
        handle: "bob",
        nowPlaying: { title: "Nude", artist: "Radiohead", album: null, albumMbid: radiohead },
        lastPlayed: { title: "Old", artist: "Radiohead", album: null, at: time - 300_000 },
        topPlays: {
          stats: {
            plays: 5,
            minutes: 20,
            artists: 2,
            hours: Array.from({ length: 24 }, (_, hour) => (hour === 20 ? 5 : 0)),
          },
          artists: [
            { name: "Radiohead", plays: 5, mbid: radiohead },
            { name: "Björk", plays: 4 },
          ],
          albums: [],
          tracks: [{ title: "Nude", artist: "Radiohead", plays: 5 }],
        },
      },
    ],
    incoming: [],
    outgoing: [],
  });
  assert.deepEqual(await lists(tokens.bob), {
    friends: [{ handle: "ann", nowPlaying: null, lastPlayed: null, topPlays: null }],
    incoming: [],
    outgoing: [],
  });

  assert.equal((await friends(tokens.bob, "DELETE", "ann")).status, 204);
  assert.equal(await rowCount(), 0);
  assert.equal((await friends(tokens.bob, "PUT", "ann")).status, 200);
  await friends(tokens.ann, "DELETE", "bob");
  assert.equal(await rowCount(), 0);

  assert.equal((await friends(tokens.bob, "PUT", "ann")).status, 200);
  assert.equal(await rowCount(), 1);
  await deleteAccount(db, "bob");
  assert.equal(await rowCount(), 0);
});

test("a linked server shares now playing and top plays, and they leave with the link", async () => {
  await reset();
  githubId = 4242;
  const jar = await signInWithGitHub();
  await startServerLink();
  const code = await db.prepare("SELECT user_code FROM links").first<string>("user_code");
  assert.ok(code);
  await form("/account/handle", jar, { handle: "lee_k", code });
  await form("/link", jar, { code });
  const share = (path: string, method: string, body?: unknown) =>
    api(`/v1/listening${path}`, {
      method,
      headers: { authorization: `Bearer ${linkToken}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const stored = () =>
    db
      .prepare(
        "SELECT now_playing, played_at, playing_until, top_plays, blend_tracks FROM listening",
      )
      .first<{
        now_playing: string | null;
        played_at: number;
        playing_until: number;
        top_plays: string | null;
        blend_tracks: string | null;
      }>();

  const before = Date.now();
  const inRainbows = "6e335887-60ba-38f0-95af-fae7774336bf";
  const track = {
    title: " Reckoner ",
    artist: "Radiohead",
    album: "In Rainbows",
    albumMbid: inRainbows,
    durationMs: 290_000,
  };
  assert.equal((await share("/now-playing", "PUT", track)).status, 204);
  const top = {
    artists: [{ name: "Radiohead", plays: 12 }],
    albums: [{ title: "In Rainbows", artist: "Radiohead", plays: 9 }],
    tracks: [{ title: "Reckoner", artist: "Radiohead", plays: 4 }],
  };
  const blendTracks = Array.from({ length: 100 }, (_, index) => ({
    title: `Track ${index}`,
    artist: "Radiohead",
  }));
  assert.equal((await share("/top-plays", "PUT", { ...top, blendTracks })).status, 204);
  const shared = await stored();
  assert.deepEqual(JSON.parse(shared?.now_playing ?? ""), {
    title: "Reckoner",
    artist: "Radiohead",
    album: "In Rainbows",
    albumMbid: inRainbows,
  });
  assert.ok(shared && shared.played_at >= before);
  assert.equal(shared.playing_until, shared.played_at + 290_000);
  assert.deepEqual(JSON.parse(shared?.top_plays ?? ""), top);
  assert.deepEqual(JSON.parse(shared?.blend_tracks ?? ""), blendTracks);

  const tooMany = { ...top, tracks: Array.from({ length: 11 }, () => top.tracks[0]) };
  assert.equal((await share("/top-plays", "PUT", tooMany)).status, 400);
  const tooManyBlend = { ...top, blendTracks: [...blendTracks, blendTracks[0]] };
  assert.equal((await share("/top-plays", "PUT", tooManyBlend)).status, 400);
  assert.equal((await share("/top-plays", "PUT", top)).status, 204);
  assert.equal((await stored())?.blend_tracks, null);
  const notMbid = { ...top, artists: [{ name: "Radiohead", plays: 12, mbid: "12" }] };
  assert.equal((await share("/top-plays", "PUT", notMbid)).status, 400);
  assert.equal((await share("", "DELETE")).status, 204);
  assert.equal(await stored(), null);

  await share("/now-playing", "PUT", track);
  const linkId = await db.prepare("SELECT id FROM links").first<string>("id");
  await form(`/account/unlink/${linkId}`, jar, {});
  assert.equal(await stored(), null);
  assert.equal((await share("/now-playing", "PUT", track)).status, 401);
});

test("a code approves one account once and only before it expires", async () => {
  await reset();
  const now = Date.now();
  const expired = now + LINK_CODE_MS;
  await db.batch(
    ["a", "b"].map((id) =>
      db
        .prepare(
          "INSERT INTO accounts (id, name, email, email_verified, created_at, updated_at) VALUES (?, '', ?, 1, ?, ?)",
        )
        .bind(
          id,
          `test-${id}@users.aurral.org`,
          new Date(now).toISOString(),
          new Date(now).toISOString(),
        ),
    ),
  );
  const link = { instanceId: INSTANCE.instanceId, userName: "lee" };
  const first = await startLink(db, { ...link, tokenHash: "aa" }, now);
  const late = await startLink(db, { ...link, tokenHash: "bb" }, now);
  const code = (started: typeof first) => started?.userCode.replace("-", "") ?? "";

  const approvals = await Promise.all(
    ["a", "b"].map((account) => approveLink(db, code(first), account, now + 1)),
  );
  assert.deepEqual(approvals.toSorted(), [false, true]);
  assert.equal(await approveLink(db, code(late), "a", expired), false);
  assert.equal(await linkStatus(db, "bb", expired), null);
});

test("a linked server publishes playlists to the shelf, and they leave with the link", async () => {
  await reset();
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        "INSERT INTO accounts (id, name, email, email_verified, created_at, updated_at) VALUES ('lee', '', 'lee@users.aurral.org', 1, ?, ?)",
      )
      .bind(now, now),
    db.prepare("INSERT INTO handles (handle, account_id) VALUES ('lee_k', 'lee')"),
    db
      .prepare(
        "INSERT INTO links (id, instance_id, user_name, token_hash, account_id, linked_at) VALUES ('link', ?, 'lee', ?, 'lee', 1)",
      )
      .bind(INSTANCE.instanceId, await sha256Hex(linkToken)),
  ]);
  const namesakes = [
    "8effa06b-1367-4e44-ac92-669edd5bc454",
    "5b11f4ce-a62d-471e-81fc-a69a8278c7da",
  ];
  const track = { title: "Song", artistName: "Band", path: "tracks/1/2", size: 9, format: "flac" };
  const send = (method: string, path: string, title: string, token = linkToken) =>
    api(path, {
      method,
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({
        ref: title,
        manifest: {
          kind: "playlist",
          title,
          tracks: [
            { ...track, artistMbid: namesakes[0] },
            { ...track, title: "Second", artistMbid: namesakes[1] },
            { ...track, artistName: "Another" },
          ],
        },
      }),
    });
  const idOf = async (response: Response) =>
    v.parse(v.object({ id: v.string() }), await response.json()).id;
  const listed = v.object({
    playlists: v.array(
      v.object({
        id: v.string(),
        title: v.string(),
        handle: v.string(),
        artist: v.nullable(v.string()),
        artists: v.optional(v.array(v.string())),
      }),
    ),
  });
  const shelf = async () => v.parse(listed, await (await api("/v1/playlists")).json()).playlists;
  const profile = async (handle: string) => {
    const response = await api(`/v1/profiles/${handle}`);
    if (!response.ok) return response.status;
    const body = v.parse(
      v.strictObject({ handle: v.string(), playlists: listed.entries.playlists }),
      await response.json(),
    );
    return body.playlists.map(({ title, handle: owner }) => `${owner}:${title}`);
  };

  assert.equal((await send("POST", "/v1/publications", "fuck this")).status, 422);
  assert.equal((await send("POST", "/v1/publications", "Late", "u".repeat(43))).status, 401);
  const ids = [];
  for (const title of ["One", "Two", "Three", "Late night"]) {
    const created = await send("POST", "/v1/publications", title);
    assert.equal(created.status, 201);
    ids.push(await idOf(created));
  }
  assert.equal(await idOf(await send("POST", "/v1/publications", "Two")), ids[1]);
  const latest = ids.at(-1) ?? "";
  assert.deepEqual((await shelf())[0]?.artists, ["Band", "Another"]);
  const credits = (await publicationShelf(db, 0))[0];
  assert.equal(credits?.artistCount, 3);
  for (const id of namesakes) assert(credits?.artistKeys.includes(creditKey("mbid:" + id)));
  assert.deepEqual(
    (await publicationShelf(db, 0)).map(
      ({ title, handle, artist }) => `${handle}:${title}:${artist}`,
    ),
    ["lee_k:Late night:Band", "lee_k:Three:Band", "lee_k:Two:Band"],
  );
  assert.deepEqual(
    (await publicationShelf(db, 86_400_000)).map(({ title }) => title),
    ["Late night", "Three", "One"],
  );
  await db
    .prepare(
      "INSERT INTO listening (link_id, now_playing, playing_until, top_plays, top_plays_at) VALUES ('link', ?, ?, ?, ?)",
    )
    .bind(
      JSON.stringify({ title: "Song", artist: "Band", album: null }),
      Date.now() + 60_000,
      JSON.stringify({ artists: [{ name: "Band", plays: 3 }], albums: [], tracks: [] }),
      Date.now(),
    )
    .run();
  assert.deepEqual(await profile("@LEE_K"), [
    "lee_k:Late night",
    "lee_k:Three",
    "lee_k:Two",
    "lee_k:One",
  ]);
  assert.equal(await profile("nobody"), 404);

  assert.equal((await send("PUT", `/v1/publications/${latest}`, "shit list")).status, 422);
  assert.equal((await send("PUT", `/v1/publications/${latest}`, "Later night")).status, 204);
  const opened = v.parse(
    v.object({
      handle: v.string(),
      manifest: v.object({ title: v.string(), tracks: v.array(v.object({ path: v.null() })) }),
    }),
    await (await api(`/v1/playlists/${latest}`)).json(),
  );
  assert.equal(`${opened.handle}:${opened.manifest.title}`, "lee_k:Later night");

  await db.prepare("UPDATE publications SET delisted = 1 WHERE id = ?").bind(latest).run();
  assert.equal((await api(`/v1/playlists/${latest}`)).status, 404);
  assert.deepEqual(
    (await shelf()).map(({ title }) => title),
    ["Three", "Two", "One"],
  );
  assert.deepEqual(await profile("lee_k"), ["lee_k:Three", "lee_k:Two", "lee_k:One"]);
  assert.equal((await send("DELETE", `/v1/publications/${latest}`, "")).status, 204);
  const republished = await send("POST", "/v1/publications", "Late night");
  const refusal: unknown = await republished.json();
  assert.deepEqual(
    { status: republished.status, refusal },
    { status: 403, refusal: { error: "delisted" } },
  );

  assert.equal((await send("DELETE", `/v1/publications/${ids[0]}`, "")).status, 204);
  assert.equal((await shelf()).length, 2);
  await deleteAccount(db, "lee");
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM publications").first("n"), 0);
  assert.equal(await profile("lee_k"), 404);
});

test("signing in with Google asks only for openid and stores only the sub ID", async () => {
  await reset();
  const googleEnv: Bindings = {
    ...env,
    GOOGLE_CLIENT_ID: "google-client",
    GOOGLE_CLIENT_SECRET: "google-secret",
  };
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "g1", alg: "RS256", use: "sig" };
  const signIdToken = (payload: Record<string, unknown>) => {
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "g1" })).toString(
      "base64url",
    );
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const signer = createSign("RSA-SHA256");
    signer.update(`${header}.${body}`);
    const sig = signer.sign(privateKey).toString("base64url");
    return `${header}.${body}.${sig}`;
  };

  const nowSec = Math.floor(Date.now() / 1000);
  const idToken = signIdToken({
    iss: "https://accounts.google.com",
    aud: "google-client",
    sub: "10987654321",
    iat: nowSec,
    exp: nowSec + 3600,
  });

  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.href === "https://oauth2.googleapis.com/token") {
      return Response.json({
        access_token: "ya29.secret",
        token_type: "Bearer",
        scope: "openid",
        id_token: idToken,
      });
    }
    if (url.href === "https://www.googleapis.com/oauth2/v3/certs") {
      return Response.json({ keys: [jwk] });
    }
    return new Response(null, { status: 404 });
  });

  const start = await hub.request(`${ORIGIN}/account/sign-in/google`, {}, googleEnv);
  assert.equal(start.status, 302);
  const authUrl = new URL(start.headers.get("location") ?? "");
  assert.equal(authUrl.searchParams.get("scope"), "openid");
  assert.equal(authUrl.searchParams.get("include_granted_scopes"), null);
  const state = authUrl.searchParams.get("state");
  const jar = cookieJar(start);

  const callback = await hub.request(
    `${ORIGIN}/v1/auth/callback/google?code=gcode&state=${state}`,
    { headers: { cookie: cookieHeader(jar) } },
    googleEnv,
  );
  assert.equal(callback.headers.get("location"), "/account");

  const stored = await rows();
  assert.deepEqual(
    stored.accounts.map(({ name, email, image }) => ({ name, email, image })),
    [{ name: "", email: "google-10987654321@users.aurral.org", image: null }],
  );
  assert.deepEqual(stored.identities, [
    {
      provider: "google",
      provider_account_id: "10987654321",
      access_token: null,
      refresh_token: null,
      id_token: null,
      scope: null,
    },
  ]);
});

test("direct server sign-in validates returnTo, preserves continuation across sign-in, and consumes the code once", async () => {
  await reset();
  githubId = 4242;
  assert.equal(await authorizeShareInstance(db, INSTANCE.instanceId, INSTANCE.secret), true);

  const badReturn = await api("/v1/sign-in", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...INSTANCE, returnTo: "https://evil.example/steal" }),
  });
  assert.equal(badReturn.status, 400);

  const returnUrl = "http://192.168.1.50:3009/api/auth/hub/callback";
  const started = await api("/v1/sign-in", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...INSTANCE, returnTo: returnUrl }),
  });
  assert.equal(started.status, 201);
  const { requestId } = v.parse(v.object({ requestId: v.string() }), await started.json());
  const state = "state-abc-123";

  const signedOut = await api(`/sign-in?request=${requestId}&state=${state}`);
  assert.equal(signedOut.status, 200);
  const signedOutHtml = await signedOut.text();
  assert.match(signedOutHtml, /Sign in to continue to your Aurral server/);
  assert.match(signedOutHtml, /sign-in\/github\?next=%2Fsign-in%3F/);

  const next = `/sign-in?${new URLSearchParams({ request: requestId, state })}`;
  const oauthStart = await api(`/account/sign-in/github?next=${encodeURIComponent(next)}`);
  const oauthState = new URL(oauthStart.headers.get("location") ?? "").searchParams.get("state");
  const jar = cookieJar(oauthStart);
  const oauthCallback = await api(`/v1/auth/callback/github?code=code&state=${oauthState}`, {
    headers: { cookie: cookieHeader(jar) },
  });
  assert.equal(oauthCallback.headers.get("location"), next);
  cookieJar(oauthCallback, jar);

  const claimed = await form("/account/handle", jar, { handle: "lee_k", next });
  assert.equal(claimed.headers.get("location"), next);

  const confirm = await api(next, { headers: { cookie: cookieHeader(jar) } });
  assert.equal(confirm.status, 200);
  assert.match(await confirm.text(), /Sign in to 192\.168\.1\.50:3009 as @lee_k\?/);
  assert.match(
    confirm.headers.get("content-security-policy") ?? "",
    /form-action 'self' http:\/\/192\.168\.1\.50:3009/,
  );

  const approved = await form("/sign-in", jar, { request: requestId, state });
  assert.equal(approved.status, 302);
  const redirect = new URL(approved.headers.get("location") ?? "");
  assert.equal(`${redirect.origin}${redirect.pathname}`, returnUrl);
  assert.equal(redirect.searchParams.get("state"), state);
  const code = redirect.searchParams.get("code") ?? "";
  assert.ok(code.length > 20);

  assert.equal((await form("/sign-in", jar, { request: requestId, state })).status, 400);

  assert.equal(await authorizeShareInstance(db, "inst_bbbbbbbbbbb", "z".repeat(43)), true);
  const wrongInstance = await api("/v1/sign-in/exchange", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      instanceId: "inst_bbbbbbbbbbb",
      secret: "z".repeat(43),
      requestId,
      code,
    }),
  });
  assert.equal(wrongInstance.status, 400);

  const exchanged = await api("/v1/sign-in/exchange", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...INSTANCE, requestId, code }),
  });
  assert.equal(exchanged.status, 200);
  const payload = v.parse(
    v.object({ accountId: v.string(), handle: v.string() }),
    await exchanged.json(),
  );
  assert.equal(payload.handle, "lee_k");

  const replayed = await api("/v1/sign-in/exchange", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...INSTANCE, requestId, code }),
  });
  assert.equal(replayed.status, 400);
});

test("remembers the last sign-in method in a cookie and shows the Last used pill", async () => {
  await reset();
  githubId = 4242;

  const sent: { to: string; text: string }[] = [];
  const emailEnv: Bindings = {
    ...env,
    EMAIL_FROM: "Aurral <noreply@aurral.org>",
    EMAIL: {
      send: async (message) => {
        sent.push({
          to: Array.isArray(message.to) ? message.to.join(",") : message.to,
          text: message.text ?? "",
        });
        return { messageId: "msg-1" };
      },
    },
  };

  const oauthStart = await hub.request(`${ORIGIN}/account/sign-in/github`, {}, emailEnv);
  const oauthState = new URL(oauthStart.headers.get("location") ?? "").searchParams.get("state");
  const jar = cookieJar(oauthStart);
  const oauthCallback = await hub.request(
    `${ORIGIN}/v1/auth/callback/github?code=code&state=${oauthState}`,
    { headers: { cookie: cookieHeader(jar) } },
    emailEnv,
  );
  const oauthLastCookie = oauthCallback.headers
    .getSetCookie()
    .find((header) => header.startsWith("aurral_last_auth=github;"));
  assert.ok(oauthLastCookie);
  assert.match(oauthLastCookie, /;\s*HttpOnly/i);
  cookieJar(oauthCallback, jar);
  assert.equal(jar.get("aurral_last_auth"), "github");

  const backfillJar = new Map(jar);
  backfillJar.delete("aurral_last_auth");
  const handlePickerRes = await hub.request(
    `${ORIGIN}/account`,
    { headers: { cookie: cookieHeader(backfillJar) } },
    emailEnv,
  );
  assert.equal(handlePickerRes.status, 200);
  cookieJar(handlePickerRes, backfillJar);
  assert.equal(backfillJar.get("aurral_last_auth"), "github");

  await form("/account/handle", jar, { handle: "lee_k" });

  const signedOut = await form("/account/sign-out", jar, {});
  assert.equal(signedOut.status, 302);
  cookieJar(signedOut, jar);
  assert.equal(jar.get("aurral_last_auth"), "github");

  const signInHtml = await (
    await hub.request(`${ORIGIN}/account`, { headers: { cookie: cookieHeader(jar) } }, emailEnv)
  ).text();
  assert.match(signInHtml, /Continue with GitHub<span class="last-used">Last used<\/span>/);
  assert.doesNotMatch(signInHtml, /Continue with Discord<span class="last-used">/);
  assert.equal((signInHtml.match(/Last used/g) ?? []).length, 1);

  const bogusHtml = await (
    await hub.request(
      `${ORIGIN}/account`,
      { headers: { cookie: "aurral_last_auth=google" } },
      emailEnv,
    )
  ).text();
  assert.doesNotMatch(bogusHtml, /Last used/);

  const deleteJar = await signInWithGitHub();
  const deleted = await form("/account/delete", deleteJar, {});
  assert.equal(deleted.status, 302);
  cookieJar(deleted, deleteJar);
  assert.equal(deleteJar.get("aurral_last_auth"), undefined);

  const emailStart = await hub.request(
    `${ORIGIN}/account/sign-in/email`,
    {
      method: "POST",
      headers: { origin: ORIGIN },
      body: new URLSearchParams({ email: "lee@example.com" }),
    },
    emailEnv,
  );
  assert.equal(emailStart.status, 200);
  const linkMatch = /token=([A-Za-z0-9_-]+)/.exec(sent[0]?.text ?? "");
  assert.ok(linkMatch?.[1]);

  const verified = await hub.request(
    `${ORIGIN}/account/sign-in/email/verify`,
    {
      method: "POST",
      headers: { origin: ORIGIN },
      body: new URLSearchParams({ token: linkMatch[1] }),
    },
    emailEnv,
  );
  assert.equal(verified.status, 303);
  const emailLastCookie = verified.headers
    .getSetCookie()
    .find((header) => header.startsWith("aurral_last_auth=email;"));
  assert.ok(emailLastCookie);
  assert.match(emailLastCookie, /;\s*HttpOnly/i);
  const emailJar = cookieJar(verified);
  assert.equal(emailJar.get("aurral_last_auth"), "email");

  const signedOutEmail = await hub.request(
    `${ORIGIN}/account/sign-out`,
    {
      method: "POST",
      headers: { origin: ORIGIN, cookie: cookieHeader(emailJar) },
      body: new URLSearchParams(),
    },
    emailEnv,
  );
  cookieJar(signedOutEmail, emailJar);
  const emailSignInHtml = await (
    await hub.request(
      `${ORIGIN}/account`,
      { headers: { cookie: cookieHeader(emailJar) } },
      emailEnv,
    )
  ).text();
  assert.match(
    emailSignInHtml,
    /<div class="last-used-wrap">[\s\S]*?<input[\s\S]*?name="email"[\s\S]*?<span class="last-used">Last used<\/span>/,
  );
  assert.equal((emailSignInHtml.match(/Last used/g) ?? []).length, 1);
});

test("the shelf keeps new publications in place and gives older creators a turn", async () => {
  await reset();
  const seed = "WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i < 84)";
  await db.batch([
    db.prepare(
      seed +
        " INSERT INTO accounts (id,name,email,email_verified,created_at,updated_at) SELECT 'a'||i,'','a'||i,1,1,1 FROM n",
    ),
    db.prepare(seed + " INSERT INTO handles (handle,account_id) SELECT 'u'||i,'a'||i FROM n"),
    db.prepare(
      seed +
        " INSERT INTO links (id,instance_id,user_name,token_hash,account_id,linked_at) SELECT 'l'||i,'one','a'||i,'t'||i,'a'||i,1 FROM n",
    ),
    db.prepare(
      seed +
        " INSERT INTO publications (id,link_id,ref,title,track_count,manifest,published_at,updated_at) SELECT 'p'||i,'l'||i,'r','list',6,'{}',i,i FROM n",
    ),
  ]);
  const first = (await publicationShelf(db, 0)).map(({ id }) => id);
  const next = (await publicationShelf(db, 86_400_000)).map(({ id }) => id);
  assert.equal(first.length, 60);
  assert.equal(next.length, 60);
  assert.deepEqual(first.slice(0, 36), next.slice(0, 36));
  assert.equal(new Set([...first, ...next]).size, 84);

  await db.batch([
    db.prepare("UPDATE publications SET delisted = 1 WHERE published_at > 28"),
    db.prepare(
      seed +
        " INSERT INTO publications (id,link_id,ref,title,track_count,manifest,published_at,updated_at) SELECT 'mix'||i,'l'||((i-1)%28+1),'mix'||i,'list',6,'{}',100+i,100+i FROM n",
    ),
  ]);
  const shown = new Set<string>();
  for (let day = 0; day < 4; day++) {
    const picks = await publicationShelf(db, day * 86_400_000);
    assert.equal(picks.length, 60);
    for (const pick of picks) shown.add(pick.id);
    for (const group of Object.values(Object.groupBy(picks, (item) => item.handle))) {
      assert.ok(group && group.length <= 3);
    }
  }
  assert.equal(shown.size, 112);
});
