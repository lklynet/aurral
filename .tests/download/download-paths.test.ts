import { test, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";
import path from "path";

import { setupIsolatedBackend, cleanupIsolatedState } from "../helpers/backendTestHarness.ts";

const [isolatedState, downloadPaths] = await setupIsolatedBackend(
  "download-paths",
  () => import("../../backend/services/downloadPaths.ts"),
);

const { resolveDownloadRoot } = downloadPaths;

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("resolveDownloadRoot reads absolute and relative paths from LIBRARY_FOLDER only", () => {
  const previousLibrary = process.env.LIBRARY_FOLDER;
  const previousDownload = process.env.DOWNLOAD_FOLDER;

  process.env.LIBRARY_FOLDER = "/custom/library";
  assert.equal(resolveDownloadRoot(), path.resolve("/custom/library"));
  process.env.LIBRARY_FOLDER = "./data/library";
  assert.equal(resolveDownloadRoot(), path.resolve(process.cwd(), "./data/library"));

  delete process.env.LIBRARY_FOLDER;
  process.env.DOWNLOAD_FOLDER = "/custom/old-name";
  assert.notEqual(resolveDownloadRoot(), path.resolve("/custom/old-name"));

  if (previousLibrary === undefined) delete process.env.LIBRARY_FOLDER;
  else process.env.LIBRARY_FOLDER = previousLibrary;
  if (previousDownload === undefined) delete process.env.DOWNLOAD_FOLDER;
  else process.env.DOWNLOAD_FOLDER = previousDownload;
});
