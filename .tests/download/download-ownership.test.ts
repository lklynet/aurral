import { createTrackedJob, trackedJob } from "./fixtures.ts";
import { insertJob } from "../helpers/jobs.ts";
import { libraryDownloadStream } from "../helpers/libraryDownloadStream.ts";
import { test, beforeEach, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [
  state,
  { db },
  { dbOps },
  { downloadTracker },
  ownership,
  cancellation,
  libraryStore,
  { websocketService },
] = await setupIsolatedBackend(
  "download-ownership",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadJobs/downloadOwnership.ts"),
  () => import("../../backend/services/downloadJobs/downloadCancellation.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/websocketService.ts"),
);
const stream = libraryDownloadStream(websocketService);
beforeEach(async () => {
  resetDatabase(db);
  downloadTracker.clearAll();
  await stream.reset();
  dbOps.updateSettings({ integrations: {}, flows: [], staticPlaylists: [] });
});
afterAll(() => {
  stream.stop();
  return cleanupIsolatedState(state);
});

function albumPeers(trackName: string) {
  const [leader, peer] = ["Lead", "Held"].map((role) =>
    createTrackedJob(
      downloadTracker,
      { artistName: "Artist", trackName: `${trackName} ${role}`, albumMbid: trackName },
      "library",
    ),
  );
  assert.ok(leader != null && peer != null);
  db.prepare("UPDATE download_jobs SET request_group_id = ? WHERE id IN (?, ?)").run(
    `${trackName}-request`,
    leader,
    peer,
  );
  downloadTracker.reconcileCommittedJobs();
  downloadTracker.setDownloading(peer);
  return { leader, peer };
}

const handOff = ({ leader, peer }: { leader: string; peer: string }) =>
  ownership.replaceAlbumDownloadLeaderInTransaction(leader, peer);

const transferKeys = () =>
  db
    .prepare<[], { key: string }>(
      "SELECT key FROM settings WHERE key LIKE 'downloadJobTransfers:%' ORDER BY key",
    )
    .all()
    .map((row) => row.key.slice("downloadJobTransfers:".length));

test("a saved handoff Aurral can't read never redirects a queued download", () => {
  const peers = albumPeers("Unreadable");
  const payload = {
    jobId: peers.leader,
    playlistId: "library",
    playlistGeneration: 0,
    downloadAttemptId: cancellation.beginDownloadAttempt(peers.leader),
  };
  db.transaction(() => handOff(peers))();
  downloadTracker.reconcileCommittedJobs();
  db.prepare(
    "UPDATE settings SET value = json_set(value, '$[0].destination', 5) WHERE key = ?",
  ).run(`downloadJobTransfers:${peers.leader}`);

  const resolved = ownership.resolveTransferredDownloadPayload(payload);

  assert.equal(resolved.jobId, peers.leader);
  assert.equal(cancellation.isPipelinePayloadActive(resolved), false);
});

test("rolled-back handoff leaves the continuing process and queued payload unchanged", () => {
  const peers = albumPeers("Rollback");
  const payload = { jobId: peers.leader, playlistId: "library", playlistGeneration: 0 };
  const queueId = insertJob(db, "download-pipeline", payload);
  assert.throws(
    () =>
      db.transaction(() => {
        handOff(peers);
        throw new Error("fixture rollback");
      })(),
    /fixture rollback/,
  );
  downloadTracker.reconcileCommittedJobs();
  assert.ok(downloadTracker.getJob(peers.leader));
  assert.deepEqual(ownership.resolveTransferredDownloadPayload(payload), payload);
  assert.deepEqual(
    JSON.parse(
      db
        .prepare<[number], { payload: string }>("SELECT payload FROM jobs WHERE id = ?")
        .get(queueId)!.payload,
    ),
    payload,
  );
});

test("album leadership moves to a held peer without cancelling shared provider work", () => {
  const releaseMbid = "11111111-1111-4111-8111-111111111111";
  const leader = createTrackedJob(
    downloadTracker,
    { artistName: "Artist", trackName: "First", albumMbid: "album", releaseMbid, discNumber: 1 },
    "library",
  );
  assert.ok(leader != null);
  const peer = createTrackedJob(
    downloadTracker,
    { artistName: "Artist", trackName: "Second", albumMbid: "album", releaseMbid, discNumber: 2 },
    "library",
  );
  assert.ok(peer != null);
  db.prepare("UPDATE download_jobs SET request_group_id = ? WHERE id IN (?, ?)").run(
    "album-request",
    leader,
    peer,
  );
  downloadTracker.reconcileCommittedJobs();
  downloadTracker.setDownloading(peer);
  downloadTracker.markSlskdDispatched(leader);
  downloadTracker.updateDownloadMetadata(leader, {
    downloadSource: "deemix",
    downloadClientId: "existing-queue",
  });
  const payload = {
    jobId: leader,
    playlistId: "library",
    playlistGeneration: 0,
    phase: "poll",
    albumGrab: true,
    albumGroupJobIds: [leader, peer],
    queueUuid: "existing-queue",
    track: { releaseMbid, discNumber: 1 },
  };
  insertJob(db, "download-pipeline", payload);
  const redirect = db.transaction(() =>
    ownership.replaceAlbumDownloadLeaderInTransaction(leader, peer),
  )();
  downloadTracker.reconcileCommittedJobs([redirect]);
  assert.equal(downloadTracker.getJob(leader), null);
  assert.equal(trackedJob(downloadTracker, peer).downloadClientId, "existing-queue");
  assert.equal(downloadTracker.isSlskdDispatched(peer), true);
  const continued = ownership.resolveTransferredDownloadPayload(payload);
  assert.equal(continued.jobId, peer);
  assert.deepEqual(continued.albumGroupJobIds, [peer]);
  assert.equal(continued.queueUuid, "existing-queue");
  assert.equal(continued.track.releaseMbid, releaseMbid);
  assert.equal(continued.track.discNumber, 2);
  assert.equal(cancellation.isPipelinePayloadActive(continued), true);
});

test("completed and removed jobs release their active attempt records", () => {
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "Artist", trackName: "Finished" },
    "attempt-owner",
  );
  assert.ok(jobId != null);
  const attempt = cancellation.beginDownloadAttempt(jobId);
  downloadTracker.setDone(jobId, "/disposable/finished.flac");
  assert.equal(cancellation.getActiveDownloadAttemptId(jobId), null);
  assert.equal(
    cancellation.isPipelinePayloadActive({
      jobId,
      playlistId: "attempt-owner",
      playlistGeneration: 0,
      downloadAttemptId: attempt,
    }),
    false,
  );
  const pendingId = createTrackedJob(
    downloadTracker,
    { artistName: "Artist", trackName: "Removed" },
    "attempt-owner",
  );
  assert.ok(pendingId != null);
  cancellation.beginDownloadAttempt(pendingId);
  downloadTracker.removeJob(pendingId);
  assert.equal(cancellation.getActiveDownloadAttemptId(pendingId), null);
});

test("a saved attempt mismatch lets no queued download step through", () => {
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "Artist", trackName: "Unread attempt" },
    "attempt-check",
  );
  assert.ok(jobId != null);
  cancellation.setActiveDownloadAttemptId(jobId, "attempt-live");
  const owner: {
    jobId: string;
    playlistId: string;
    playlistGeneration: number;
    downloadAttemptId?: null;
  } = { jobId, playlistId: "attempt-check", playlistGeneration: 0 };

  assert.equal(cancellation.isPipelinePayloadActive({ ...owner, downloadAttemptId: null }), false);
  for (const payload of [owner, { ...owner, downloadAttemptId: null }]) {
    assert.equal(
      ownership.resolveTransferredDownloadPayload(payload).downloadAttemptId,
      "unmatched-download-attempt",
    );
  }
});

test("a saved handoff list Aurral can't read never blocks another handoff", () => {
  const peers = albumPeers("Unread list");
  const save = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)");
  save.run("downloadJobTransfers:not-json", "{");
  save.run("downloadJobTransfers:not-objects", '["bad"]');

  db.transaction(() => handOff(peers))();

  assert.deepEqual(transferKeys(), [peers.leader]);
});

test("recording a handoff prunes handoff history for settled downloads only", () => {
  const [done, failed, removed, active, next] = ["Done", "Failed", "Removed", "Active", "Next"].map(
    albumPeers,
  );
  assert.ok(done && failed && removed && active && next);
  for (const peers of [done, failed, removed, active]) db.transaction(() => handOff(peers))();
  db.prepare("UPDATE download_jobs SET status = 'done' WHERE id = ?").run(done.peer);
  db.prepare("UPDATE download_jobs SET status = 'failed' WHERE id = ?").run(failed.peer);
  db.prepare("DELETE FROM download_jobs WHERE id = ?").run(removed.peer);
  db.transaction(() => handOff(next))();

  assert.deepEqual(transferKeys(), [active.leader, next.leader].sort());
});

test("downloads never name a folder or file with a leading or trailing dot", () => {
  assert.equal(
    ownership.downloadDestinationForJob({
      artistName: ".wav_909 & 7thRaw",
      albumName: "...",
      albumMbid: null,
      playlistType: "library",
    }),
    "wav_909 & 7thRaw/Unknown Album",
  );
  assert.equal(
    ownership.downloadDestinationForJob({
      artistName: "N.E.R.D.",
      albumName: "Fly or Die. ",
      albumMbid: null,
      playlistType: "library",
    }),
    "N.E.R.D/Fly or Die",
  );
});

test("albums of one artist that share a title download into their own folders, even before the Library has the album", () => {
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "mbid:weezer",
    mbid: "weezer",
    name: "Weezer",
  });
  const album = (group: string, title: string, releaseDate: string, disambiguation = "") =>
    libraryStore.upsertLibraryAlbum({
      identityKey: `release-group:${group}`,
      mbid: group,
      releaseGroupMbid: group,
      artistId: artist.id,
      title,
      releaseDate,
      metadata: { librarySource: "aurral", disambiguation },
    });
  album("blue", "Weezer", "1994-05-10");
  album("green", "Weezer", "2001-05-15", "Green Album");
  const destination = (albumMbid: string) =>
    ownership.downloadDestinationForJob({
      artistName: "Weezer",
      artistMbid: "weezer",
      albumName: "Weezer",
      albumMbid,
      releaseYear: "2008",
      playlistType: "library",
    });

  assert.deepEqual(["blue", "green", "red"].map(destination), [
    "Weezer/Weezer",
    "Weezer/Weezer (2001)",
    "Weezer/Weezer (2008)",
  ]);

  album("live", "Weezer (2001)", "2001-11-01");
  assert.equal(destination("green"), "Weezer/Weezer (Green Album)");
});

test("handing an album over to its held peer announces the removed leader as finished", async () => {
  const peers = albumPeers("Announced");
  await stream.settled();
  db.transaction(() => handOff(peers))();
  assert.deepEqual(await stream.settled(), [{ started: [], finished: [peers.leader] }]);
});
