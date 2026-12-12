import assert from "node:assert/strict";
import { afterAll, beforeEach, test, vi } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import hub, { type Bindings } from "../../hub/src/index.ts";
import * as v from "valibot";
import { approveLink, unlinkForAccount } from "../../hub/src/links.ts";
import { approveServerSignIn } from "../../hub/src/signIn.ts";
import { topPlaysSchema } from "../../hub/src/listening.ts";
import { localHub } from "../../hub/testing.ts";

const HUB = "http://hub.test";
process.env.AURRAL_SHARE_ORIGIN = HUB;

const local = await localHub();
const hubEnv: Bindings = { ...local.env, HUB_ORIGIN: HUB, AUTH_SECRET: "x".repeat(40) };
const [
  paths,
  { db },
  { dbOps, userOps },
  link,
  { api },
  published,
  { flowPlaylistConfig },
  { syncStaticPlaylistImportHere },
  browse,
  friends,
  playEvents,
  inbox,
  { app },
] = await setupIsolatedBackend(
  "server-link",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/hubLink.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/services/publicPlaylists.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/importLists/importListSync.ts"),
  () => import("../../backend/services/discovery/browsePlaylists.ts"),
  () => import("../../backend/services/hubFriends.ts"),
  () => import("../../backend/services/playEventService.ts"),
  () => import("../../backend/services/inboxService.ts"),
  () => import("../../backend/app.ts"),
);
afterAll(async () => {
  await local.dispose();
  await cleanupIsolatedState(paths);
});

const admin = userOps.createUser("admin", "hash", "admin");
const lee = userOps.createUser("lee", "hash");
assert.ok(admin && lee);

let hubReachable = true;
let hubCalls = 0;
let revokes = 0;
let revokeWaiters: { count: number; resolve: () => void }[] = [];
const revoked = (count: number) =>
  new Promise<void>((resolve) => {
    if (revokes >= count) resolve();
    else revokeWaiters.push({ count, resolve });
  });

beforeEach(() => {
  hubReachable = true;
  hubCalls = 0;
  revokes = 0;
  revokeWaiters = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(HUB)) throw new Error(`unexpected fetch ${url}`);
    hubCalls += 1;
    if (!hubReachable) throw new TypeError("fetch failed");
    const response = await hub.request(url, { ...init, signal: undefined }, hubEnv);
    if (url.endsWith("/v1/links/revoke")) {
      revokes += 1;
      for (const waiter of revokeWaiters) if (revokes >= waiter.count) waiter.resolve();
    }
    return response;
  });
  db.prepare("DELETE FROM hub_links").run();
  db.prepare("DELETE FROM jobs").run();
  dbOps.updateSettings({ security: { localNetworkBypass: { enabled: false } } });
});

const hubAccount = async (id: string, handle: string) => {
  const now = new Date().toISOString();
  await hubEnv.DB.batch([
    hubEnv.DB.prepare(
      "INSERT OR IGNORE INTO accounts (id, name, email, email_verified, created_at, updated_at) VALUES (?, '', ?, 1, ?, ?)",
    ).bind(id, `${id}@users.aurral.org`, now, now),
    hubEnv.DB.prepare("INSERT OR IGNORE INTO handles (handle, account_id) VALUES (?, ?)").bind(
      handle,
      id,
    ),
  ]);
};

const approve = async (code: string, account = "account-1", handle = "lee_k") => {
  await hubAccount(account, handle);
  assert.ok(await approveLink(hubEnv.DB, code.replace("-", ""), account));
};

test("a user links through a code, and unlinking tells aurral.org to forget the link", async () => {
  const pending = await link.startHubLink(lee);
  assert.equal(pending.state, "pending");
  assert.ok(pending.state === "pending" && /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(pending.code));

  await approve(pending.state === "pending" ? pending.code : "");
  const linked = await link.hubLinkStatus(lee.id);
  assert.deepEqual(
    { state: linked.state, handle: "handle" in linked ? linked.handle : null },
    { state: "linked", handle: "lee_k" },
  );

  const token = db
    .prepare<[number], { token: string }>("SELECT token FROM hub_links WHERE user_id = ?")
    .get(lee.id)?.token;
  link.forgetHubLink(lee.id);
  assert.equal((await link.hubLinkStatus(lee.id)).state, "none");
  await revoked(1);
  const afterRevoke = await hub.request(
    `${HUB}/v1/link`,
    { headers: { authorization: `Bearer ${token}` } },
    hubEnv,
  );
  assert.equal(afterRevoke.status, 401);
});

test("a link removed on aurral.org shows as broken, and a dropped code goes back to not linked", async () => {
  const pending = await link.startHubLink(lee);
  await approve(pending.state === "pending" ? pending.code : "");
  await link.hubLinkStatus(lee.id);
  const linkId = await hubEnv.DB.prepare(
    "SELECT id FROM links WHERE account_id = 'account-1'",
  ).first<string>("id");
  await unlinkForAccount(hubEnv.DB, "account-1", linkId ?? "");
  assert.equal((await link.hubLinkStatus(lee.id)).state, "broken");

  const relink = await link.startHubLink(lee);
  assert.equal(relink.state, "pending");
  await revoked(1);
});

test("an unreachable aurral.org keeps what the server knows, and turning accounts off stops every call", async () => {
  const pending = await link.startHubLink(lee);
  await approve(pending.state === "pending" ? pending.code : "");
  await link.hubLinkStatus(lee.id);

  hubReachable = false;
  assert.equal((await link.hubLinkStatus(lee.id)).state, "linked");
  await assert.rejects(link.startHubLink(lee), link.HubLinkError);
  assert.equal((await link.hubLinkStatus(lee.id)).state, "linked");

  hubReachable = true;
  dbOps.updateSettings({
    security: { localNetworkBypass: { enabled: false }, aurralAccounts: false },
  });
  hubCalls = 0;
  const off = await link.hubLinkStatus(lee.id);
  assert.deepEqual(
    { state: off.state, available: off.available },
    { state: "linked", available: false },
  );
  await assert.rejects(link.startHubLink(lee), link.HubLinkError);
  assert.equal(hubCalls, 0);

  link.forgetHubLink(lee.id);
  await revoked(1);
});

test("deleting a user revokes its link", async () => {
  const doomed = userOps.createUser("doomed", "hash");
  assert.ok(doomed);
  await link.startHubLink(doomed);
  const response = await signedInAs(userOps.getUserById(admin.id) || undefined)
    .route("/", api)
    .request(`/users/${doomed.id}`, { method: "DELETE" });
  assert.equal(response.status, 200);
  await revoked(1);
});

test("a public playlist reaches the shelf and its copies, stays fresh, and leaves with the link", async () => {
  const pending = await link.startHubLink(lee);
  await approve(pending.state === "pending" ? pending.code : "");
  await link.hubLinkStatus(lee.id);
  const owner = signedInAs(userOps.getUserById(lee.id) || undefined).route("/", api);
  const setPublic = (method: "PUT" | "DELETE", playlistId: string) =>
    owner.request(`/hub-link/public-playlists/${playlistId}`, { method });
  const track = {
    trackName: "Song",
    artistName: "Band",
    albumMbid: "1b105601-d2d3-4da2-a7d9-114f981b1766",
  };
  const mine = flowPlaylistConfig.createStaticPlaylist({
    name: "Late night",
    ownerUserId: lee.id,
    tracks: [track],
  });
  const synced = flowPlaylistConfig.createStaticPlaylist({
    name: "Rap Life",
    ownerUserId: lee.id,
    tracks: [track],
    importSource: {
      provider: "deezer-playlist",
      externalId: "1",
      syncEnabled: true,
      syncIntervalHours: 24,
    },
  });

  published.resetCommunityShelf();
  assert.deepEqual(await published.communityShelf(), []);
  assert.equal((await setPublic("PUT", mine.id)).status, 200);
  const [listed] = await published.communityShelf();
  assert.deepEqual(
    { title: listed?.title, handle: listed?.handle },
    { title: "Late night", handle: "lee_k" },
  );

  flowPlaylistConfig.updateStaticPlaylist(mine.id, { name: "Later night" });
  assert.equal((await published.refreshPublicPlaylists()).updated, 1);
  assert.equal((await published.refreshPublicPlaylists()).updated, 0);
  assert.equal((await published.communityPlaylist(listed?.id ?? "")).manifest.title, "Later night");
  const viewer = userOps.getUserById(admin.id) || undefined;
  assert.ok(viewer);
  const [card] = await browse.getCommunityPlaylists();
  const page = await browse.getBrowsePlaylist(viewer, "community", listed?.id ?? "");
  assert.equal(page.artworkUrl, card?.artworkUrl);
  assert.deepEqual(
    page.tracks.map(({ preview_url, artworkUrl }) => ({ preview_url, artworkUrl })),
    [
      {
        preview_url: "/api/deezer/preview?artist=Band&track=Song",
        artworkUrl: "/api/artists/release-group/1b105601-d2d3-4da2-a7d9-114f981b1766/cover/image",
      },
    ],
  );

  const copy = flowPlaylistConfig.createStaticPlaylist({
    name: "Later night",
    ownerUserId: admin.id,
    tracks: [track],
    importSource: {
      provider: "aurral-community",
      externalId: listed?.id,
      syncEnabled: true,
      syncIntervalHours: 24,
    },
  });
  const second = flowPlaylistConfig.createStaticPlaylist({
    name: "Sunday Morning",
    ownerUserId: lee.id,
    tracks: [track],
  });
  const accounts = (aurralAccounts: boolean) =>
    dbOps.updateSettings({ security: { localNetworkBypass: { enabled: false }, aurralAccounts } });
  accounts(false);
  assert.equal((await setPublic("PUT", second.id)).status, 409);
  assert.equal((await setPublic("DELETE", mine.id)).status, 200);
  accounts(true);
  assert.equal((await setPublic("PUT", synced.id)).status, 409);
  assert.equal((await setPublic("PUT", second.id)).status, 200);
  await syncStaticPlaylistImportHere({
    playlistId: copy.id,
    user: userOps.getUserById(admin.id) || undefined,
    force: true,
  });
  const ended = flowPlaylistConfig.getStaticPlaylist(copy.id);
  assert.equal(ended?.importSource?.syncEnabled, false);
  assert.equal(ended?.tracks.length, 1);

  assert.equal((await setPublic("PUT", mine.id)).status, 200);
  link.forgetHubLink(lee.id);
  assert.deepEqual(published.publicPlaylistState(lee.id).playlistIds, []);
  await revoked(1);
  published.resetCommunityShelf();
  assert.deepEqual(await published.communityShelf(), []);
});

test("linked users add each other as friends, and a failing aurral.org changes nothing", async () => {
  const mia = userOps.createUser("mia", "hash");
  assert.ok(mia);
  for (const [user, account, handle] of [
    [lee, "account-1", "lee_k"],
    [mia, "account-2", "mia_k"],
  ] as const) {
    const pending = await link.startHubLink(user);
    await approve(pending.state === "pending" ? pending.code : "", account, handle);
    await link.hubLinkStatus(user.id);
  }

  await assert.rejects(friends.addFriend(lee.id, "@nobody"), { status: 404 });
  hubCalls = 0;
  await assert.rejects(friends.addFriend(lee.id, "not a handle"), { status: 404 });
  assert.equal(hubCalls, 0);
  assert.deepEqual(await friends.addFriend(lee.id, "@Mia_K"), { status: "sent" });
  assert.deepEqual(await friends.friendLists(mia.id), {
    state: "linked",
    sharing: true,
    friends: [],
    incoming: [{ handle: "lee_k" }],
    outgoing: [],
  });
  assert.deepEqual(await friends.addFriend(mia.id, "lee_k"), { status: "friends" });
  const sharedAt = Date.now();
  await playEvents.sendNowPlaying(lee.id, {
    title: "Nude",
    artist: "Radiohead",
    album: "In Rainbows",
    albumMbid: "6E335887-60BA-38F0-95AF-FAE7774336BF",
  });
  const miasFriends = await friends.friendLists(mia.id);
  const at = miasFriends.state === "linked" ? (miasFriends.friends[0]?.lastPlayed?.at ?? 0) : 0;
  assert.ok(at >= sharedAt && at <= Date.now());
  const nude = {
    title: "Nude",
    artist: "Radiohead",
    album: "In Rainbows",
    artworkUrl:
      "/api/hub-link/friends/art?artist=Radiohead&album=In+Rainbows&mbid=6E335887-60BA-38F0-95AF-FAE7774336BF&track=Nude",
  };
  assert.deepEqual(miasFriends, {
    state: "linked",
    sharing: true,
    friends: [
      {
        handle: "lee_k",
        nowPlaying: nude,
        lastPlayed: { ...nude, at },
        topPlays: null,
      },
    ],
    incoming: [],
    outgoing: [],
  });

  hubReachable = false;
  await assert.rejects(friends.friendLists(lee.id), { status: 502 });
  assert.equal((await link.hubLinkStatus(lee.id)).state, "linked");

  hubReachable = true;
  dbOps.updateSettings({
    security: { localNetworkBypass: { enabled: false }, aurralAccounts: false },
  });
  hubCalls = 0;
  assert.deepEqual(await friends.friendLists(lee.id), { state: "off" });
  await assert.rejects(friends.addFriend(lee.id, "mia_k"), { status: 409 });
  assert.equal(hubCalls, 0);
  await friends.removeFriend(lee.id, "mia_k");
  dbOps.updateSettings({
    security: { localNetworkBypass: { enabled: false }, aurralAccounts: true },
  });
  assert.deepEqual(await friends.friendLists(mia.id), {
    state: "linked",
    sharing: true,
    friends: [],
    incoming: [],
    outgoing: [],
  });

  const linkId = await hubEnv.DB.prepare(
    "SELECT id FROM links WHERE account_id = 'account-2' AND token_hash IS NOT NULL ORDER BY linked_at DESC",
  ).first<string>("id");
  await unlinkForAccount(hubEnv.DB, "account-2", linkId ?? "");
  assert.deepEqual(await friends.friendLists(mia.id), { state: "broken" });
  hubCalls = 0;
  assert.deepEqual(await friends.friendLists(mia.id), { state: "broken" });
  assert.equal(hubCalls, 0);
});

test("friend requests and acceptances reach the Inbox at most every 15 minutes and leave once answered", async () => {
  const ana = userOps.createUser("ana", "hash");
  const ben = userOps.createUser("ben", "hash");
  assert.ok(ana && ben);
  for (const [user, account, handle] of [
    [ana, "account-5", "ana_k"],
    [ben, "account-6", "ben_k"],
  ] as const) {
    const pending = await link.startHubLink(user);
    await approve(pending.state === "pending" ? pending.code : "", account, handle);
    await link.hubLinkStatus(user.id);
  }
  const notices = (userId: number) =>
    inbox.getInboxForUser(userId).items.map((item) => `${item?.title} ${item?.subtitle}`);
  let clock = Date.now();
  const time = vi.spyOn(Date, "now").mockImplementation(() => clock);
  const check = async (userId: number) => {
    clock += 15 * 60_000;
    await friends.refreshFriendNotices(userId);
  };

  await friends.addFriend(ana.id, "ben_k");
  await check(ben.id);
  assert.deepEqual(notices(ben.id), ["@ana_k Wants to be friends"]);
  hubCalls = 0;
  clock += 60_000;
  await friends.refreshFriendNotices(ben.id);
  assert.equal(hubCalls, 0);

  await friends.removeFriend(ana.id, "ben_k");
  await check(ben.id);
  assert.deepEqual(notices(ben.id), []);

  await friends.addFriend(ana.id, "ben_k");
  await check(ben.id);
  await friends.addFriend(ben.id, "ana_k");
  assert.deepEqual(notices(ben.id), []);
  await check(ana.id);
  await check(ben.id);
  assert.deepEqual(notices(ana.id), ["@ben_k Accepted your friend request"]);
  assert.deepEqual(notices(ben.id), []);

  link.forgetHubLink(ana.id);
  assert.deepEqual(notices(ana.id), []);
  time.mockRestore();
});

test("friends' tracks for Blends arrive while both share and leave with sharing or the friendship", async () => {
  const cara = userOps.createUser("cara", "hash");
  const dev = userOps.createUser("dev", "hash");
  assert.ok(cara && dev);
  for (const [user, account, handle] of [
    [cara, "account-7", "cara_k"],
    [dev, "account-8", "dev_k"],
  ] as const) {
    const pending = await link.startHubLink(user);
    await approve(pending.state === "pending" ? pending.code : "", account, handle);
    await link.hubLinkStatus(user.id);
  }
  for (const [index, title] of ["Reckoner", "Reckoner", "Nude"].entries()) {
    playEvents.recordPlayEvent(cara.id, {
      trackId: title,
      title,
      artist: "Radiohead",
      playedAt: Date.now() - (index + 1) * 600_000,
      source: "native-player",
    });
  }
  const stored = (userId: number) =>
    db
      .prepare<[number], { handle: string; tracks: string }>(
        "SELECT handle, tracks FROM hub_friend_tracks WHERE user_id = ?",
      )
      .all(userId)
      .map(({ handle, tracks }) => ({ handle, tracks: JSON.parse(tracks) as unknown }));
  const caras = [
    {
      handle: "cara_k",
      tracks: [
        { title: "Reckoner", artist: "Radiohead" },
        { title: "Nude", artist: "Radiohead" },
      ],
    },
  ];

  await friends.addFriend(cara.id, "dev_k");
  await friends.addFriend(dev.id, "cara_k");
  await friends.shareAllTopPlays();
  assert.deepEqual(stored(dev.id), caras);

  await friends.shareListening(dev.id, false);
  assert.deepEqual(stored(dev.id), []);
  await friends.shareListening(dev.id, true);
  assert.deepEqual(stored(dev.id), caras);

  await friends.shareListening(cara.id, false);
  await friends.refreshFriendNotices(dev.id);
  assert.deepEqual(stored(dev.id), []);
  await friends.shareListening(cara.id, true);
  await friends.shareAllTopPlays();
  assert.deepEqual(stored(dev.id), caras);

  await friends.removeFriend(dev.id, "cara_k");
  assert.deepEqual(stored(dev.id), []);
});

test("sharing sends now playing and top plays, Off clears aurral.org, and relinking keeps it off", async () => {
  await hubEnv.DB.prepare("DELETE FROM listening").run();
  const pending = await link.startHubLink(lee);
  await approve(pending.state === "pending" ? pending.code : "");
  await link.hubLinkStatus(lee.id);
  const listening = () =>
    hubEnv.DB.prepare("SELECT now_playing, top_plays FROM listening").first<{
      now_playing: string | null;
      top_plays: string | null;
    }>();
  const sharing = async () => {
    const status = await link.hubLinkStatus(lee.id);
    return status.state === "linked" && status.sharing;
  };
  const mbids = {
    artistMbid: "a74b1b7f-71a5-4011-9441-d0b5e4122711",
    albumMbid: "6e335887-60ba-38f0-95af-fae7774336bf",
  };
  const reckoner = "b5a8e5b4-ed5f-4e3c-9a3f-1d2e3c4b5a69";
  const now = Date.now();
  const todayUtcStart = Date.UTC(
    new Date(now).getUTCFullYear(),
    new Date(now).getUTCMonth(),
    new Date(now).getUTCDate(),
  );
  for (const [index, title] of ["Reckoner", "Reckoner", "Nude"].entries()) {
    playEvents.recordPlayEvent(lee.id, {
      trackId: title,
      title,
      artist: "Radiohead",
      album: "In Rainbows",
      ...mbids,
      trackMbid: title === "Reckoner" ? reckoner : "local-7",
      playedAt: Math.max(todayUtcStart, now - (index + 1) * 600_000),
      source: "native-player",
    });
  }
  playEvents.recordPlayEvent(lee.id, {
    trackId: "old",
    title: "Creep",
    artist: "Radiohead",
    playedAt: Date.now() - 31 * 86_400_000,
  });

  await playEvents.sendNowPlaying(lee.id, { title: "Nude", artist: "Radiohead" });
  await friends.shareAllTopPlays();
  const shared = await listening();
  assert.deepEqual(JSON.parse(shared?.now_playing ?? ""), {
    title: "Nude",
    artist: "Radiohead",
    album: null,
  });
  const { stats, ...top } = v.parse(topPlaysSchema, JSON.parse(shared?.top_plays ?? ""));
  assert.deepEqual(top, {
    artists: [{ name: "Radiohead", plays: 3, mbid: mbids.artistMbid }],
    albums: [{ title: "In Rainbows", artist: "Radiohead", plays: 3, mbid: mbids.albumMbid }],
    tracks: [
      {
        title: "Reckoner",
        artist: "Radiohead",
        plays: 2,
        mbid: reckoner,
        albumMbid: mbids.albumMbid,
      },
      { title: "Nude", artist: "Radiohead", plays: 1, mbid: null, albumMbid: mbids.albumMbid },
    ],
  });
  assert.ok(stats);
  assert.deepEqual(
    {
      plays: stats.plays,
      minutes: stats.minutes,
      artists: stats.artists,
      hours: stats.hours.reduce((total, count) => total + count),
      uniqueTracks: stats.uniqueTracks,
      streakDays: stats.streakDays,
      heatmap: stats.heatmap?.reduce((total, count) => total + count),
    },
    { plays: 3, minutes: 0, artists: 1, hours: 3, uniqueTracks: 2, streakDays: 1, heatmap: 3 },
  );

  hubReachable = false;
  await assert.rejects(friends.shareListening(lee.id, false), { status: 502 });
  hubReachable = true;
  assert.equal(await sharing(), true);

  await friends.shareListening(lee.id, false);
  assert.equal(await listening(), null);
  assert.equal(await sharing(), false);
  hubCalls = 0;
  await playEvents.sendNowPlaying(lee.id, { title: "Nude", artist: "Radiohead" });
  await friends.shareAllTopPlays();
  assert.equal(hubCalls, 0);

  const relink = await link.startHubLink(lee);
  await approve(relink.state === "pending" ? relink.code : "");
  assert.equal(await sharing(), false);
  await friends.shareListening(lee.id, true);
  assert.ok((await listening())?.top_plays);
  await revoked(1);
});

test("direct hub sign-in enables on new links, preserves legacy opt-out, verifies the live link and browser cookie, and sets recent auth", async () => {
  const { resetHubSignInStateForTests } = await import("../../backend/services/hubSignIn.ts");
  const { createSession, getSessionByToken } =
    await import("../../backend/config/session-helpers.ts");
  resetHubSignInStateForTests();

  const anonApp = signedInAs(undefined).route("/", api);
  const bootstrapUnlinked = (await (await anonApp.request("/health/bootstrap")).json()) as {
    hubSignInEnabled?: boolean;
  };
  assert.equal(bootstrapUnlinked.hubSignInEnabled, false);
  assert.equal("hubSignInOrigin" in bootstrapUnlinked, false);

  const pending = await link.startHubLink(lee);
  await approve(pending.state === "pending" ? pending.code : "", "account-signin", "lee_signin");
  const linked = await link.hubLinkStatus(lee.id);
  assert.equal(linked.state, "linked");
  assert.equal("allowSignIn" in linked ? linked.allowSignIn : null, true);

  const bootstrapAfterLink = (await (await anonApp.request("/health/bootstrap")).json()) as {
    hubSignInEnabled?: boolean;
    hubSignInOrigin?: string;
  };
  assert.equal(bootstrapAfterLink.hubSignInEnabled, true);
  assert.equal(bootstrapAfterLink.hubSignInOrigin, HUB);

  // Legacy links created before link=sign-in stay opt-in until explicitly enabled.
  db.prepare<[number]>("UPDATE hub_links SET allow_sign_in = 0 WHERE user_id = ?").run(lee.id);
  const bootstrapLegacyOff = (await (await anonApp.request("/health/bootstrap")).json()) as {
    hubSignInEnabled?: boolean;
  };
  assert.equal(bootstrapLegacyOff.hubSignInEnabled, false);

  const enabled = await link.setHubLinkSignIn(lee.id, true);
  assert.equal(enabled.state, "linked");
  assert.equal("allowSignIn" in enabled ? enabled.allowSignIn : null, true);

  const bootstrapAfter = (await (await anonApp.request("/health/bootstrap")).json()) as {
    hubSignInEnabled?: boolean;
  };
  assert.equal(bootstrapAfter.hubSignInEnabled, true);

  const leeSession = createSession(lee.id, null, null);
  const authedBootstrap = (await (
    await anonApp.request("/health/bootstrap", {
      headers: { authorization: `Bearer ${leeSession.token}` },
    })
  ).json()) as { hubSignInEnabled?: boolean };
  assert.equal("hubSignInEnabled" in authedBootstrap, false);
  assert.equal("hubSignInOrigin" in authedBootstrap, false);

  const loginStart = await anonApp.request("http://192.168.1.50:3009/auth/hub/login", {
    headers: { host: "192.168.1.50:3009" },
  });
  assert.equal(loginStart.status, 302);
  const txCookieHeader = loginStart.headers.get("set-cookie") ?? "";
  assert.match(txCookieHeader, /^aurral_hub_transaction=/);
  assert.doesNotMatch(txCookieHeader, /;\s*Secure/i);
  const txCookie = txCookieHeader.split(";")[0] ?? "";

  const hubUrl = new URL(loginStart.headers.get("location") ?? "");
  assert.equal(hubUrl.origin, HUB);
  assert.equal(hubUrl.pathname, "/sign-in");
  const requestId = hubUrl.searchParams.get("request") ?? "";
  const state = hubUrl.searchParams.get("state") ?? "";

  const approved = await approveServerSignIn(hubEnv.DB, {
    requestId,
    accountId: "account-signin",
  });
  assert.ok(approved);

  const wrongBrowser = await anonApp.request(
    `/auth/hub/callback?code=${encodeURIComponent(approved.code)}&state=${encodeURIComponent(state)}`,
    { headers: { cookie: "aurral_hub_transaction=wrong" } },
  );
  assert.equal(wrongBrowser.status, 302);
  assert.match(wrongBrowser.headers.get("location") ?? "", /#error=/);

  const loginStart2 = await anonApp.request("http://192.168.1.50:3009/auth/hub/login", {
    headers: { host: "192.168.1.50:3009" },
  });
  const txCookie2 = (loginStart2.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const hubUrl2 = new URL(loginStart2.headers.get("location") ?? "");
  const approved2 = await approveServerSignIn(hubEnv.DB, {
    requestId: hubUrl2.searchParams.get("request") ?? "",
    accountId: "account-signin",
  });
  assert.ok(approved2);

  const callbackRes = await anonApp.request(
    `/auth/hub/callback?code=${encodeURIComponent(approved2.code)}&state=${encodeURIComponent(hubUrl2.searchParams.get("state") ?? "")}`,
    { headers: { cookie: txCookie2 } },
  );
  assert.equal(callbackRes.status, 302);
  const completeHash = new URL(callbackRes.headers.get("location") ?? "", "http://local").hash;
  const localCode = new URLSearchParams(completeHash.slice(1)).get("code") ?? "";
  assert.ok(localCode);

  const crossSite = await anonApp.request("/auth/hub/exchange", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: txCookie2,
      "sec-fetch-site": "cross-site",
    },
    body: JSON.stringify({ code: localCode }),
  });
  assert.equal(crossSite.status, 403);

  const exchanged = await anonApp.request("/auth/hub/exchange", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: txCookie2 },
    body: JSON.stringify({ code: localCode }),
  });
  assert.equal(exchanged.status, 200);
  const body = (await exchanged.json()) as { token: string; user: { id: number } };
  assert.equal(body.user.id, lee.id);
  const session = getSessionByToken(body.token);
  assert.ok(session && session.reauthenticatedAt > 0);

  const linkId = await hubEnv.DB.prepare(
    "SELECT id FROM links WHERE account_id = 'account-signin'",
  ).first<string>("id");
  await unlinkForAccount(hubEnv.DB, "account-signin", linkId ?? "");

  const loginStart3 = await anonApp.request("http://192.168.1.50:3009/auth/hub/login", {
    headers: { host: "192.168.1.50:3009" },
  });
  const txCookie3 = (loginStart3.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const hubUrl3 = new URL(loginStart3.headers.get("location") ?? "");
  const approved3 = await approveServerSignIn(hubEnv.DB, {
    requestId: hubUrl3.searchParams.get("request") ?? "",
    accountId: "account-signin",
  });
  assert.ok(approved3);
  const revokedCallback = await anonApp.request(
    `/auth/hub/callback?code=${encodeURIComponent(approved3.code)}&state=${encodeURIComponent(hubUrl3.searchParams.get("state") ?? "")}`,
    { headers: { cookie: txCookie3 } },
  );
  assert.match(revokedCallback.headers.get("location") ?? "", /unlinked/i);
  assert.equal((await link.hubLinkStatus(lee.id)).state, "broken");
  assert.ok(txCookie.length > 0);
});

test("desktop hub sign-in requires loopback returnTo, verifies state and verifier without cookies, and checks the live link", async () => {
  const { resetHubSignInStateForTests } = await import("../../backend/services/hubSignIn.ts");
  const { getSessionByToken } = await import("../../backend/config/session-helpers.ts");
  resetHubSignInStateForTests();

  const postJson = (path: string, body: unknown) =>
    app.request(
      `/api${path}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", origin: "aurral://app" },
        body: JSON.stringify(body),
      },
      { incoming: { headers: {}, socket: { remoteAddress: "127.0.0.1" } } },
    );

  const beforeOptIn = await postJson("/auth/hub/desktop/start", {
    returnTo: "http://127.0.0.1:43210/api/auth/hub/callback",
  });
  assert.equal(beforeOptIn.status, 403);
  assert.equal(beforeOptIn.headers.get("access-control-allow-origin"), "aurral://app");

  const pending = await link.startHubLink(lee);
  await approve(
    pending.state === "pending" ? pending.code : "",
    "account-desktop-signin",
    "lee_desktop",
  );
  await link.hubLinkStatus(lee.id);

  for (const invalidReturnTo of [
    "https://evil.example/api/auth/hub/callback",
    "http://localhost:43210/api/auth/hub/callback",
    "http://127.0.0.1/api/auth/hub/callback",
    "http://127.0.0.1:43210/connect/callback",
    "http://127.0.0.1:43210/api/auth/hub/callback?foo=1",
  ]) {
    const rejected = await postJson("/auth/hub/desktop/start", { returnTo: invalidReturnTo });
    assert.equal(rejected.status, 400, `expected 400 for ${invalidReturnTo}`);
  }

  const startRes = await postJson("/auth/hub/desktop/start", {
    returnTo: "http://127.0.0.1:43210/api/auth/hub/callback",
  });
  assert.equal(startRes.status, 200);
  const started = (await startRes.json()) as { authUrl: string; state: string; verifier: string };
  const authUrl = new URL(started.authUrl);
  assert.equal(authUrl.origin, HUB);
  assert.equal(authUrl.pathname, "/sign-in");
  assert.equal(authUrl.searchParams.get("state"), started.state);

  const approved1 = await approveServerSignIn(hubEnv.DB, {
    requestId: authUrl.searchParams.get("request") ?? "",
    accountId: "account-desktop-signin",
  });
  assert.ok(approved1);

  const badVerifier = await postJson("/auth/hub/desktop/complete", {
    code: approved1.code,
    state: started.state,
    verifier: "wrong-verifier",
  });
  assert.equal(badVerifier.status, 400);

  const replayedAfterBadVerifier = await postJson("/auth/hub/desktop/complete", {
    code: approved1.code,
    state: started.state,
    verifier: started.verifier,
  });
  assert.equal(replayedAfterBadVerifier.status, 400);

  const startRes2 = await postJson("/auth/hub/desktop/start", {
    returnTo: "http://127.0.0.1:43210/api/auth/hub/callback",
  });
  assert.equal(startRes2.status, 200);
  const started2 = (await startRes2.json()) as { authUrl: string; state: string; verifier: string };
  const authUrl2 = new URL(started2.authUrl);
  const approved2 = await approveServerSignIn(hubEnv.DB, {
    requestId: authUrl2.searchParams.get("request") ?? "",
    accountId: "account-desktop-signin",
  });
  assert.ok(approved2);

  const completed = await postJson("/auth/hub/desktop/complete", {
    code: approved2.code,
    state: started2.state,
    verifier: started2.verifier,
  });
  assert.equal(completed.status, 200);
  const body = (await completed.json()) as {
    token: string;
    user: { id: number; username: string };
  };
  assert.equal(body.user.id, lee.id);
  assert.equal(body.user.username, lee.username);
  const session = getSessionByToken(body.token);
  assert.ok(session && session.reauthenticatedAt > 0);

  const linkId = await hubEnv.DB.prepare(
    "SELECT id FROM links WHERE account_id = 'account-desktop-signin'",
  ).first<string>("id");
  await unlinkForAccount(hubEnv.DB, "account-desktop-signin", linkId ?? "");

  const startRes3 = await postJson("/auth/hub/desktop/start", {
    returnTo: "http://127.0.0.1:43210/api/auth/hub/callback",
  });
  assert.equal(startRes3.status, 200);
  const started3 = (await startRes3.json()) as { authUrl: string; state: string; verifier: string };
  const authUrl3 = new URL(started3.authUrl);
  const approved3 = await approveServerSignIn(hubEnv.DB, {
    requestId: authUrl3.searchParams.get("request") ?? "",
    accountId: "account-desktop-signin",
  });
  assert.ok(approved3);

  const revokedComplete = await postJson("/auth/hub/desktop/complete", {
    code: approved3.code,
    state: started3.state,
    verifier: started3.verifier,
  });
  assert.equal(revokedComplete.status, 403);
  assert.equal((await link.hubLinkStatus(lee.id)).state, "broken");
});

test("duplicate aurral.org links are rejected on the second local user", async () => {
  const first = await link.startHubLink(lee);
  await approve(first.state === "pending" ? first.code : "", "account-dup", "dup_handle");
  assert.equal((await link.hubLinkStatus(lee.id)).state, "linked");

  const second = await link.startHubLink(admin);
  await approve(second.state === "pending" ? second.code : "", "account-dup", "dup_handle");
  const status = await link.hubLinkStatus(admin.id);
  assert.equal(status.state, "none");
  assert.equal("error" in status ? status.error : null, "duplicate_account");
  await revoked(1);
});

test("an Aurral-only user cannot unlink, disable sign-in, or turn off aurral.org accounts until setting a local password", async () => {
  const { saveAppSettings } = await import("../../backend/services/appSettings.ts");
  const cloudAdmin = userOps.createUser("cloud_admin", "randomhash", "admin", null, false);
  assert.ok(cloudAdmin);

  const pending = await link.startHubLink(cloudAdmin);
  await approve(pending.state === "pending" ? pending.code : "", "account-cloud", "cloud_only");
  await link.hubLinkStatus(cloudAdmin.id);
  await link.setHubLinkSignIn(cloudAdmin.id, true);

  const status = await link.hubLinkStatus(cloudAdmin.id);
  assert.equal(status.state, "linked");
  assert.equal("canRemoveSignIn" in status ? status.canRemoveSignIn : null, false);

  assert.throws(() => link.forgetHubLink(cloudAdmin.id), /Set a local password/);
  await assert.rejects(link.setHubLinkSignIn(cloudAdmin.id, false), /Set a local password/);
  await assert.rejects(link.startHubLink(cloudAdmin), /Set a local password/);

  const settingsRes = await saveAppSettings(
    { security: { aurralAccounts: false } },
    { actingUserId: cloudAdmin.id },
  );
  assert.ok("error" in settingsRes);

  userOps.updateUser(cloudAdmin.id, { hasLocalPassword: true });
  const unlocked = await link.hubLinkStatus(cloudAdmin.id);
  assert.equal("canRemoveSignIn" in unlocked ? unlocked.canRemoveSignIn : null, true);

  const turnedOff = await link.setHubLinkSignIn(cloudAdmin.id, false);
  assert.equal("allowSignIn" in turnedOff ? turnedOff.allowSignIn : null, false);
  link.forgetHubLink(cloudAdmin.id);
  userOps.deleteUser(cloudAdmin.id);
});

test("POST /api/hub-link requires recent authentication before starting a sign-in link", async () => {
  const { createSession } = await import("../../backend/config/session-helpers.ts");
  const { hashPassword } = await import("../../backend/services/passwordHash.ts");
  const bypassUser = userOps.createUser("lan_admin", hashPassword("secret-pass-123"), "admin");
  assert.ok(bypassUser);
  const stale = createSession(lee.id, null, null, { reauthenticated: false });
  const authed = signedInAs(userOps.getUserById(lee.id) || undefined).route("/", api);

  const staleRes = await authed.request("/hub-link", {
    method: "POST",
    headers: { authorization: `Bearer ${stale.token}` },
  });
  assert.equal(staleRes.status, 401);
  assert.equal(((await staleRes.json()) as { error?: string }).error, "reauth_required");

  const bypassApp = signedInAs(userOps.getUserById(bypassUser.id) || undefined).route("/", api);
  const bypassNoToken = await bypassApp.request("/hub-link", { method: "POST" });
  assert.equal(bypassNoToken.status, 401);

  const reauthRes = await bypassApp.request("/auth/reauth", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ currentPassword: "secret-pass-123" }),
  });
  assert.equal(reauthRes.status, 200);
  const { token: mintedToken } = (await reauthRes.json()) as { token?: string };
  assert.ok(mintedToken);

  const freshRes = await bypassApp.request("/hub-link", {
    method: "POST",
    headers: { authorization: `Bearer ${mintedToken}` },
  });
  assert.equal(freshRes.status, 200);
  assert.equal(((await freshRes.json()) as { state?: string }).state, "pending");
  userOps.deleteUser(bypassUser.id);
});

test("in-app direct Aurral sign-in approves via client token and exchanges for a local session", async () => {
  const { createConnectClientToken } = await import("../../hub/src/connect.ts");
  const { getSessionByToken } = await import("../../backend/config/session-helpers.ts");

  const pending = await link.startHubLink(lee);
  await approve(pending.state === "pending" ? pending.code : "", "account-direct", "direct_user");
  await link.hubLinkStatus(lee.id);
  await link.setHubLinkSignIn(lee.id, true);

  const { token: clientToken } = await createConnectClientToken(hubEnv.DB, {
    accountId: "account-direct",
    clientId: "web",
  });

  const postJson = (path: string, body?: unknown) =>
    app.request(
      `/api${path}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "music.local:2875",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      { incoming: { headers: {}, socket: { remoteAddress: "127.0.0.1" } } },
    );

  const startedRes = await postJson("/auth/hub/direct/start");
  assert.equal(startedRes.status, 200);
  const started = (await startedRes.json()) as {
    requestId: string;
    state: string;
    verifier: string;
    origin: string;
  };
  assert.equal(started.origin, HUB);
  assert.ok(started.requestId && started.state && started.verifier);

  const unauthApprove = await hub.request(
    `${HUB}/v1/connect/sign-in/approve`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: started.requestId }),
    },
    hubEnv,
  );
  assert.equal(unauthApprove.status, 401);

  const approveRes = await hub.request(
    `${HUB}/v1/connect/sign-in/approve`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${clientToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ requestId: started.requestId }),
    },
    hubEnv,
  );
  assert.equal(approveRes.status, 200);
  const approved = (await approveRes.json()) as { code: string; expiresAt: number };
  assert.ok(approved.code.length > 0 && approved.expiresAt > Date.now());

  const badComplete = await postJson("/auth/hub/direct/complete", {
    code: approved.code,
    state: started.state,
    verifier: "wrong-verifier",
  });
  assert.equal(badComplete.status, 400);

  const startedRes2 = await postJson("/auth/hub/direct/start");
  assert.equal(startedRes2.status, 200);
  const started2 = (await startedRes2.json()) as {
    requestId: string;
    state: string;
    verifier: string;
  };
  const approveRes2 = await hub.request(
    `${HUB}/v1/connect/sign-in/approve`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${clientToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ requestId: started2.requestId }),
    },
    hubEnv,
  );
  assert.equal(approveRes2.status, 200);
  const approved2 = (await approveRes2.json()) as { code: string };

  const completed = await postJson("/auth/hub/direct/complete", {
    code: approved2.code,
    state: started2.state,
    verifier: started2.verifier,
  });
  assert.equal(completed.status, 200);
  const body = (await completed.json()) as {
    token: string;
    user: { id: number; username: string };
  };
  assert.equal(body.user.id, lee.id);
  assert.equal(body.user.username, lee.username);
  const session = getSessionByToken(body.token);
  assert.ok(session && session.reauthenticatedAt > 0);

  await link.setHubLinkSignIn(lee.id, false);
  const blockedStart = await postJson("/auth/hub/direct/start");
  assert.equal(blockedStart.status, 403);

  const adminPending = await link.startHubLink(admin);
  await approve(
    adminPending.state === "pending" ? adminPending.code : "",
    "account-direct-admin",
    "direct_admin",
  );
  await link.hubLinkStatus(admin.id);
  await link.setHubLinkSignIn(admin.id, true);

  const startedRes3 = await postJson("/auth/hub/direct/start");
  assert.equal(startedRes3.status, 200);
  const started3 = (await startedRes3.json()) as {
    requestId: string;
    state: string;
    verifier: string;
  };
  const approveRes3 = await hub.request(
    `${HUB}/v1/connect/sign-in/approve`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${clientToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ requestId: started3.requestId }),
    },
    hubEnv,
  );
  assert.equal(approveRes3.status, 200);
  const approved3 = (await approveRes3.json()) as { code: string };
  const disabledComplete = await postJson("/auth/hub/direct/complete", {
    code: approved3.code,
    state: started3.state,
    verifier: started3.verifier,
  });
  assert.equal(disabledComplete.status, 403);
});
