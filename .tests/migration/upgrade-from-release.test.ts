import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  applyIsolatedBackendEnv,
  cleanupIsolatedState,
  createIsolatedStateDir,
} from "../helpers/backendTestHarness.ts";

const RELEASE_3_0_0 = readFileSync(
  new URL("../fixtures/aurral-3.0.0-schema.sql", import.meta.url),
  "utf8",
);

type State = Awaited<ReturnType<typeof createIsolatedStateDir>>;
const states: State[] = [];

afterEach(async () => {
  for (const state of states.splice(0)) await cleanupIsolatedState(state);
});

async function install(name: string, schema?: string) {
  const state = await createIsolatedStateDir(name);
  states.push(state);
  if (schema) {
    const db = new Database(state.dbPath);
    db.exec(schema);
    db.exec("INSERT INTO users (username, password_hash) VALUES ('gordon', 'hash')");
    db.close();
  }
  return state;
}

async function start(state: State) {
  applyIsolatedBackendEnv(state);
  vi.resetModules();
  const { db } = await import("../../backend/config/db-sqlite.ts");
  const columns = db.prepare(
    'SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_xinfo(?) ORDER BY name',
  );
  const schema = db
    .prepare<[], { type: string; name: string; sql: string }>(
      "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
    )
    .all()
    .map(({ type, name, sql }) => ({
      type,
      name,
      // SQLite keeps the text of the statement that made a table, so compare the columns instead.
      definition:
        type === "table"
          ? columns.all(name)
          : sql.replace(/\s+/g, " ").replace("IF NOT EXISTS ", ""),
    }));
  const users = db.prepare("SELECT username FROM users").pluck().all();
  db.close();
  return { schema, users };
}

const copies = (state: State) => {
  const dir = join(state.dataDir, "backups");
  return existsSync(dir) ? readdirSync(dir).sort() : [];
};

test("an install of Aurral 3.0.0 upgrades to the same schema as a new install", async () => {
  const fresh = await start(await install("fresh"));
  const upgraded = await start(await install("upgraded", RELEASE_3_0_0));

  assert.deepEqual(upgraded.schema, fresh.schema);
  assert.deepEqual(upgraded.users, ["gordon"]);
});

test("an upgrade first saves a copy of the database as the older version left it", async () => {
  const state = await install("copy", RELEASE_3_0_0);
  await start(state);
  await start(state);

  assert.deepEqual(copies(state), ["before-upgrade-26.db"]);
  const copy = new Database(join(state.dataDir, "backups", "before-upgrade-26.db"));
  assert.equal(copy.pragma("user_version", { simple: true }), 26);
  assert.deepEqual(copy.prepare("SELECT username FROM users").pluck().all(), ["gordon"]);
  copy.close();
});

test("a new install saves no copy", async () => {
  const state = await install("no-copy");
  await start(state);
  assert.deepEqual(copies(state), []);
});

test("an upgrade goes ahead when the copy can't be saved", async () => {
  const state = await install("blocked", RELEASE_3_0_0);
  writeFileSync(join(state.dataDir, "backups"), "");
  assert.deepEqual((await start(state)).users, ["gordon"]);
});

test("only the two newest copies stay, and nightly backups are left alone", async () => {
  const state = await install("rotation", RELEASE_3_0_0);
  await start(state);
  const nightly = "nightly-2026-12-30.zip";
  writeFileSync(join(state.dataDir, "backups", nightly), "");
  const { saveBeforeUpgrade } = await import("../../backend/config/upgradeSnapshot.ts");
  const db = new Database(state.dbPath);
  for (const version of [200, 201, 201]) {
    db.pragma(`user_version = ${version}`);
    saveBeforeUpgrade(db);
  }
  db.close();
  assert.deepEqual(copies(state), ["before-upgrade-200.db", "before-upgrade-201.db", nightly]);
});

test("shipped migrations keep their names and order", async () => {
  const { migrations } = await import("../../backend/config/migrations.ts");
  // Renaming or moving a line here runs that migration again on every install. Only add lines.
  await expect(migrations.map((step) => step.name).join("\n") + "\n").toMatchFileSnapshot(
    "../fixtures/migration-names.txt",
  );
});
