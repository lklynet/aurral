import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "vite-plus/test";
import {
  acquireServerOwnership,
  ServerAlreadyRunningError,
} from "../../backend/config/serverOwnership.ts";

const tempDirs: string[] = [];

const makeTempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aurral-server-ownership-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("acquireServerOwnership blocks concurrent owners on the same dataDir and releases cleanly", () => {
  const dataDir = makeTempDir();
  const first = acquireServerOwnership(dataDir, { pid: 1001, port: 3001 });
  try {
    assert.throws(
      () => acquireServerOwnership(dataDir, { pid: 1002, port: 3002 }),
      ServerAlreadyRunningError,
    );
  } finally {
    first.release();
  }

  const second = acquireServerOwnership(dataDir, { pid: 1002, port: 3002 });
  second.release();
});
