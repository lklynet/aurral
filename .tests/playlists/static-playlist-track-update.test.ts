import { test, beforeEach, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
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
  { downloadTracker },
  { playlistManager },
] = await setupIsolatedBackend(
  "static-playlist-track-update",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/playlists/playlistManager.ts"),
);

const { downloadRoot, libraryRoot } = playlistManager;

const createUser = (username: string, role = "user", accessPlaylists = true): RequestUser => {
  const user = requireFixture(
    userOps.createUser(username, "hash", role, { accessPlaylists, accessSettings: false }),
  );
  return { id: user.id, username: user.username, role, permissions: user.permissions };
};

let owner: RequestUser;
let stranger: RequestUser;

const request = async (user: RequestUser, route: string, method = "GET", body?: unknown) => {
  const response = await signedInAs(user)
    .route("/", api)
    .request(route, {
      method,
      ...(body !== undefined && {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
};

const playlistFile = (name: string) => path.join(libraryRoot, `${name}.m3u`);

async function downloadTrack(
  playlistId: string,
  { title = "Kinder der Nacht", album = "Antikorper" } = {},
) {
  const file = path.join(downloadRoot, "Eisbrecher", album, `01 - ${title}.flac`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, title);
  const jobId = requireFixture(
    downloadTracker.addJob(
      { artistName: "Eisbrecher", trackName: title, albumName: album, trackNumber: 1 },
      "library",
    ),
  );
  downloadTracker.setDone(jobId, file, album);
  const playlist = requireFixture(
    flowPlaylistConfig.appendStaticPlaylistTracks(playlistId, [
      {
        artistName: "Eisbrecher",
        trackName: title,
        albumName: album,
        trackNumber: 1,
        canonicalJobId: jobId,
      },
    ]),
  );
  assert.equal(playlist.tracks.length, 1);
  return { jobId, file };
}

beforeEach(async () => {
  resetDatabase(db);
  downloadTracker.clearAll();
  dbOps.updateSettings({ onboardingComplete: true, flows: [], staticPlaylists: [] });
  invalidateFlowPlaylistConfigCache();
  await fs.rm(downloadRoot, { recursive: true, force: true });
  owner = createUser("owner");
  stranger = createUser("stranger");
});

afterAll(async () => {
  await cleanupIsolatedState(state);
});

const jobRow = (jobId: string) =>
  db.prepare("SELECT artist_name, track_name FROM download_jobs WHERE id = ?").get(jobId) as {
    artist_name: string;
    track_name: string;
  };

test("the tracker writes a renamed track's names and nothing else", () => {
  const jobId = requireFixture(
    downloadTracker.addJob({ artistName: "Eisbrecher", trackName: "Kinder der Nacht" }, "library"),
  );

  assert.equal(
    downloadTracker.setTrackNames(jobId, { trackName: "Kinder der Nacht (Live)" }),
    true,
  );
  assert.equal(
    downloadTracker.setTrackNames(jobId, { trackName: "Kinder der Nacht (Live)" }),
    false,
  );

  assert.equal(jobRow(jobId).track_name, "Kinder der Nacht (Live)");
  assert.equal(jobRow(jobId).artist_name, "Eisbrecher");
});

test("PATCH renames the file, the row and the playlist entry", async () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Mix", ownerUserId: owner.id });
  const { jobId, file } = await downloadTrack(playlist.id);
  const before = requireFixture(downloadTracker.getJob(jobId));

  const { status, body } = await request(
    owner,
    `/playlists/static-playlists/${playlist.id}/tracks/${jobId}`,
    "PATCH",
    { trackName: "Kinder der Nacht (Live)" },
  );

  assert.equal(status, 200);
  assert.equal(body.success, true);
  const job = requireFixture(downloadTracker.getJob(jobId));
  assert.equal(job.id, before.id);
  assert.equal(job.createdAt, before.createdAt);
  assert.equal(job.trackName, "Kinder der Nacht (Live)");
  assert.equal(jobRow(jobId).track_name, "Kinder der Nacht (Live)");
  const renamed = path.join(
    downloadRoot,
    "Eisbrecher",
    "Antikorper",
    "01 - Kinder der Nacht (Live).flac",
  );
  assert.equal(job.finalPath, renamed);
  assert.equal(await fs.readFile(renamed, "utf8"), "Kinder der Nacht");
  assert.equal(await fs.stat(file).catch(() => null), null);
  assert.match(
    await fs.readFile(playlistFile("Mix"), "utf8"),
    /01 - Kinder der Nacht \(Live\)\.flac/,
  );
});

test("PUT an album keeps the row, repoints it, and rewrites the playlist file", async () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Mix", ownerUserId: owner.id });
  const { jobId } = await downloadTrack(playlist.id);
  const before = requireFixture(downloadTracker.getJob(jobId));

  const { status, body } = await request(
    owner,
    `/playlists/static-playlists/${playlist.id}/tracks/${jobId}`,
    "PUT",
    {
      albumName: "Antikorper (2006)",
      albumMbid: "7c6b644a-8469-34da-aae2-7796ab951c9e",
      releaseYear: "2006",
    },
  );

  assert.equal(status, 200);
  const job = body.job as Record<string, unknown>;
  assert.equal(job.id, before.id);
  assert.equal(job.albumMbid, "7c6b644a-8469-34da-aae2-7796ab951c9e");
  assert.equal(job.releaseYear, "2006");
  assert.equal(
    job.finalPath,
    path.join(downloadRoot, "Eisbrecher", "Antikorper (2006)", "01 - Kinder der Nacht.flac"),
  );
  const tracks = requireFixture(flowPlaylistConfig.getStaticPlaylist(playlist.id)).tracks;
  assert.equal(tracks.length, 1);
  assert.equal(requireFixture(tracks[0]).albumName, "Antikorper (2006)");
  assert.match(await fs.readFile(playlistFile("Mix"), "utf8"), /Antikorper \(2006\)/);
});

test("a partial body leaves the columns it did not name alone", async () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Mix", ownerUserId: owner.id });
  const { jobId } = await downloadTrack(playlist.id);

  const { status } = await request(
    owner,
    `/playlists/static-playlists/${playlist.id}/tracks/${jobId}`,
    "PATCH",
    { durationMs: 214_000 },
  );

  assert.equal(status, 200);
  const job = requireFixture(downloadTracker.getJob(jobId));
  assert.equal(job.artistName, "Eisbrecher");
  assert.equal(job.trackName, "Kinder der Nacht");
  assert.equal(job.albumName, "Antikorper");
  assert.equal(job.durationMs, 214_000);
});

test("an unknown playlist, an unknown job, and another playlist's job all answer 404", async () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Mix", ownerUserId: owner.id });
  const other = flowPlaylistConfig.createStaticPlaylist({ name: "Other", ownerUserId: owner.id });
  const { jobId } = await downloadTrack(playlist.id);

  const missingPlaylist = await request(
    owner,
    "/playlists/static-playlists/nope/tracks/nope",
    "PATCH",
    { trackName: "A" },
  );
  const missingJob = await request(
    owner,
    `/playlists/static-playlists/${playlist.id}/tracks/nope`,
    "PATCH",
    { trackName: "A" },
  );
  const foreignJob = await request(
    owner,
    `/playlists/static-playlists/${other.id}/tracks/${jobId}`,
    "PATCH",
    { trackName: "A" },
  );

  assert.deepEqual([missingPlaylist.status, missingJob.status, foreignJob.status], [404, 404, 404]);
  assert.deepEqual(
    [missingPlaylist.body.error, missingJob.body.error, foreignJob.body.error],
    ["Playlist not found", "Track not found", "Track not found"],
  );
});

test("validation rejects empty names, a bad UUID, a read-only key, and an empty body", async () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Mix", ownerUserId: owner.id });
  const { jobId } = await downloadTrack(playlist.id);
  const route = `/playlists/static-playlists/${playlist.id}/tracks/${jobId}`;

  const emptyName = await request(owner, route, "PATCH", { trackName: "  " });
  const badUuid = await request(owner, route, "PATCH", { albumMbid: "nope" });
  const readOnly = await request(owner, route, "PATCH", { status: "done" });
  const empty = await request(owner, route, "PATCH", {});

  assert.deepEqual(
    [emptyName.status, badUuid.status, readOnly.status, empty.status],
    [400, 400, 400, 400],
  );
  assert.match(String(emptyName.body.message), /trackName is required/);
  assert.match(String(badUuid.body.message), /albumMbid must be a UUID/);
  assert.match(String(readOnly.body.message), /Read-only: status/);
});

test("a downloading row answers 409 and applies with ?force=1", async () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Mix", ownerUserId: owner.id });
  const { jobId } = await downloadTrack(playlist.id);
  downloadTracker.setDownloading(jobId, null);

  const refused = await request(
    owner,
    `/playlists/static-playlists/${playlist.id}/tracks/${jobId}`,
    "PATCH",
    { trackName: "Kinder der Nacht (Live)" },
  );
  const forced = await request(
    owner,
    `/playlists/static-playlists/${playlist.id}/tracks/${jobId}?force=1`,
    "PATCH",
    { trackName: "Kinder der Nacht (Live)" },
  );

  assert.equal(refused.status, 409);
  assert.equal(refused.body.status, "downloading");
  assert.equal(forced.status, 200);
  assert.equal(requireFixture(downloadTracker.getJob(jobId)).trackName, "Kinder der Nacht (Live)");
});

test("a stranger gets 404 and a member can edit", async () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({ name: "Mix", ownerUserId: owner.id });
  const { jobId } = await downloadTrack(playlist.id);
  const member = createUser("member");
  flowPlaylistConfig.updateStaticPlaylist(playlist.id, { memberUserIds: [member.id] });
  const route = `/playlists/static-playlists/${playlist.id}/tracks/${jobId}`;

  assert.equal((await request(stranger, route, "PATCH", { trackName: "A" })).status, 404);
  const allowed = await request(member, route, "PATCH", { trackName: "B" });
  assert.equal(allowed.status, 200);
  assert.equal(requireFixture(downloadTracker.getJob(jobId)).trackName, "B");
});
