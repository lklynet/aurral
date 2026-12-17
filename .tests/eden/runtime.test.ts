import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "vite-plus/test";
import { aurralEnv } from "../../eden/aurral.ts";
import { until } from "../../eden/services/service.ts";
import { paths, REPO_ROOT, type Ports } from "../../eden/state.ts";

test("status on an unused lab reports it absent without allocating ports", () => {
  const run = randomUUID();
  const result = spawnSync(process.execPath, ["eden/cli.ts", "status"], {
    env: { ...process.env, EDEN_RUN_ID: run },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no Eden/i);
  assert.equal(existsSync(path.join(REPO_ROOT, ".eden-tests", run)), false);
});

test("Eden pins its database even when the parent exports a different one", () => {
  const env = Object.assign({ AURRAL_DB_PATH: "/dummy/inherited.db" }, aurralEnv({} as Ports));
  assert.equal(env.AURRAL_DB_PATH, path.join(paths.aurralData, "aurral.db"));
  assert.equal(env.AURRAL_HOST, "127.0.0.1");
});

test("a polling timeout keeps the failed service response", async () => {
  const error = new Error("401 invalid credentials");
  await assert.rejects(
    until(
      "provider",
      async () => {
        throw error;
      },
      0,
    ),
    (failure: Error) => failure.cause === error && failure.message.includes("provider"),
  );
});
