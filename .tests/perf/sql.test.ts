import Database from "better-sqlite3";
import { expect, test } from "vite-plus/test";
import { recordStatements } from "./sql.ts";

test("counts consumed rows, trigger writes and repeated sorts without counting the probe", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE library_tracks (id INTEGER PRIMARY KEY, title TEXT);
    CREATE TABLE audit (id INTEGER);
    CREATE TRIGGER audit_track AFTER INSERT ON library_tracks BEGIN
      INSERT INTO audit VALUES (new.id);
    END;
  `);
  const sorted = db.prepare("SELECT t.title FROM library_tracks AS t ORDER BY t.title");
  const original = sorted.all;
  const probe = recordStatements(db);
  try {
    db.prepare("INSERT INTO library_tracks VALUES (1, 'A')").run();
    probe.start();
    db.prepare("INSERT INTO library_tracks VALUES (2, 'B'), (3, 'C')").run();
    sorted.all();
    for (const row of sorted.iterate()) {
      expect(row).toEqual({ title: "A" });
      break;
    }
    const one = db.prepare("SELECT title FROM library_tracks WHERE id = ?");
    one.get(2);
    one.get(4);
    expect(probe.finish()).toMatchObject({
      queries: 5,
      rows: 5,
      changes: 4,
      scans: ["library_tracks"],
      fullScans: 2,
      sorts: 2,
    });
    db.exec("CREATE INDEX titles ON library_tracks (title)");
    probe.start();
    expect([...sorted.iterate()]).toHaveLength(3);
    expect(probe.finish()).toMatchObject({ queries: 1, rows: 3, changes: 0, scans: [], sorts: 0 });
  } finally {
    probe.restore();
    db.close();
  }
  expect(sorted.all).toBe(original);
});

test("a new table is covered without an allowlist and setup queries stay out of the sample", () => {
  const db = new Database(":memory:");
  db.exec(
    "CREATE TABLE feed_items(id INTEGER, label TEXT); INSERT INTO feed_items VALUES(1,'one')",
  );
  const unrelated = new Database(":memory:");
  const probe = recordStatements(db);
  try {
    probe.start();
    unrelated.prepare("SELECT 1").get();
    db.prepare('SELECT i.label FROM "feed_items" AS i WHERE i.id = ?').all(1);
    const sample = probe.finish();
    expect(sample).toMatchObject({ queries: 1, rows: 1, fullScans: 1, scans: ["feed_items"] });
    expect(sample.statements[0]?.plan).toContain("SCAN i");
    expect(sample.statements[0]).not.toHaveProperty("args");
  } finally {
    probe.restore();
    unrelated.close();
    db.close();
  }
});
