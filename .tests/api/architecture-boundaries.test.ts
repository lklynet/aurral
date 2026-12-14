import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";
import { test } from "vite-plus/test";
import { API_FEATURES, API_VERSION } from "../../lib/apiContract.ts";
import {
  PLUGIN_ACTION_TARGETS,
  PLUGIN_API_VERSION,
  PLUGIN_EVENTS,
  PLUGIN_SCHEDULES,
} from "../../backend/services/plugins/pluginManifest.ts";
import { readMany, readOne } from "../../backend/services/integrationData.ts";
import frontendViteConfig from "../../frontend/vite.config.ts";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");

test("every router mounted on api scopes its paths under a feature prefix", async () => {
  const { api } = await import("../../backend/routes/api.ts");
  const rootMiddlewareCount = api.routes.filter(
    (route) => route.path === "/*" || route.path === "/",
  ).length;
  assert.equal(
    rootMiddlewareCount,
    2,
    "A feature router registered root-level middleware without .basePath(); middleware would leak across features.",
  );
});

test("importing jobs/groups.ts never initializes SQLite or touches the data dir", () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "aurral-groups-isolation-"));
  try {
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'import { WORKER_GROUPS } from "./backend/services/jobs/groups.ts"; console.log(WORKER_GROUPS.join(","));',
      ],
      {
        cwd: repoRoot,
        env: { ...process.env, AURRAL_DATA_DIR: dataDir },
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "worker,media");
    assert.deepEqual(readdirSync(dataDir), []);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("frontend vite config refuses VITE_API_URL in dev and hosted modes", () => {
  const previous = process.env.VITE_API_URL;
  try {
    delete process.env.VITE_API_URL;
    assert.equal(typeof frontendViteConfig, "function");
    if (typeof frontendViteConfig !== "function") return;

    assert.doesNotThrow(() =>
      frontendViteConfig({ command: "serve", mode: "development", isSsrBuild: false }),
    );

    process.env.VITE_API_URL = "http://localhost:3001";
    assert.throws(
      () => frontendViteConfig({ command: "serve", mode: "development", isSsrBuild: false }),
      /VITE_API_URL/,
    );
    assert.throws(
      () => frontendViteConfig({ command: "build", mode: "hosted", isSsrBuild: false }),
      /VITE_API_URL/,
    );
    assert.doesNotThrow(() =>
      frontendViteConfig({ command: "build", mode: "production", isSsrBuild: false }),
    );
  } finally {
    if (previous === undefined) delete process.env.VITE_API_URL;
    else process.env.VITE_API_URL = previous;
  }
});

test("app-contract.mdx documents API_VERSION and every API_FEATURES flag", () => {
  const contractDoc = readFileSync(
    path.join(repoRoot, "docs/src/content/docs/api/app-contract.mdx"),
    "utf8",
  );
  assert.match(contractDoc, new RegExp(`"version":\\s*${API_VERSION}\\b`));
  for (const feature of API_FEATURES) {
    assert.ok(
      contractDoc.includes(`\`${feature}\``),
      `API feature "${feature}" is missing from docs/src/content/docs/api/app-contract.mdx`,
    );
  }
});

test("pluginManifest constants stay in sync with aurral-plugin.d.ts and plugin-api.md", () => {
  const dts = readFileSync(
    path.join(repoRoot, "backend/services/plugins/aurral-plugin.d.ts"),
    "utf8",
  );
  const guide = readFileSync(path.join(repoRoot, "backend/services/plugins/plugin-api.md"), "utf8");

  assert.match(guide, new RegExp(`"api":\\s*${PLUGIN_API_VERSION}\\b`));
  for (const target of PLUGIN_ACTION_TARGETS) {
    assert.ok(
      guide.includes(`\`${target}\``),
      `plugin target "${target}" missing from plugin-api.md`,
    );
  }
  for (const event of PLUGIN_EVENTS) {
    assert.ok(
      dts.includes(`"${event}"`) || dts.includes(`${event}:`),
      `plugin event "${event}" missing from aurral-plugin.d.ts`,
    );
    assert.ok(guide.includes(`\`${event}\``), `plugin event "${event}" missing from plugin-api.md`);
  }
  for (const schedule of PLUGIN_SCHEDULES) {
    assert.ok(
      guide.includes(`"${schedule}"`),
      `plugin schedule "${schedule}" missing from plugin-api.md`,
    );
  }
});

test("readOne and readMany preserve unknown keys on loose integration schemas", () => {
  const schema = v.looseObject({ id: v.number() });
  const one = readOne(schema, { id: 1, extra: "keep-me" }, { service: "Test", endpoint: "/one" });
  assert.equal(one.extra, "keep-me");

  const many = readMany(schema, [{ id: 1, extra: "a" }, { id: "bad" }, { id: 2, nested: true }], {
    service: "Test",
    endpoint: "/many",
  });
  assert.equal(many.length, 2);
  assert.equal(many[0]?.extra, "a");
  assert.equal(many[1]?.nested, true);
});
