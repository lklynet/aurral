import assert from "node:assert/strict";
import { afterAll, beforeEach, test } from "vite-plus/test";
import type { StoredIntegrations } from "../../backend/db/helpers/settings.ts";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { createTrackedJob } from "./fixtures.ts";

const [
  state,
  { db },
  { dbOps },
  { downloadTracker },
  { buildNextSourcePayload, resetAlbumShareRotation },
] = await setupIsolatedBackend(
  "album-source-share",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadPipeline.ts"),
);

afterAll(() => cleanupIsolatedState(state));
beforeEach(() => {
  resetDatabase(db);
  resetAlbumShareRotation();
});

function useSources(integrations: StoredIntegrations) {
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: { metadata: settings.integrations?.metadata, ...integrations },
  });
}

// Soulseek and Usenet as album sources; Usenet ranks first for albums.
function sources(extra: { slskd?: object; nzbget?: object } = {}) {
  useSources({
    slskd: {
      enabled: true,
      url: "http://127.0.0.1:9",
      priority: 10,
      albumPriority: 10,
      ...extra.slskd,
    },
    prowlarr: { enabled: true, url: "http://127.0.0.1:9", apiKey: "disposable" },
    nzbget: {
      enabled: true,
      url: "http://127.0.0.1:9",
      priority: 20,
      albumPriority: 5,
      ...extra.nzbget,
    },
  });
}

let jobCount = 0;
function albumJob() {
  jobCount += 1;
  const id = createTrackedJob(
    downloadTracker,
    {
      artistName: "Spread Band",
      albumName: `Spread ${jobCount}`,
      trackName: `Song ${jobCount}`,
      albumMbid: `spread-group-${jobCount}`,
    },
    "library",
  );
  downloadTracker.setRequestKind(id, "album");
  return id;
}

const firstAlbumSource = (jobId: string, extra: object = {}) =>
  buildNextSourcePayload({ phase: "search", jobId, albumGrab: true, ...extra });

test("without shares, album downloads keep plain priority order", () => {
  sources();
  const picks = Array.from({ length: 4 }, () => firstAlbumSource(albumJob())?.source);
  assert.deepEqual(picks, ["usenet", "usenet", "usenet", "usenet"]);
});

test("album shares rotate the first source by weight", () => {
  sources({ slskd: { albumShare: 1 }, nzbget: { albumShare: 1 } });
  const even = Array.from({ length: 4 }, () => firstAlbumSource(albumJob())?.source);
  assert.deepEqual(even.toSorted(), ["slskd", "slskd", "usenet", "usenet"]);

  resetAlbumShareRotation();
  sources({ slskd: { albumShare: 3 }, nzbget: { albumShare: 1 } });
  const weighted = Array.from({ length: 8 }, () => firstAlbumSource(albumJob())?.source);
  assert.equal(weighted.filter((source) => source === "slskd").length, 6);
  assert.equal(weighted.filter((source) => source === "usenet").length, 2);
});

test("after its first source misses, an album falls back in priority order", () => {
  sources({ slskd: { albumShare: 1 }, nzbget: { albumShare: 1 } });
  const jobId = albumJob();
  const first = firstAlbumSource(jobId);
  assert.ok(first?.source);
  const next = buildNextSourcePayload(first, first.source, "nothing found");
  assert.equal(next?.source, first.source === "usenet" ? "slskd" : "usenet");
});

test("upgrades and track downloads are not rotated", () => {
  sources({ slskd: { albumShare: 1 }, nzbget: { albumShare: 1 } });
  const picks = Array.from(
    { length: 3 },
    () => firstAlbumSource(albumJob(), { upgrade: true, albumGroupJobIds: ["a", "b"] })?.source,
  );
  assert.deepEqual(picks, ["usenet", "usenet", "usenet"]);
});
