import assert from "node:assert/strict";
import { afterAll, beforeEach, test } from "vite-plus/test";
import { Hono } from "hono";
import type { AppEnv, RequestUser } from "../../backend/middleware/requestUser.ts";
import {
  DOWNLOAD_STATE_MAX_KEY_LENGTH,
  DOWNLOAD_STATE_MAX_TARGETS,
} from "../../lib/apiContract.ts";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { downloadTracker },
  { recordTrackJobQueued },
  downloadsRoute,
  healthRoute,
] = await setupIsolatedBackend(
  "scoped-download-state",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/aurralHistoryService.ts"),
  () => import("../../backend/routes/library/handlers/downloads.ts"),
  () => import("../../backend/routes/health.ts"),
);

const makeUser = (
  id: number,
  role: "admin" | "user",
  permissions: Partial<RequestUser["permissions"]> = {},
): RequestUser => ({
  id,
  username: `user-${id}`,
  role,
  permissions: {
    addArtist: false,
    addAlbum: false,
    deleteArtist: false,
    deleteAlbum: false,
    deleteTrack: false,
    editArtistMetadata: false,
    editAlbumMetadata: false,
    changeMonitoring: false,
    accessPlaylists: false,
    accessFlows: false,
    shareFiles: false,
    ...permissions,
  },
});

let currentUser: RequestUser = makeUser(1, "admin");

const app = new Hono<AppEnv>()
  .use(async (c, next) => {
    c.set("user", currentUser);
    await next();
  })
  .route("/api", downloadsRoute.default)
  .route("/api", healthRoute.default);

const postState = async (body: Record<string, unknown>) => {
  const res = await app.request("/api/library/downloads/state", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200);
  return (await res.json()) as {
    albums: string[];
    artists: string[];
    tracks: {
      mbid: string | null;
      artistName: string;
      trackName: string;
      albumMbid: string | null;
      albumName: string | null;
      status: string;
    }[];
    issues: {
      mbid: string | null;
      artistName: string;
      trackName: string;
      albumMbid: string | null;
      albumName: string | null;
      status: string;
      jobId: string | null;
    }[];
  };
};

beforeEach(() => {
  resetDatabase(db);
  currentUser = makeUser(1, "admin");
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("bootstrap advertises scopedDownloadState", async () => {
  const res = await app.request("/api/health/bootstrap");
  assert.equal(res.status, 200);
  const body = (await res.json()) as { api: { features: string[] } };
  assert.ok(body.api.features.includes("scopedDownloadState"));
});

test("POST /api/library/downloads/state filters albums, artists, tracks (ASCII + Unicode), and user-scoped issues", async () => {
  const albumA = "11111111-1111-4111-8111-111111111111";
  const albumOther = "22222222-2222-4222-8222-222222222222";
  const artistA = "33333333-3333-4333-8333-333333333333";
  const artistSingle = "44444444-4444-4444-8444-444444444444";
  const trackMbidA = "55555555-5555-4555-8555-555555555555";
  const trackMbidFail = "66666666-6666-4666-8666-666666666666";
  const trackMbidBlock = "77777777-7777-4777-8777-777777777777";

  const idAlbum = downloadTracker.addJob(
    {
      artistName: "Artist A",
      trackName: "Song A",
      albumName: "Album A",
      albumMbid: albumA,
      artistMbid: artistA,
      trackMbid: trackMbidA,
      requestGroupId: "group-a",
    },
    "library",
  );
  assert.ok(idAlbum);
  downloadTracker.setDownloading(idAlbum);

  // Single-track download (no requestGroupId): must NOT mark album/artist downloading
  downloadTracker.addJob(
    {
      artistName: "Artist Single",
      trackName: "Café Bleu",
      albumName: "Single Release",
      albumMbid: albumOther,
      artistMbid: artistSingle,
      trackMbid: null,
    },
    "library",
  );

  // Unrelated active library job & playlist job
  downloadTracker.addJob(
    {
      artistName: "Noise Artist",
      trackName: "Noise Song",
      albumMbid: "99999999-9999-4999-8999-999999999999",
      artistMbid: "88888888-8888-4888-8888-888888888888",
      requestGroupId: "group-noise",
    },
    "library",
  );
  downloadTracker.addJob(
    {
      artistName: "Artist A",
      trackName: "Song A",
      albumMbid: albumA,
      artistMbid: artistA,
      trackMbid: trackMbidA,
      requestGroupId: "group-flow",
    },
    "flow-1",
  );

  // Failed & blocked issues requested by user 4
  const failedId = downloadTracker.addJob(
    {
      artistName: "Artist A",
      trackName: "Broken Song",
      albumMbid: albumA,
      trackMbid: trackMbidFail,
    },
    "library",
  );
  const blockedId = downloadTracker.addJob(
    {
      artistName: "Artist A",
      trackName: "Held Song",
      albumMbid: albumA,
      trackMbid: trackMbidBlock,
    },
    "library",
  );
  assert.ok(failedId && blockedId);
  const requester = makeUser(4, "user", { addAlbum: true });
  recordTrackJobQueued(downloadTracker.getJob(failedId), requester);
  recordTrackJobQueued(downloadTracker.getJob(blockedId), requester);
  downloadTracker.setFailed(failedId, "No match");
  downloadTracker.setBlocked(blockedId, "Needs review");

  // Query with uppercase MBIDs + Unicode track name
  const query = {
    albums: [albumA.toUpperCase(), albumOther],
    artists: [artistA.toUpperCase(), artistSingle],
    trackMbids: [trackMbidA.toUpperCase(), trackMbidFail, trackMbidBlock],
    trackNames: ["café bleu"],
  };

  // Admin sees both issue jobIds
  const adminResult = await postState(query);
  assert.deepEqual(adminResult.albums, [albumA]);
  assert.deepEqual(adminResult.artists, [artistA]);
  assert.deepEqual(adminResult.tracks.map((t) => [t.trackName, t.status]).sort(), [
    ["Café Bleu", "pending"],
    ["Song A", "downloading"],
  ]);
  assert.deepEqual(adminResult.issues.map((i) => [i.status, i.jobId]).sort(), [
    ["blocked", blockedId],
    ["failed", failedId],
  ]);

  // Another non-admin user sees issues with null jobIds
  currentUser = makeUser(5, "user", { addAlbum: true });
  const otherResult = await postState(query);
  assert.deepEqual(otherResult.issues.map((i) => [i.status, i.jobId]).sort(), [
    ["blocked", null],
    ["failed", null],
  ]);

  // Requester without addAlbum can retry failed, cannot review blocked
  currentUser = makeUser(4, "user", { addAlbum: false });
  const requesterNoReview = await postState(query);
  assert.deepEqual(requesterNoReview.issues.map((i) => [i.status, i.jobId]).sort(), [
    ["blocked", null],
    ["failed", failedId],
  ]);

  // Requester with addAlbum gets both jobIds
  currentUser = requester;
  const requesterFull = await postState(query);
  assert.deepEqual(requesterFull.issues.map((i) => [i.status, i.jobId]).sort(), [
    ["blocked", blockedId],
    ["failed", failedId],
  ]);

  // Empty request returns empty arrays
  const empty = await postState({});
  assert.deepEqual(empty, { albums: [], artists: [], tracks: [], issues: [] });
});

test("POST /api/library/downloads/state matches non-ASCII and MBID-less tracks and issues across albums", async () => {
  const unicodeFailedId = downloadTracker.addJob(
    {
      artistName: "Björk",
      trackName: "Jóga",
      albumName: "Homogenic",
      trackMbid: null,
    },
    "library",
  );
  const cjkPendingId = downloadTracker.addJob(
    {
      artistName: "Fishmans",
      trackName: "東京",
      albumName: "空中キャンプ",
      trackMbid: null,
    },
    "library",
  );
  const studioIntroId = downloadTracker.addJob(
    {
      artistName: "The xx",
      trackName: "Intro",
      albumName: "xx",
      trackMbid: null,
    },
    "library",
  );
  const liveIntroId = downloadTracker.addJob(
    {
      artistName: "The xx",
      trackName: "Intro",
      albumName: "Live",
      trackMbid: null,
    },
    "library",
  );
  assert.ok(unicodeFailedId && cjkPendingId && studioIntroId && liveIntroId);
  const listener = makeUser(9, "user", { addAlbum: true });
  recordTrackJobQueued(downloadTracker.getJob(unicodeFailedId), listener);
  downloadTracker.setFailed(unicodeFailedId, "No match");
  downloadTracker.setDownloading(liveIntroId);

  currentUser = listener;
  const result = await postState({
    trackNames: ["JÓGA", "東京", "intro"],
  });
  assert.deepEqual(result.tracks.map((t) => [t.trackName, t.albumName, t.status]).sort(), [
    ["Intro", "Live", "downloading"],
    ["Intro", "xx", "pending"],
    ["東京", "空中キャンプ", "pending"],
  ]);
  assert.deepEqual(
    result.issues.map((i) => [i.trackName, i.status, i.jobId]),
    [["Jóga", "failed", unicodeFailedId]],
  );

  // Another non-admin listener sees the failed non-ASCII issue with jobId: null
  currentUser = makeUser(10, "user", { addAlbum: true });
  const other = await postState({ trackNames: ["jóga"] });
  assert.deepEqual(
    other.issues.map((i) => [i.trackName, i.status, i.jobId]),
    [["Jóga", "failed", null]],
  );
});

test("POST /api/library/downloads/state enforces array and key length limits", async () => {
  const atLimit = await postState({
    albums: Array.from({ length: DOWNLOAD_STATE_MAX_TARGETS }, (_, i) => `album-${i}`),
    trackNames: ["a".repeat(DOWNLOAD_STATE_MAX_KEY_LENGTH)],
  });
  assert.deepEqual(atLimit, { albums: [], artists: [], tracks: [], issues: [] });

  const tooManyTargets = await app.request("/api/library/downloads/state", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      trackNames: Array.from({ length: DOWNLOAD_STATE_MAX_TARGETS + 1 }, (_, i) => `song-${i}`),
    }),
  });
  assert.equal(tooManyTargets.status, 400);

  const keyTooLong = await app.request("/api/library/downloads/state", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      trackNames: ["a".repeat(DOWNLOAD_STATE_MAX_KEY_LENGTH + 1)],
    }),
  });
  assert.equal(keyTooLong.status, 400);
});

test("GET /api/library/downloads/active and GET /api/library/downloads/state preserve legacy responses", async () => {
  const albumMbid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const artistMbid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const trackMbid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const jobId = downloadTracker.addJob(
    {
      artistName: "Artist",
      trackName: "Legacy Song",
      albumName: "Legacy Album",
      albumMbid,
      artistMbid,
      trackMbid,
      requestGroupId: "group-legacy",
    },
    "library",
  );
  assert.ok(jobId);

  const activeRes = await app.request("/api/library/downloads/active");
  assert.equal(activeRes.status, 200);
  assert.deepEqual(await activeRes.json(), {
    albums: [albumMbid],
    artists: [artistMbid],
    tracks: [{ mbid: trackMbid, artistName: "Artist", trackName: "Legacy Song" }],
  });

  const stateRes = await app.request("/api/library/downloads/state");
  assert.equal(stateRes.status, 200);
  const stateBody = (await stateRes.json()) as {
    albums: string[];
    artists: string[];
    tracks: { trackName: string }[];
    issues: unknown[];
  };
  assert.deepEqual(stateBody.albums, [albumMbid]);
  assert.deepEqual(stateBody.artists, [artistMbid]);
  assert.equal(stateBody.tracks.length, 1);
  assert.equal(stateBody.tracks[0]?.trackName, "Legacy Song");
  assert.deepEqual(stateBody.issues, []);
});

test("POST /api/library/downloads/state ignores finished ASCII and non-ASCII jobs via partial active/issue indexes", async () => {
  const insertDone = db.prepare(
    `INSERT INTO download_jobs
      (id, artist_name, track_name, album_name, owner_id, owner_type, status, created_at)
     VALUES (?, ?, ?, ?, 'library', 'library', 'done', ?)`,
  );
  db.transaction(() => {
    for (let i = 0; i < 2_000; i += 1) {
      insertDone.run(`done-jp-${i}`, "日本のバンド", `東京の歌 ${i}`, "アルバム", 1_000 + i);
      insertDone.run(`done-ascii-${i}`, "Common Band", "Intro", `Album ${i}`, 10_000 + i);
    }
  })();

  const activeUnicode = downloadTracker.addJob(
    { artistName: "日本のバンド", trackName: "東京の歌 0", albumName: "アルバム" },
    "library",
  );
  const activeAscii = downloadTracker.addJob(
    { artistName: "Common Band", trackName: "Intro", albumName: "Newest Album" },
    "library",
  );
  assert.ok(activeUnicode && activeAscii);

  const asciiPlan = db
    .prepare<[], { detail: string }>(
      `EXPLAIN QUERY PLAN
       SELECT job.id FROM json_each('["intro"]') AS wanted
       CROSS JOIN download_jobs AS job INDEXED BY idx_download_jobs_library_state_name
       WHERE job.owner_type = 'library' AND job.upgrade_for_job_id IS NULL
         AND job.status IN ('pending', 'downloading', 'blocked', 'failed')
         AND lower(trim(coalesce(job.track_name, ''))) = wanted.value`,
    )
    .all()
    .map((row) => row.detail)
    .join(" | ");
  const unicodePlan = db
    .prepare<[], { detail: string }>(
      `EXPLAIN QUERY PLAN
       SELECT id FROM download_jobs INDEXED BY idx_download_jobs_library_state_unicode_name
       WHERE owner_type = 'library' AND upgrade_for_job_id IS NULL
         AND status IN ('pending', 'downloading', 'blocked', 'failed')
         AND (track_name GLOB '*[^ -~]*' OR length(track_name) <> length(CAST(track_name AS BLOB)))`,
    )
    .all()
    .map((row) => row.detail)
    .join(" | ");
  assert.match(asciiPlan, /idx_download_jobs_library_state_name/);
  assert.match(unicodePlan, /idx_download_jobs_library_state_unicode_name/);

  const result = await postState({ trackNames: ["東京の歌 0", "intro"] });
  assert.deepEqual(result.tracks.map((t) => [t.trackName, t.albumName, t.status]).sort(), [
    ["Intro", "Newest Album", "pending"],
    ["東京の歌 0", "アルバム", "pending"],
  ]);
  assert.deepEqual(result.issues, []);
});
