import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeEach, test, vi } from "vite-plus/test";
import {
  cleanupIsolatedState,
  createMockHttpServer,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { zip } from "../helpers/zipArchive.ts";
import { createTrackedJob } from "../download/fixtures.ts";

const [
  state,
  { db },
  { dbOps },
  { moveIntegrationsToPlugins, integrationsWaitingToMove },
  { readPlugin },
  { updatePlugin },
  { installOfficialPlugin },
  { getEnabledDownloadSources },
  { downloadTracker },
  { processPipelinePayload },
  { stopAllPlugins },
] = await setupIsolatedBackend(
  "integration-moves",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/plugins/integrationMoves.ts"),
  () => import("../../backend/services/plugins/pluginStore.ts"),
  () => import("../../backend/services/plugins/pluginService.ts"),
  () => import("../../backend/services/plugins/pluginInstaller.ts"),
  () => import("../../backend/services/downloadSourceService.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadPipeline.ts"),
  () => import("../../backend/services/plugins/pluginHost.ts"),
);

const text = (key: string) => ({ key, label: key, type: "text", required: true });
const tidarrPlugin = {
  id: "tidarr",
  name: "Tidarr",
  version: "0.3.0",
  api: 1,
  priority: 20,
  settings: [text("url"), text("apiKey"), text("folder")],
  downloadSource: { tracks: true, albums: true },
};
const deemixPlugin = {
  id: "deemix",
  name: "deemix",
  version: "0.1.1",
  api: 1,
  priority: 15,
  settings: [text("url"), text("folder"), text("bitrate")],
  downloadSource: { tracks: true, albums: true },
};
const tidarr = {
  enabled: true,
  url: "http://tidarr:8484",
  apiKey: "tidarr-key",
  priority: 7,
  albumPriority: 3,
};

let online = true;
const github = await createMockHttpServer((request, response) => {
  if (!online || request.url?.endsWith("/releases/latest")) {
    response.statusCode = 404;
    response.end();
    return;
  }
  response.end(
    zip({
      "plugins/tidarr/manifest.json": JSON.stringify(tidarrPlugin),
      "plugins/tidarr/index.js": `export default { downloadSource: {
        search: ({ track }) => [
          { id: "t1", title: track.title, artist: track.artist, durationMs: 180000 },
        ],
      } };`,
      "plugins/deemix/manifest.json": JSON.stringify(deemixPlugin),
      "plugins/deemix/index.js": "export default { downloadSource: {} };",
    }),
  );
});

let deemixUp = true;
const deemixServer = await createMockHttpServer((request, response) => {
  response.statusCode = deemixUp && request.url === "/api/getSettings" ? 200 : 500;
  response.setHeader("Content-Type", "application/json");
  response.end(JSON.stringify({ settings: { downloadLocation: "/downloads/deemix" } }));
});

beforeEach(async () => {
  online = true;
  deemixUp = true;
  resetDatabase(db);
  dbOps.invalidateSettingsCache();
  await fs.rm(path.join(state.dataDir, "plugins"), { recursive: true, force: true });
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
    realFetch(String(input).replace(/^https:\/\/(api\.)?github\.com/u, github.url), init),
  );
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  stopAllPlugins();
  await github.close();
  await deemixServer.close();
  await cleanupIsolatedState(state);
});

const pluginSources = () =>
  getEnabledDownloadSources()
    .filter((source) => source.id.startsWith("plugin:"))
    .map(({ id, priority }) => ({ id, priority }));

test("a built-in Tidarr in use moves to its plugin with its settings", async () => {
  dbOps.updateSettings({
    integrations: { tidarr, metadata: { baseUrl: "http://meta" } },
    pathMappings: [
      { source: "tidarr", remote: "/downloads", local: "/mnt/tidal" },
      { source: "slskd", remote: "/downloads", local: "/mnt/slskd" },
    ],
  });
  assert.deepEqual(integrationsWaitingToMove(), ["tidarr"]);

  await moveIntegrationsToPlugins();

  const plugin = readPlugin("tidarr");
  assert.equal(plugin?.enabled, true);
  assert.deepEqual(plugin?.settings, {
    url: "http://tidarr:8484",
    apiKey: "tidarr-key",
    folder: "/mnt/tidal",
    "aurral.albumPriority": 3,
  });
  assert.deepEqual(pluginSources(), [{ id: "plugin:tidarr", priority: 7 }]);
  const settings = dbOps.getSettings();
  assert.equal(settings.integrations.tidarr, undefined);
  assert.equal(settings.integrations.metadata?.baseUrl, "http://meta");
  assert.deepEqual(
    settings.pathMappings.map((mapping) => mapping.source),
    ["slskd"],
  );
  assert.deepEqual(integrationsWaitingToMove(), []);
});

test("a Tidarr folder without a mapping keeps the path Tidarr reports", async () => {
  dbOps.updateSettings({ integrations: { tidarr } });
  await moveIntegrationsToPlugins();
  assert.equal(readPlugin("tidarr")?.settings.folder, "/downloads");
});

test("an integration that was off is forgotten without installing anything", async () => {
  dbOps.updateSettings({ integrations: { tidarr: { ...tidarr, enabled: false } } });
  await moveIntegrationsToPlugins();
  assert.equal(readPlugin("tidarr"), null);
  assert.equal(dbOps.getSettings().integrations.tidarr, undefined);
});

test("a move that can't download the plugin keeps the settings and works on the next try", async () => {
  online = false;
  dbOps.updateSettings({ integrations: { tidarr } });
  await moveIntegrationsToPlugins();
  assert.deepEqual(integrationsWaitingToMove(), ["tidarr"]);
  assert.equal(dbOps.getSettings().integrations.tidarr?.apiKey, "tidarr-key");

  online = true;
  await moveIntegrationsToPlugins();
  assert.deepEqual(integrationsWaitingToMove(), []);
  assert.equal(readPlugin("tidarr")?.enabled, true);
});

test("a built-in deemix in use moves to its plugin with its quality and the folder deemix saves to", async () => {
  const deemix = { enabled: true, url: `${deemixServer.url}/`, priority: 4 };
  const mapping = { source: "deemix", remote: "/downloads", local: "/mnt/deezer" };
  await installOfficialPlugin("deemix");
  for (const [bitrate, pathMappings, expected] of [
    [1, [mapping], { bitrate: "1", folder: "/mnt/deezer/deemix" }],
    [undefined, [], { bitrate: "9", folder: "/downloads/deemix" }],
  ] as const) {
    updatePlugin("deemix", { enabled: false, settings: { url: "", folder: "", bitrate: "" } });
    dbOps.updateSettings({ integrations: { deemix: { ...deemix, bitrate } }, pathMappings });
    await moveIntegrationsToPlugins();
    assert.deepEqual(readPlugin("deemix")?.settings, { url: deemixServer.url, ...expected });
    assert.deepEqual(pluginSources(), [{ id: "plugin:deemix", priority: 4 }]);
    assert.equal(dbOps.getSettings().integrations.deemix, undefined);
    assert.deepEqual(dbOps.getSettings().pathMappings, []);
  }
});

test("a deemix that doesn't answer is moved once it does, without holding up Tidarr", async () => {
  deemixUp = false;
  dbOps.updateSettings({
    integrations: { tidarr, deemix: { enabled: true, url: deemixServer.url, bitrate: 3 } },
  });
  await moveIntegrationsToPlugins();
  assert.deepEqual(integrationsWaitingToMove(), ["deemix"]);
  assert.equal(readPlugin("tidarr")?.enabled, true);
  assert.notEqual(readPlugin("deemix")?.enabled, true);

  deemixUp = true;
  await moveIntegrationsToPlugins();
  assert.deepEqual(integrationsWaitingToMove(), []);
  assert.equal(readPlugin("deemix")?.settings.bitrate, "3");
});

test("a plugin already on keeps its own settings", async () => {
  await installOfficialPlugin("tidarr");
  const own = { url: "http://new:8484", apiKey: "new-key", folder: "/new" };
  updatePlugin("tidarr", { enabled: true, priority: 40, settings: own });
  dbOps.updateSettings({ integrations: { tidarr } });
  await moveIntegrationsToPlugins();
  assert.deepEqual(readPlugin("tidarr")?.settings, own);
  assert.equal(readPlugin("tidarr")?.priority, 40);
  assert.deepEqual(integrationsWaitingToMove(), []);
});

test("a download the built-in client had started is searched again with the plugin", async () => {
  dbOps.updateSettings({ integrations: { tidarr } });
  await moveIntegrationsToPlugins();
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "The Band", trackName: "First", durationMs: 180000 },
    "integration-moves",
  );
  const next = await processPipelinePayload({
    jobId,
    phase: "poll",
    source: "tidarr",
    pendingId: "tidarr:SABnzbd_nzo_1",
  } as unknown as Parameters<typeof processPipelinePayload>[0]);
  assert.partialDeepStrictEqual(next, {
    source: "plugin:tidarr",
    phase: "download",
    pendingId: null,
    candidates: [{ raw: { id: "t1" } }],
  });
});
