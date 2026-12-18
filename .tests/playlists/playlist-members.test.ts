import assert from "node:assert/strict";
import * as v from "valibot";
import { test, beforeEach, afterAll, afterEach, vi } from "vite-plus/test";
import { requireFixture } from "./fixtures.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";
import type { RequestUser } from "../../backend/middleware/requestUser.ts";

const [
  state,
  { db },
  { dbOps, userOps },
  { flowPlaylistConfig, invalidateFlowPlaylistConfigCache },
  { api },
  { getPlaylistStatusSnapshot },
  { playlistOperationQueue },
  { downloadTracker },
  { playlistManager },
  subsonic,
  { trackAdders },
  playlistOperations,
  media,
  { playlistsAwaitingAudio },
] = await setupIsolatedBackend(
  "playlist-members",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/services/playlists/playlistStatusSnapshot.ts"),
  () => import("../../backend/services/playlists/playlistOperationQueue.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/playlists/playlistManager.ts"),
  () => import("../../backend/services/subsonicLibraryService.ts"),
  () => import("../../backend/services/playlists/playlistMembers.ts"),
  () => import("../../backend/services/playlists/playlistOperations.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/playlists/smartOrganize.ts"),
);

const createUser = (username: string, role = "user", accessPlaylists = true): RequestUser => {
  const user = requireFixture(
    userOps.createUser(username, "hash", role, { accessPlaylists, accessSettings: false }),
  );
  return { id: user.id, username: user.username, role, permissions: user.permissions };
};

let lee: RequestUser;
let mia: RequestUser;
let kit: RequestUser;
let root: RequestUser;

const request = async (user: RequestUser, path: string, method = "GET", body?: unknown) => {
  const response = await signedInAs(user)
    .route("/", api)
    .request(path, {
      method,
      ...(body !== undefined && {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    });
  const json: unknown = await response.json();
  return { status: response.status, body: json };
};

const sharedPlaylist = (
  overrides: Parameters<typeof flowPlaylistConfig.createStaticPlaylist>[0],
) => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({ ownerUserId: lee.id, ...overrides });
  return requireFixture(
    flowPlaylistConfig.updateStaticPlaylist(playlist.id, { memberUserIds: [mia.id] }),
  );
};

beforeEach(() => {
  resetDatabase(db);
  downloadTracker.clearAll();
  dbOps.updateSettings({ onboardingComplete: true, flows: [], staticPlaylists: [] });
  invalidateFlowPlaylistConfigCache();
  lee = createUser("lee");
  mia = createUser("mia");
  kit = createUser("kit");
  root = createUser("root", "admin");
  vi.spyOn(playlistOperationQueue, "enqueuePayload").mockResolvedValue({
    queued: true,
    operationId: 1,
  });
  vi.spyOn(playlistManager, "requestPlaylistSync").mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  db.close();
  await cleanupIsolatedState(state);
});

test("playlist details carry through creation, editing and clearing across clients", async () => {
  const base = "/playlists/static-playlists";
  vi.mocked(playlistOperationQueue.enqueuePayload).mockImplementation(async (payload) => {
    await playlistOperations.processPlaylistOperation(payload);
    return { queued: true, operationId: 1 };
  });
  const created = await request(lee, base, "POST", {
    name: "Night Drive",
    description: "  After dark  ",
  });
  assert.equal(created.status, 200);
  const snapshot = () =>
    requireFixture(getPlaylistStatusSnapshot({ user: lee }).staticPlaylists[0]);
  const playlist = snapshot();
  assert.equal(playlist.description, "After dark");
  const path = `${base}/${playlist.id}`;
  assert.equal(
    (await request(lee, path, "PUT", { description: "For the drive home", recordHistory: false }))
      .status,
    200,
  );
  assert.equal(snapshot().recordHistory, false);
  assert.equal(
    subsonic.getSubsonicPlaylists(lee).find((entry) => entry.name === playlist.name)?.comment,
    "For the drive home",
  );
  assert.equal((await request(lee, path, "PUT", { description: null })).status, 200);
  assert.equal(snapshot().description ?? null, null);
  assert.equal(snapshot().recordHistory, false);
});

test("members edit tracks and only the owner or an admin changes the playlist", async () => {
  const base = "/playlists/static-playlists";
  const cases = [
    ["owner", () => lee, [200, 200, 200, 200, 200, 200, 200]],
    ["member", () => mia, [200, 200, 200, 403, 403, 403, 403]],
    ["stranger", () => kit, [404, 404, 404, 404, 404, 404, 404]],
    ["admin", () => root, [200, 200, 200, 200, 200, 200, 200]],
  ] as const;
  for (const [actor, user, expected] of cases) {
    const { id } = sharedPlaylist({ name: `Shared by ${actor}` });
    const statuses = [
      (await request(user(), `/playlists/jobs/${id}`)).status,
      (await request(user(), `${base}/${id}/track-order`, "PUT", { jobIds: [] })).status,
      (
        await request(user(), `${base}/${id}/tracks`, "POST", {
          tracks: [{ artistName: "Artist", trackName: "Song" }],
        })
      ).status,
      (await request(user(), `${base}/${id}/track-order`, "PUT", { smartOrganize: true })).status,
      (await request(user(), `${base}/${id}/record-history`, "PUT", { enabled: false })).status,
      (
        await request(user(), `${base}/${id}`, "PUT", {
          name: "Renamed",
          description: "Shared",
          recordHistory: false,
        })
      ).status,
      (await request(user(), `${base}/${id}/members`, "POST", { username: "kit" })).status,
    ];
    assert.deepEqual(statuses, expected, actor);
  }
  assert.ok(
    vi
      .mocked(playlistOperationQueue.enqueuePayload)
      .mock.calls.some(
        ([payload]) =>
          payload.kind === "static-playlist-append-tracks" && payload.actorUserId === mia.id,
      ),
  );
});

test("the owner sees who can be added and each refusal is explained", async () => {
  createUser("nova-off", "user", false);
  db.prepare(
    "INSERT INTO hub_links (user_id, origin, token, handle, linked_at) VALUES (?, 'https://hub.test', 't', 'kat', 1)",
  ).run(kit.id);
  const playlist = sharedPlaylist({ name: "Road trip" });
  const people = `/playlists/static-playlists/${playlist.id}/people`;
  assert.deepEqual((await request(lee, people)).body, {
    people: [
      { id: kit.id, username: "kit", handle: "kat" },
      { id: root.id, username: "root", handle: null },
    ],
  });
  assert.equal((await request(mia, people)).status, 403);
  const syncing = flowPlaylistConfig.createStaticPlaylist({
    name: "Synced",
    ownerUserId: lee.id,
    importSource: {
      provider: "spotify-playlist",
      externalId: "abc",
      syncEnabled: true,
      syncIntervalHours: 24,
    },
  });
  const cases = [
    [playlist.id, "nova", 404, "No one on this server is called nova."],
    [playlist.id, "MIA", 409, "mia is already on this playlist."],
    [playlist.id, "lee", 409, "lee owns this playlist."],
    [playlist.id, "nova-off", 409, "nova-off can't use playlists on this server."],
    [syncing.id, "kit", 409, "This playlist syncs from Spotify, so it can't have collaborators."],
  ] as const;
  const syncingPeople = await request(lee, `/playlists/static-playlists/${syncing.id}/people`);
  assert.deepEqual(
    [syncingPeople.status, syncingPeople.body],
    [409, { error: "This playlist syncs from Spotify, so it can't have collaborators." }],
  );
  for (const [id, username, status, error] of cases) {
    const response = await request(lee, `/playlists/static-playlists/${id}/members`, "POST", {
      username,
    });
    assert.deepEqual([response.status, response.body], [status, { error }], username);
  }
  const added = await request(lee, `/playlists/static-playlists/${playlist.id}/members`, "POST", {
    username: " Kit ",
  });
  assert.deepEqual(added.body, {
    members: [
      { id: mia.id, username: "mia", handle: null },
      { id: kit.id, username: "kit", handle: "kat" },
    ],
  });
});

test("a playlist with collaborators can't sync or be replaced wholesale", async () => {
  const playlist = sharedPlaylist({
    name: "Imported",
    importSource: { provider: "spotify-playlist", externalId: "abc", syncEnabled: false },
  });
  const path = `/playlists/static-playlists/${playlist.id}`;
  const replaced = await request(lee, path, "PUT", { tracks: [] });
  const synced = await request(lee, path, "PUT", {
    importSource: { syncEnabled: true, syncIntervalHours: 24 },
  });
  const syncedNow = await request(lee, `${path}/sync`, "POST");
  assert.deepEqual([replaced.status, synced.status, syncedNow.status], [409, 409, 409]);
  await assert.rejects(
    playlistOperations.updateStaticPlaylist({
      playlistId: playlist.id,
      hasImportSourceUpdate: true,
      importSource: { ...playlist.importSource, syncEnabled: true },
    }),
    /collaborators/,
  );
  assert.equal(
    requireFixture(flowPlaylistConfig.getStaticPlaylist(playlist.id)).importSource?.syncEnabled,
    false,
  );
});

test("a member who leaves loses the playlist at once and can't remove others", async () => {
  const playlist = sharedPlaylist({ name: "Leaving" });
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, { memberUserIds: [mia.id, kit.id] });
  const members = `/playlists/static-playlists/${playlist.id}/members`;
  const snapshot = getPlaylistStatusSnapshot({ user: mia });
  assert.deepEqual(requireFixture(snapshot.staticPlaylists[0]).members, [
    { id: mia.id, username: "mia", handle: null },
    { id: kit.id, username: "kit", handle: null },
  ]);

  assert.equal((await request(mia, `${members}/${kit.id}`, "DELETE")).status, 403);
  const left = await request(mia, `${members}/${mia.id}`, "DELETE");
  assert.deepEqual(left.body, { members: [{ id: kit.id, username: "kit", handle: null }] });
  assert.equal((await request(mia, `/playlists/jobs/${playlist.id}`)).status, 404);
  assert.equal(getPlaylistStatusSnapshot({ user: mia }).staticPlaylists.length, 0);
  assert.equal(subsonic.getSubsonicPlaylist(`shared:${playlist.id}`, mia), null);

  await request(lee, `${members}/${kit.id}`, "DELETE");
  assert.equal(
    requireFixture(flowPlaylistConfig.getStaticPlaylist(playlist.id)).memberUserIds,
    undefined,
  );
});

test("tracks remember who added them, and copies start fresh", async () => {
  const playlist = sharedPlaylist({ name: "Mixed" });
  const add = (trackName: string, actor: number) => {
    const canonicalJobId = requireFixture(
      downloadTracker.addJob({ artistName: "Artist", trackName }, "library", {
        startedByPlaylist: playlist.id,
      }),
    );
    flowPlaylistConfig.appendStaticPlaylistTracks(
      playlist.id,
      [{ artistName: "Artist", trackName, canonicalJobId, addedByUserId: kit.id }],
      actor,
    );
  };
  add("Owner pick", lee.id);
  add("Member pick", mia.id);
  const stored = requireFixture(flowPlaylistConfig.getStaticPlaylist(playlist.id));
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, {
    tracks: [...stored.tracks].reverse(),
    actorUserId: lee.id,
  });

  const jobs = await request(mia, `/playlists/jobs/${playlist.id}`);
  assert.deepEqual(
    v
      .parse(
        v.array(
          v.looseObject({
            trackName: v.string(),
            addedBy: v.nullable(v.string()),
            releaseTitle: v.nullable(v.string()),
          }),
        ),
        jobs.body,
      )
      .map((job) => [job.trackName, job.addedBy]),
    [
      ["Member pick", "mia"],
      ["Owner pick", "lee"],
    ],
  );
  db.prepare("UPDATE playlist_tracks SET added_at = 1 WHERE playlist_id = ?").run(playlist.id);
  invalidateFlowPlaylistConfigCache();
  const copiedAt = Date.now();
  const copy = flowPlaylistConfig.createStaticPlaylist({
    name: "Copy",
    ownerUserId: kit.id,
    tracks: requireFixture(flowPlaylistConfig.getStaticPlaylist(playlist.id)).tracks,
  });
  assert.deepEqual(
    copy.tracks.map((track) => track.addedByUserId),
    [undefined, undefined],
  );
  assert.ok(copy.tracks.every((track) => Number(track.addedAt) >= copiedAt));
});

test("deleting the owner hands the playlist to its first member", async () => {
  const playlist = sharedPlaylist({
    name: "Inherited",
    tracks: [{ artistName: "Artist", trackName: "Old owner pick", canonicalJobId: "job-1" }],
  });
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, { memberUserIds: [mia.id, kit.id] });
  assert.equal((await request(root, `/users/${lee.id}`, "DELETE")).status, 200);
  const inherited = requireFixture(flowPlaylistConfig.getStaticPlaylist(playlist.id));
  assert.deepEqual([inherited.ownerUserId, inherited.memberUserIds], [mia.id, [kit.id]]);
  assert.deepEqual(trackAdders(inherited), new Map([["job-1", null]]));
});

test("Subsonic lists collaborators and keeps the owner's edits to the owner", async () => {
  const playlist = sharedPlaylist({ name: "Shared on Subsonic" });
  const listed = subsonic.getSubsonicPlaylists(mia).find((entry) => entry.name === playlist.name);
  assert.deepEqual([listed?.owner, listed?.allowedUser], ["lee", ["mia"]]);
  for (const edit of [
    () =>
      subsonic.updateSubsonicPlaylist(mia, { playlistId: `shared:${playlist.id}`, name: "Mine" }),
    () =>
      subsonic.updateSubsonicPlaylist(mia, { playlistId: `shared:${playlist.id}`, songIds: [] }),
    () => subsonic.deleteSubsonicPlaylist(mia, `shared:${playlist.id}`),
  ]) {
    await assert.rejects(edit, { code: "SUBSONIC_PLAYLIST_READ_ONLY" });
  }
  assert.ok(
    await subsonic.updateSubsonicPlaylist(mia, {
      playlistId: `shared:${playlist.id}`,
      name: playlist.name,
    }),
  );
});

test("synced playlists reject track edits until detached permanently", async () => {
  const base = "/playlists/static-playlists";
  const jobId = requireFixture(
    downloadTracker.addJob({ artistName: "Artist", trackName: "Song" }, "library"),
  );
  const synced = flowPlaylistConfig.createStaticPlaylist({
    name: "Synced Mix",
    ownerUserId: lee.id,
    tracks: [{ artistName: "Artist", trackName: "Song", canonicalJobId: jobId }],
    importSource: {
      provider: "spotify-playlist",
      externalId: "sp-1",
      syncEnabled: true,
      syncIntervalHours: 24,
    },
  });
  const editable = flowPlaylistConfig.createStaticPlaylist({
    name: "Editable Mix",
    ownerUserId: lee.id,
    tracks: [{ artistName: "Artist", trackName: "Song", canonicalJobId: jobId }],
  });

  const refusals = [
    await request(lee, `${base}/${synced.id}/tracks`, "POST", {
      tracks: [{ artistName: "Other", trackName: "Track" }],
    }),
    await request(lee, `${base}/${synced.id}/tracks/${jobId}`, "DELETE"),
    await request(lee, `${base}/${synced.id}/track-order`, "PUT", { jobIds: [jobId] }),
    await request(lee, `${base}/${synced.id}/track-order`, "PUT", { smartOrganize: true }),
    await request(lee, `${base}/${synced.id}/track-removals`, "POST", { jobIds: [jobId] }),
    await request(lee, `${base}/${synced.id}/track-moves`, "POST", {
      jobIds: [jobId],
      target: { playlistId: editable.id },
    }),
    await request(lee, `${base}/${editable.id}/track-moves`, "POST", {
      jobIds: [jobId],
      target: { playlistId: synced.id },
    }),
    await request(lee, `${base}/${synced.id}`, "PUT", { tracks: [] }),
  ];
  assert.deepEqual(
    refusals.map((response) => response.status),
    [409, 409, 409, 409, 409, 409, 409, 409],
  );
  assert.equal(
    (await request(lee, `${base}/${synced.id}`, "PUT", { name: "Renamed" })).status,
    200,
  );

  const detach = await request(lee, `${base}/${synced.id}`, "PUT", { importSource: null });
  assert.equal(detach.status, 200);
  const detachPayload = vi.mocked(playlistOperationQueue.enqueuePayload).mock.calls.at(-1)?.[0];
  assert.equal(detachPayload?.kind, "static-playlist-update");
  await playlistOperations.updateStaticPlaylist(detachPayload);

  assert.equal(flowPlaylistConfig.getStaticPlaylist(synced.id)?.importSource, null);
  assert.equal((await request(lee, `${base}/${synced.id}/sync`, "POST")).status, 409);
  assert.equal(
    (
      await request(lee, `${base}/${synced.id}/tracks`, "POST", {
        tracks: [{ artistName: "Other", trackName: "Track" }],
      })
    ).status,
    200,
  );
  assert.equal(
    (await request(lee, `${base}/${synced.id}/track-order`, "PUT", { jobIds: [jobId] })).status,
    200,
  );
  assert.equal(
    (await request(lee, `${base}/${synced.id}/members`, "POST", { username: "mia" })).status,
    200,
  );
});

function song(bpm: number, analyzed = true) {
  const name = String(bpm);
  const track = media.upsertLibraryTrack({ identityKey: name, title: name, artistName: name });
  const file = media.upsertLibraryMediaFile({
    trackId: track.id,
    source: "readonly",
    path: `/music/${name}.flac`,
  });
  assert.ok(file);
  const analyze = () =>
    db
      .prepare("UPDATE audio_profiles SET bpm=?, features=zeroblob(192) WHERE file_id=?")
      .run(bpm, file.id);
  if (analyzed) analyze();
  return {
    track: { artistName: name, trackName: name, libraryTrackId: track.id },
    analyze,
    fileId: file.id,
  };
}

test("Smart organize saves the order, fits new tracks around manual edits and stops when disabled", async () => {
  const { id } = sharedPlaylist({
    name: "Pace",
    tracks: [90, 126, 98, 117].map((n) => song(n).track),
  });
  const path = `/playlists/static-playlists/${id}/track-order`;
  const playlist = () => requireFixture(flowPlaylistConfig.getStaticPlaylist(id));
  const order = () => playlist().tracks.map((track) => Number(track.trackName));
  const enabled = await request(lee, path, "PUT", { smartOrganize: true });
  assert.equal(enabled.status, 200);
  invalidateFlowPlaylistConfigCache();
  assert.equal(playlist().smartOrganize, true);
  assert.deepEqual(order(), [90, 98, 117, 126]);
  const { undo } = v.parse(v.object({ undo: v.unknown() }), enabled.body);
  assert.equal((await request(lee, path, "PUT", { smartOrganize: false, undo })).status, 200);
  assert.deepEqual(order(), [90, 126, 98, 117]);
  assert.equal(playlist().smartOrganize, false);
  const again = await request(lee, path, "PUT", { smartOrganize: true });
  const jobIds = playlist()
    .tracks.map((track) => track.membershipId)
    .reverse();
  assert.equal((await request(mia, path, "PUT", { jobIds })).status, 200);
  flowPlaylistConfig.appendStaticPlaylistTracks(id, [song(106).track], mia.id);
  assert.deepEqual(order(), [126, 117, 106, 98, 90]);
  assert.equal(playlist().tracks[2]?.addedByUserId, mia.id);
  const stale = v.parse(v.object({ undo: v.unknown() }), again.body);
  assert.equal(
    (await request(lee, path, "PUT", { smartOrganize: false, undo: stale.undo })).status,
    409,
  );
  assert.equal((await request(lee, path, "PUT", { smartOrganize: false })).status, 200);
  flowPlaylistConfig.appendStaticPlaylistTracks(id, [song(110).track]);
  assert.deepEqual(order(), [126, 117, 106, 98, 90, 110]);
});

test("a pending track moves once when analysis finishes after a cache reload", async () => {
  const pending = song(106, false);
  const { id } = sharedPlaylist({
    name: "Later",
    tracks: [song(90).track, song(120).track, pending.track],
  });
  await playlistOperations.setSmartOrganize(id, true);
  invalidateFlowPlaylistConfigCache();
  const order = () =>
    flowPlaylistConfig.getStaticPlaylist(id)?.tracks.map((track) => Number(track.trackName));
  assert.deepEqual(order(), [90, 120, 106]);
  pending.analyze();
  const entityIds = playlistsAwaitingAudio([pending.fileId]);
  assert.deepEqual(entityIds, [id]);
  await playlistManager.syncPlaylists({ entityIds });
  assert.deepEqual(order(), [90, 106, 120]);
  assert.deepEqual(playlistsAwaitingAudio([pending.fileId]), []);
});

test("sound groups songs at the same tempo without moving an unavailable track", async () => {
  const tracks = [1, 2, 3, 4].map((n) => {
    const { fileId, track } = song(n, false);
    const features = new Float32Array(48).fill(n % 2);
    db.prepare("UPDATE audio_profiles SET bpm=110, features=? WHERE file_id=?").run(
      Buffer.from(features.buffer),
      fileId,
    );
    return track;
  });
  const { id } = sharedPlaylist({
    name: "Same pace",
    tracks: [
      ...tracks.slice(0, 2),
      { artistName: "Waiting", trackName: "Pending" },
      ...tracks.slice(2),
    ],
  });
  await playlistOperations.setSmartOrganize(id, true);
  assert.deepEqual(
    flowPlaylistConfig.getStaticPlaylist(id)?.tracks.map((track) => track.trackName),
    ["1", "3", "Pending", "2", "4"],
  );
});
