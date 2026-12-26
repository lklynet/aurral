import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import { migrate, migrations } from "../../backend/config/migrations.ts";
import { needsOlderAurral } from "../../backend/config/upgrade-gate.ts";

test("a new database and one from Aurral 3.0 or later open", () => {
  const db = new Database(":memory:");
  assert.equal(needsOlderAurral(db), false);
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  // Aurral 3.0.0 shipped with 26 migrations.
  migrate(db, migrations.slice(0, 26));
  assert.equal(needsOlderAurral(db), false);
  migrate(db);
  assert.equal(needsOlderAurral(db), false);
  db.close();
});

test("a database from Aurral 2 or an early 3.0 nightly has to start on 3.5 first", () => {
  const older = new Database(":memory:");
  older.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  assert.equal(needsOlderAurral(older), true);
  migrate(older, migrations.slice(0, 25));
  assert.equal(needsOlderAurral(older), true);
  older.close();
});
