import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import Database from "better-sqlite3";
import { afterAll, expect, test, vi } from "vite-plus/test";
import { initializeLibraryGenreIndex } from "../../backend/config/library-genre-index.ts";
import { initializeLibraryRevision } from "../../backend/config/library-revision.ts";
import {
  checkLibraryRollupsDrift,
  ensureLibraryRollups,
  getSyncedRollupRevision,
  initializeLibraryRollups,
  rebuildLibraryRollups,
  rebuildPlayTrackTitleStats,
  syncLibraryRollups,
  verifyAndRepairLibraryRollups,
} from "../../backend/config/library-rollups.ts";
import { initializeLibrarySearchIndex } from "../../backend/config/library-search-index.ts";
import { migrate, migrations, type NamedMigration } from "../../backend/config/migrations.ts";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { flacHeader } from "../helpers/flacFixture.ts";

const ROLLUP_TABLES = [
  { name: "library_album_stats", order: "album_id" },
  { name: "library_artist_stats", order: "artist_id" },
  { name: "play_track_title_stats", order: "user_id, title COLLATE NOCASE, artist COLLATE NOCASE" },
] as const;

const GENRES = ["Rock", "Jazz", "Electronic", "Folk", "Ambient", "Metal"] as const;
const SOURCES = ["aurral", "readonly", "flow", "friend"] as const;

type Pools = {
  artists: number[];
  albums: number[];
  tracks: number[];
  media: number[];
};

const uuid = (kind: number, n: number) =>
  `${String(kind).padStart(8, "0")}-0000-4000-8000-${String(n).padStart(12, "0")}`;

function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const pick = <T>(rng: () => number, items: readonly T[]): T =>
  items[Math.floor(rng() * items.length)]!;

function openTestDb(dbPath: string, init = false, steps: readonly NamedMigration[] = migrations) {
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  if (init) {
    db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);");
    migrate(db, steps);
    initializeLibraryGenreIndex(db);
    initializeLibrarySearchIndex(db);
    initializeLibraryRevision(db);
    initializeLibraryRollups(db);
    db.prepare(
      "INSERT INTO users (username, password_hash, role, status) VALUES ('u1', 'h', 'admin', 'active')",
    ).run();
    db.prepare(
      "INSERT INTO users (username, password_hash, role, status) VALUES ('u2', 'h', 'user', 'active')",
    ).run();
    for (let i = 0; i < 3; i += 1) {
      db.prepare(
        "INSERT INTO connected_friend_libraries (id, handle, instance_id, color_slot, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)",
      ).run(`fr-${i}`, `friend${i}`, `inst-${i}`, i);
    }
  }
  return db;
}

function readPools(db: Database.Database): Pools {
  return {
    artists: db.prepare<[], number>("SELECT id FROM library_artists").pluck().all(),
    albums: db.prepare<[], number>("SELECT id FROM library_albums").pluck().all(),
    tracks: db.prepare<[], number>("SELECT id FROM library_tracks").pluck().all(),
    media: db.prepare<[], number>("SELECT id FROM library_media_files").pluck().all(),
  };
}

function snapshotRollups(db: Database.Database) {
  const snap: Record<string, Record<string, unknown>[]> = {};
  for (const { name, order } of ROLLUP_TABLES) {
    const rows = db
      .prepare<[], Record<string, unknown>>(`SELECT * FROM ${name} ORDER BY ${order}`)
      .all();
    snap[name] =
      name === "play_track_title_stats"
        ? rows.map((row) => ({
            ...row,
            title: String(row.title).toLowerCase(),
            artist: String(row.artist).toLowerCase(),
          }))
        : rows;
  }
  return snap;
}

function assertMatchesFullRebuild(db: Database.Database, label: string) {
  ensureLibraryRollups(db);
  const dirtyLeft = db
    .prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM library_rollup_dirty")
    .get()?.c;
  expect(dirtyLeft, `${label}: dirty queue should be empty`).toBe(0);
  const incremental = snapshotRollups(db);
  rebuildLibraryRollups(db);
  rebuildPlayTrackTitleStats(db);
  const rebuilt = snapshotRollups(db);
  for (const { name } of ROLLUP_TABLES) {
    expect(incremental[name], `${label}: ${name}`).toEqual(rebuilt[name]);
  }
}

function insertCoreEntity(
  db: Database.Database,
  rng: () => number,
  k: number,
  now: number,
  p: Pools,
) {
  if (p.artists.length < 3 || rng() < 0.25) {
    db.prepare(
      "INSERT INTO library_artists (identity_key, mbid, name, sort_name, metadata_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      `ar:${k}`,
      rng() < 0.7 ? uuid(1, k) : null,
      `Artist ${k}`,
      rng() < 0.5 ? `Sort ${k}` : null,
      JSON.stringify(rng() < 0.3 ? { foreignArtistId: `fa-${k}` } : {}),
      now,
      now,
    );
    return;
  }
  if (p.albums.length < 5 || rng() < 0.5) {
    const dated = rng() < 0.7 ? `${1985 + (k % 40)}-05-01` : rng() < 0.5 ? "2099-01-01" : null;
    db.prepare(
      "INSERT INTO library_albums (identity_key, mbid, release_group_mbid, artist_id, title, album_artist, release_date, metadata_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)",
    ).run(
      `al:${k}`,
      rng() < 0.6 ? uuid(2, k) : null,
      rng() < 0.6 ? uuid(3, k) : null,
      pick(rng, p.artists),
      `Album ${k}`,
      rng() < 0.5 ? `AlbumArtist ${k}` : null,
      dated,
      now,
      now,
    );
    return;
  }
  const tid = Number(
    db
      .prepare(
        "INSERT INTO library_tracks (identity_key, mbid, title, artist_name, metadata_json, created_at, updated_at) VALUES (?, ?, ?, ?, '{}', ?, ?)",
      )
      .run(`tr:${k}`, rng() < 0.5 ? uuid(4, k) : null, `Track ${k}`, `Artist ${k % 5}`, now, now)
      .lastInsertRowid,
  );
  db.prepare(
    "INSERT OR IGNORE INTO library_album_tracks (album_id, track_id, disc_number, track_number, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(pick(rng, p.albums), tid, 1 + (k % 2), 1 + (k % 10), now);
  if (rng() < 0.25) {
    db.prepare(
      "INSERT OR IGNORE INTO library_album_tracks (album_id, track_id, disc_number, track_number, created_at) VALUES (?, ?, 1, 1, ?)",
    ).run(pick(rng, p.albums), tid, now);
  }
}

function insertAuxRow(db: Database.Database, rng: () => number, k: number, now: number, p: Pools) {
  const r = rng();
  if (r < 0.45 && p.tracks.length) {
    const tid = pick(rng, p.tracks);
    const links = db
      .prepare<[number], number>("SELECT album_id FROM library_album_tracks WHERE track_id = ?")
      .pluck()
      .all(tid);
    const src = pick(rng, SOURCES);
    db.prepare(
      `INSERT INTO library_media_files
        (track_id, album_id, source, path, format, size, mtime_ms, duration_ms, quality_json, available, release_tagged, friend_library_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'flac', ?, ?, ?, '{}', ?, ?, ?, ?, ?)`,
    ).run(
      tid,
      rng() < 0.2 || !links.length ? null : pick(rng, links),
      src,
      `/music/${k}.flac`,
      1000 + (k % 20000),
      now,
      150_000 + (k % 120) * 1000,
      rng() < 0.75 ? 1 : 0,
      rng() < 0.3 ? 1 : 0,
      src === "friend" ? `fr-${k % 3}` : null,
      now,
      now,
    );
    return;
  }
  if (r < 0.7 && p.tracks.length) {
    const ek = pick(rng, ["artists", "albums", "tracks"] as const);
    const pool = ek === "artists" ? p.artists : ek === "albums" ? p.albums : p.tracks;
    const g = pick(rng, GENRES);
    db.prepare(
      "INSERT OR IGNORE INTO library_entity_genres (entity_kind, entity_id, genre_key, name, source, rank) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(ek, pick(rng, pool), g.toLowerCase(), g, rng() < 0.5 ? "catalog" : "file", k % 4);
    return;
  }
  if (r < 0.84 && p.albums.length) {
    const ek = rng() < 0.5 ? "artist" : "album";
    db.prepare(
      "INSERT OR REPLACE INTO library_management (entity_kind, entity_id, monitor_mode, monitor_rules, created_at, updated_at) VALUES (?, ?, 'all', ?, ?, ?)",
    ).run(
      ek,
      pick(rng, ek === "artist" ? p.artists : p.albums),
      rng() < 0.5 ? '{"all":1}' : null,
      now,
      now,
    );
    return;
  }
  if (r < 0.92 && p.albums.length) {
    db.prepare(
      "INSERT OR IGNORE INTO library_album_credits (album_id, artist_mbid) VALUES (?, ?)",
    ).run(pick(rng, p.albums), uuid(9, k % 8));
    return;
  }
  const title = rng() < 0.5 ? `Track ${(k % 15) + 1}` : `track ${(k % 15) + 1}`;
  const artist = rng() < 0.5 ? `Artist ${k % 5}` : `artist ${k % 5}`;
  db.prepare(
    "INSERT INTO play_events (user_id, track_id, title, artist, played_at, source, created_at) VALUES (?, ?, ?, ?, ?, 'web', ?)",
  ).run(rng() < 0.5 ? 1 : 2, `song:${k}`, title, artist, now, now);
}

function applyRandomEdit(
  db: Database.Database,
  rng: () => number,
  k: number,
  now: number,
  p: Pools,
) {
  const r = rng();
  if (r < 0.16 && p.artists.length) {
    db.prepare(
      "UPDATE library_artists SET name = ?, sort_name = ?, metadata_json = ? WHERE id = ?",
    ).run(
      `Artist E${k}`,
      rng() < 0.5 ? `Sort E${k}` : null,
      JSON.stringify({}),
      pick(rng, p.artists),
    );
  } else if (r < 0.34 && p.albums.length && p.artists.length) {
    db.prepare(
      "UPDATE library_albums SET artist_id = ?, title = ?, album_artist = ?, release_date = ? WHERE id = ?",
    ).run(
      pick(rng, p.artists),
      `Album E${k}`,
      rng() < 0.5 ? null : `AA ${k}`,
      rng() < 0.6 ? `${1990 + (k % 35)}-07-15` : null,
      pick(rng, p.albums),
    );
  } else if (r < 0.58 && p.media.length) {
    const mid = pick(rng, p.media);
    if (rng() < 0.4) {
      // Exercise upward, downward, and null mtime_ms transitions on available files.
      const mtime = rng() < 0.33 ? now + 50_000 : rng() < 0.5 ? 1 : null;
      db.prepare("UPDATE library_media_files SET mtime_ms = ? WHERE id = ?").run(mtime, mid);
    } else {
      const src = pick(rng, SOURCES);
      db.prepare(
        "UPDATE library_media_files SET available = ?, source = ?, friend_library_id = ?, size = ?, duration_ms = ?, release_tagged = ?, path = ? WHERE id = ?",
      ).run(
        rng() < 0.7 ? 1 : 0,
        src,
        src === "friend" ? `fr-${k % 3}` : null,
        500 + (k % 15000),
        120_000 + (k % 60) * 1000,
        rng() < 0.5 ? 1 : 0,
        `/music/e-${k}.flac`,
        mid,
      );
    }
  } else if (r < 0.74 && p.albums.length) {
    const ek = rng() < 0.5 ? "artist" : "album";
    db.prepare(
      "INSERT OR REPLACE INTO library_management (entity_kind, entity_id, monitor_mode, monitor_rules, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      ek,
      pick(rng, ek === "artist" ? p.artists : p.albums),
      rng() < 0.5 ? "all" : "none",
      rng() < 0.5 ? '{"all":1}' : null,
      now,
      now,
    );
  } else if (r < 0.88) {
    const gRow = db
      .prepare<[], { entity_kind: string; entity_id: number; source: string; genre_key: string }>(
        "SELECT entity_kind, entity_id, source, genre_key FROM library_entity_genres ORDER BY RANDOM() LIMIT 1",
      )
      .get();
    if (gRow) {
      const next = pick(rng, GENRES);
      db.prepare(
        "UPDATE OR IGNORE library_entity_genres SET name = ?, genre_key = ?, rank = ? WHERE entity_kind = ? AND entity_id = ? AND source = ? AND genre_key = ?",
      ).run(
        next,
        next.toLowerCase(),
        k % 5,
        gRow.entity_kind,
        gRow.entity_id,
        gRow.source,
        gRow.genre_key,
      );
    }
  } else {
    const pe = db
      .prepare<[], { id: number }>("SELECT id FROM play_events ORDER BY RANDOM() LIMIT 1")
      .get();
    if (pe) {
      db.prepare("UPDATE play_events SET title = ?, artist = ?, played_at = ? WHERE id = ?").run(
        `Track ${(k % 10) + 1}`,
        `Artist ${k % 4}`,
        now + 5000,
        pe.id,
      );
    }
  }
}

function applyRandomDelete(db: Database.Database, rng: () => number, p: Pools) {
  const r = rng();
  if (r < 0.25 && p.media.length) {
    db.prepare("DELETE FROM library_media_files WHERE id = ?").run(pick(rng, p.media));
  } else if (r < 0.42 && p.tracks.length) {
    db.prepare("DELETE FROM library_tracks WHERE id = ?").run(pick(rng, p.tracks));
  } else if (r < 0.58 && p.albums.length) {
    db.prepare("DELETE FROM library_albums WHERE id = ?").run(pick(rng, p.albums));
  } else if (r < 0.68 && p.artists.length > 2) {
    db.prepare("DELETE FROM library_artists WHERE id = ?").run(pick(rng, p.artists));
  } else if (r < 0.8) {
    const g = db
      .prepare<[], { entity_kind: string; entity_id: number; source: string; genre_key: string }>(
        "SELECT entity_kind, entity_id, source, genre_key FROM library_entity_genres ORDER BY RANDOM() LIMIT 1",
      )
      .get();
    if (g) {
      db.prepare(
        "DELETE FROM library_entity_genres WHERE entity_kind = ? AND entity_id = ? AND source = ? AND genre_key = ?",
      ).run(g.entity_kind, g.entity_id, g.source, g.genre_key);
    }
  } else if (r < 0.9) {
    db.prepare(
      "DELETE FROM library_management WHERE rowid = (SELECT rowid FROM library_management ORDER BY RANDOM() LIMIT 1)",
    ).run();
  } else {
    db.prepare(
      "DELETE FROM play_events WHERE id = (SELECT id FROM play_events ORDER BY RANDOM() LIMIT 1)",
    ).run();
  }
}

function applyRandomMerge(db: Database.Database, rng: () => number, p: Pools) {
  if (rng() < 0.5 && p.albums.length >= 2) {
    const from = pick(rng, p.albums);
    const to = pick(
      rng,
      p.albums.filter((id) => id !== from),
    );
    db.transaction(() => {
      db.prepare(
        "INSERT OR IGNORE INTO library_album_tracks (album_id, track_id, disc_number, track_number, created_at) SELECT ?, track_id, disc_number, track_number, created_at FROM library_album_tracks WHERE album_id = ?",
      ).run(to, from);
      db.prepare("UPDATE library_media_files SET album_id = ? WHERE album_id = ?").run(to, from);
      db.prepare(
        "INSERT OR IGNORE INTO library_album_credits (album_id, artist_mbid) SELECT ?, artist_mbid FROM library_album_credits WHERE album_id = ?",
      ).run(to, from);
      db.prepare("DELETE FROM library_albums WHERE id = ?").run(from);
    }).immediate();
  } else if (p.artists.length >= 2) {
    const from = pick(rng, p.artists);
    const to = pick(
      rng,
      p.artists.filter((id) => id !== from),
    );
    db.transaction(() => {
      db.prepare("UPDATE library_albums SET artist_id = ? WHERE artist_id = ?").run(to, from);
      db.prepare("DELETE FROM library_artists WHERE id = ?").run(from);
    }).immediate();
  }
}

function mutateOnce(
  db: Database.Database,
  rng: () => number,
  seq: { n: number },
  kind: "insert" | "edit" | "delete" | "merge",
) {
  const k = seq.n++;
  const now = 1_700_000_000_000 + k * 1000;
  const p = readPools(db);
  if (kind === "insert" || p.artists.length < 3) {
    if (p.artists.length < 3 || p.albums.length < 5 || rng() < 0.5) {
      insertCoreEntity(db, rng, k, now, p);
    } else {
      insertAuxRow(db, rng, k, now, p);
    }
  } else if (kind === "edit") {
    applyRandomEdit(db, rng, k, now, p);
  } else if (kind === "delete") {
    applyRandomDelete(db, rng, p);
  } else {
    applyRandomMerge(db, rng, p);
  }
}

async function runKilledChild(dbPath: string, mode: "uncommitted" | "committed_unflushed") {
  const script = `
    import Database from "better-sqlite3";
    const db = new Database(process.argv[1]);
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    const mode = process.argv[2];
    const now = Date.now();
    const write = () => {
      const aid = Number(db.prepare("INSERT INTO library_artists (identity_key, mbid, name, sort_name, metadata_json, created_at, updated_at) VALUES (?, NULL, 'Kill Artist', 'Kill Artist', '{}', ?, ?)").run("kill:ar:" + mode, now, now).lastInsertRowid);
      const alId = Number(db.prepare("INSERT INTO library_albums (identity_key, artist_id, title, release_date, metadata_json, created_at, updated_at) VALUES (?, ?, 'Kill Album', '2024-01-01', '{}', ?, ?)").run("kill:al:" + mode, aid, now, now).lastInsertRowid);
      const tid = Number(db.prepare("INSERT INTO library_tracks (identity_key, title, artist_name, metadata_json, created_at, updated_at) VALUES (?, 'Kill Track', 'Kill Artist', '{}', ?, ?)").run("kill:tr:" + mode, now, now).lastInsertRowid);
      db.prepare("INSERT INTO library_album_tracks (album_id, track_id, disc_number, track_number, created_at) VALUES (?, ?, 1, 1, ?)").run(alId, tid, now);
      db.prepare("INSERT INTO library_media_files (track_id, album_id, source, path, format, size, mtime_ms, duration_ms, quality_json, available, created_at, updated_at) VALUES (?, ?, 'aurral', ?, 'flac', 9999, ?, 200000, '{}', 1, ?, ?)").run(tid, alId, "/kill/" + mode + ".flac", now, now, now);
      db.prepare("INSERT INTO library_entity_genres (entity_kind, entity_id, genre_key, name, source, rank) VALUES ('albums', ?, 'jazz', 'Jazz', 'catalog', 0)").run(alId);
      db.prepare("INSERT INTO play_events (user_id, track_id, title, artist, played_at, source, created_at) VALUES (1, 'song:kill', 'Kill Track', 'Kill Artist', ?, 'web', ?)").run(now, now);
    };
    if (mode === "uncommitted") {
      db.exec("BEGIN IMMEDIATE");
      write();
    } else {
      db.transaction(write).immediate();
    }
    process.stdout.write("READY\\n");
    setInterval(() => {}, 60_000);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, dbPath, mode], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve, reject) => {
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes("READY")) child.kill("SIGKILL");
    });
    child.on("exit", () => resolve());
    child.on("error", reject);
  });
}

test("incremental library read rollups match a full rebuild after random mutations, merges, rollbacks, and SIGKILL", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aurral-rollup-parity-"));
  const dbPath = path.join(dir, "parity.db");
  let db = openTestDb(dbPath, true);
  try {
    const rng = makeRng(0x20261227);
    const seq = { n: 1 };

    for (let i = 0; i < 200; i += 1) mutateOnce(db, rng, seq, "insert");
    assertMatchesFullRebuild(db, "after inserts");

    for (let i = 0; i < 200; i += 1) mutateOnce(db, rng, seq, "edit");
    assertMatchesFullRebuild(db, "after edits");

    for (let i = 0; i < 120; i += 1) mutateOnce(db, rng, seq, "delete");
    assertMatchesFullRebuild(db, "after deletes");

    for (let i = 0; i < 25; i += 1) mutateOnce(db, rng, seq, "merge");
    assertMatchesFullRebuild(db, "after merges");

    for (let i = 0; i < 20; i += 1) {
      db.exec("BEGIN IMMEDIATE");
      for (let j = 0; j < 6; j += 1) {
        mutateOnce(db, rng, seq, pick(rng, ["insert", "edit", "delete", "merge"] as const));
      }
      db.exec("ROLLBACK");
      mutateOnce(db, rng, seq, pick(rng, ["insert", "edit", "delete"] as const));
    }
    assertMatchesFullRebuild(db, "after rollbacks");

    db.close();
    await runKilledChild(dbPath, "uncommitted");
    db = openTestDb(dbPath);
    assertMatchesFullRebuild(db, "after SIGKILL uncommitted");

    db.close();
    await runKilledChild(dbPath, "committed_unflushed");
    db = openTestDb(dbPath);
    assertMatchesFullRebuild(db, "after SIGKILL committed-unflushed");
  } finally {
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift detection repairs corrupted rollup counts, missing rows, play stats, dropped triggers, and stale versions automatically", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aurral-rollup-drift-"));
  const dbPath = path.join(dir, "drift.db");
  const db = openTestDb(dbPath, true);
  try {
    const rng = makeRng(0x1337c0de);
    const seq = { n: 1 };
    for (let i = 0; i < 80; i += 1) mutateOnce(db, rng, seq, "insert");
    assertMatchesFullRebuild(db, "initial clean state");

    expect(verifyAndRepairLibraryRollups(db)).toEqual({ repaired: false, reason: null });

    // 1. Corrupt album track_count
    db.prepare(
      "UPDATE library_album_stats SET track_count = track_count + 5 WHERE album_id = (SELECT MIN(album_id) FROM library_album_stats)",
    ).run();
    expect(verifyAndRepairLibraryRollups(db)).toEqual({
      repaired: true,
      reason: "album_track_count_mismatch",
    });
    assertMatchesFullRebuild(db, "after track_count drift repair");

    // 2. Delete an artist stats row
    db.prepare(
      "DELETE FROM library_artist_stats WHERE artist_id = (SELECT MIN(artist_id) FROM library_artist_stats)",
    ).run();
    expect(verifyAndRepairLibraryRollups(db)).toEqual({
      repaired: true,
      reason: "artist_count_mismatch",
    });
    assertMatchesFullRebuild(db, "after missing artist row repair");

    // 3. Corrupt tracked_album_count
    db.prepare(
      "UPDATE library_artist_stats SET tracked_album_count = tracked_album_count + 3 WHERE artist_id = (SELECT MIN(artist_id) FROM library_artist_stats)",
    ).run();
    expect(verifyAndRepairLibraryRollups(db)).toEqual({
      repaired: true,
      reason: "artist_tracked_album_count_mismatch",
    });
    assertMatchesFullRebuild(db, "after tracked_album_count drift repair");

    // 4. Corrupt play_track_title_stats
    db.prepare(
      "INSERT OR REPLACE INTO play_track_title_stats (user_id, title, artist, play_count, last_played_at) VALUES (1, 'Ghost Song', 'Ghost Artist', 99, 9999999999999)",
    ).run();
    expect(verifyAndRepairLibraryRollups(db)).toEqual({
      repaired: true,
      reason: "play_count_mismatch",
    });
    assertMatchesFullRebuild(db, "after play stats drift repair");

    // 5. Drop a trigger
    db.exec("DROP TRIGGER library_rollup_media_ai;");
    expect(verifyAndRepairLibraryRollups(db)).toEqual({
      repaired: true,
      reason: "trigger_mismatch",
    });
    const recreated = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'library_rollup_media_ai'",
      )
      .get();
    expect(recreated).toBeTruthy();
    assertMatchesFullRebuild(db, "after dropped trigger repair");

    // 6. Replace a trigger with a stale no-op body of the same name -> repair drops and recreates it
    db.exec(`
      DROP TRIGGER library_rollup_albums_ai;
      CREATE TRIGGER library_rollup_albums_ai AFTER INSERT ON library_albums BEGIN SELECT 1; END;
    `);
    expect(verifyAndRepairLibraryRollups(db)).toEqual({
      repaired: true,
      reason: "trigger_mismatch",
    });
    const repairedSql = db
      .prepare<[], { sql: string }>(
        "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'library_rollup_albums_ai'",
      )
      .get()?.sql;
    expect(repairedSql).toContain("library_rollup_dirty");
    assertMatchesFullRebuild(db, "after stale trigger body repair");

    // 7. Startup version bump drops and recreates stale same-name triggers and rebuilds rows
    db.exec(`
      DROP TRIGGER library_rollup_albums_ai;
      CREATE TRIGGER library_rollup_albums_ai AFTER INSERT ON library_albums BEGIN SELECT 1; END;
    `);
    db.prepare("UPDATE settings SET value = '0' WHERE key = 'libraryRollupVersion'").run();
    db.prepare("UPDATE library_album_stats SET sources = 'CORRUPTED'").run();
    initializeLibraryRollups(db);
    const upgradedSql = db
      .prepare<[], { sql: string }>(
        "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'library_rollup_albums_ai'",
      )
      .get()?.sql;
    expect(upgradedSql).toContain("library_rollup_dirty");
    assertMatchesFullRebuild(db, "after startup version repair");
    expect(verifyAndRepairLibraryRollups(db)).toEqual({ repaired: false, reason: null });
  } finally {
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("full-scan drift verification computes without holding the write lock and repairs faults in every single column", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aurral-rollup-every-col-"));
  const dbPath = path.join(dir, "every-col.db");
  const db = openTestDb(dbPath, true);
  const conn2 = new Database(dbPath);
  conn2.pragma("foreign_keys = ON");
  conn2.pragma("busy_timeout = 5000");
  try {
    // Seed a rich fixture with 2+ artists, 3+ albums, genres, friend media, managed/unmanaged, plays.
    const now = Date.UTC(2026, 0, 1);
    const a1 = Number(
      db
        .prepare(
          "INSERT INTO library_artists (identity_key, mbid, name, sort_name, metadata_json, created_at, updated_at) VALUES ('k:a1', ?, 'Artist One', 'Artist One', ?, ?, ?)",
        )
        .run(uuid(1, 1), JSON.stringify({ genres: ["Rock"] }), now, now).lastInsertRowid,
    );
    const a2 = Number(
      db
        .prepare(
          "INSERT INTO library_artists (identity_key, mbid, name, sort_name, metadata_json, created_at, updated_at) VALUES ('k:a2', ?, 'Artist Two', 'Artist Two', ?, ?, ?)",
        )
        .run(uuid(1, 2), JSON.stringify({ genres: ["Jazz"] }), now, now).lastInsertRowid,
    );
    const alb1 = Number(
      db
        .prepare(
          "INSERT INTO library_albums (identity_key, artist_id, title, release_date, metadata_json, created_at, updated_at) VALUES ('k:alb1', ?, 'Album One', '2023-01-01', ?, ?, ?)",
        )
        .run(a1, JSON.stringify({ genres: ["Indie"] }), now, now).lastInsertRowid,
    );
    const alb2 = Number(
      db
        .prepare(
          "INSERT INTO library_albums (identity_key, artist_id, title, release_date, created_at, updated_at) VALUES ('k:alb2', ?, 'Album Two', '2024-02-02', ?, ?)",
        )
        .run(a2, now, now).lastInsertRowid,
    );
    db.prepare(
      "INSERT INTO library_management (entity_kind, entity_id, monitor_mode, monitor_rules, created_at, updated_at) VALUES ('album', ?, 'all', NULL, ?, ?)",
    ).run(alb1, now, now);
    const t1 = Number(
      db
        .prepare(
          "INSERT INTO library_tracks (identity_key, title, artist_name, created_at, updated_at) VALUES ('k:t1', 'Track One', 'Artist One', ?, ?)",
        )
        .run(now, now).lastInsertRowid,
    );
    const t2 = Number(
      db
        .prepare(
          "INSERT INTO library_tracks (identity_key, title, artist_name, created_at, updated_at) VALUES ('k:t2', 'Track Missing', 'Artist One', ?, ?)",
        )
        .run(now, now).lastInsertRowid,
    );
    const t3 = Number(
      db
        .prepare(
          "INSERT INTO library_tracks (identity_key, title, artist_name, created_at, updated_at) VALUES ('k:t3', 'Track Two', 'Artist Two', ?, ?)",
        )
        .run(now, now).lastInsertRowid,
    );
    db.prepare(
      "INSERT INTO library_album_tracks (album_id, track_id, disc_number, track_number, created_at) VALUES (?, ?, 1, 1, ?), (?, ?, 1, 2, ?), (?, ?, 1, 1, ?)",
    ).run(alb1, t1, now, alb1, t2, now, alb2, t3, now);
    db.prepare(
      "INSERT INTO library_media_files (track_id, album_id, source, path, size, mtime_ms, duration_ms, available, friend_library_id, created_at, updated_at) VALUES (?, ?, 'aurral', '/a/1.flac', 1000, 100, 180000, 1, NULL, ?, ?), (?, ?, 'friend', 'friend://fr-0/1/1', 2000, 200, 200000, 1, 'fr-0', ?, ?)",
    ).run(t1, alb1, now, now, t3, alb2, now, now);
    db.prepare(
      "INSERT INTO library_entity_genres (entity_kind, entity_id, name, genre_key, rank, source) VALUES ('albums', ?, 'Indie', 'indie', 0, 'catalog'), ('albums', ?, 'Lo-Fi', 'lofi', 0, 'file'), ('artists', ?, 'Rock', 'rock', 0, 'catalog'), ('artists', ?, 'Alt', 'alt', 0, 'file')",
    ).run(alb1, alb1, a1, a1);
    db.prepare(
      "INSERT INTO play_events (user_id, track_id, title, artist, album, duration_ms, played_at, source, created_at) VALUES (1, 'k:t1', 'Track One', 'Artist One', 'Album One', 180000, ?, 'web', ?)",
    ).run(now + 1000, now + 1000);
    syncLibraryRollups(db);
    assertMatchesFullRebuild(db, "every-col initial");

    // Verify read-only full drift check does NOT acquire the write lock while computing.
    conn2.exec("BEGIN IMMEDIATE");
    const started = performance.now();
    const lockFreeReason = checkLibraryRollupsDrift(db, { full: true });
    const elapsedMs = performance.now() - started;
    conn2.exec("ROLLBACK");
    expect(lockFreeReason).toBeNull();
    expect(elapsedMs).toBeLessThan(500);

    // Every non-PK column of library_album_stats (14 columns)
    const albumFaults: [string, string][] = [
      ["artist_id", `UPDATE library_album_stats SET artist_id = ${a2} WHERE album_id = ${alb1}`],
      [
        "release_date",
        `UPDATE library_album_stats SET release_date = '1999-01-01' WHERE album_id = ${alb1}`,
      ],
      ["managed", `UPDATE library_album_stats SET managed = 0 WHERE album_id = ${alb1}`],
      ["track_count", `UPDATE library_album_stats SET track_count = 99 WHERE album_id = ${alb1}`],
      [
        "available_track_count",
        `UPDATE library_album_stats SET available_track_count = 0 WHERE album_id = ${alb1}`,
      ],
      ["available", `UPDATE library_album_stats SET available = 0 WHERE album_id = ${alb1}`],
      ["has_missing", `UPDATE library_album_stats SET has_missing = 0 WHERE album_id = ${alb1}`],
      [
        "duration_sec",
        `UPDATE library_album_stats SET duration_sec = 999 WHERE album_id = ${alb1}`,
      ],
      [
        "size_on_disk",
        `UPDATE library_album_stats SET size_on_disk = 999999 WHERE album_id = ${alb1}`,
      ],
      ["sources", `UPDATE library_album_stats SET sources = 'wrong' WHERE album_id = ${alb1}`],
      [
        "latest_media_created_at",
        `UPDATE library_album_stats SET latest_media_created_at = 42 WHERE album_id = ${alb1}`,
      ],
      [
        "latest_available_media_created_at",
        `UPDATE library_album_stats SET latest_available_media_created_at = 42 WHERE album_id = ${alb1}`,
      ],
      [
        "catalog_genres",
        `UPDATE library_album_stats SET catalog_genres = 'Wrong' WHERE album_id = ${alb1}`,
      ],
      [
        "file_genres",
        `UPDATE library_album_stats SET file_genres = 'Wrong' WHERE album_id = ${alb1}`,
      ],
      // Canceling-out edit (+1 on alb1, -1 on alb2 -> total SUM unchanged!)
      [
        "canceling_track_count",
        `UPDATE library_album_stats SET track_count = CASE WHEN album_id = ${alb1} THEN track_count + 1 ELSE track_count - 1 END WHERE album_id IN (${alb1}, ${alb2})`,
      ],
    ];
    for (const [col, sql] of albumFaults) {
      db.exec(sql);
      const res = verifyAndRepairLibraryRollups(db, { full: true });
      expect(res, `album_stats fault in ${col}`).toEqual({
        repaired: true,
        reason: "album_stats_drift",
      });
      expect(checkLibraryRollupsDrift(db, { full: true }), `clean after ${col}`).toBeNull();
    }

    // Every non-PK column of library_artist_stats (23 columns)
    const artistFaults: [string, string][] = [
      ["album_count", `UPDATE library_artist_stats SET album_count = 99 WHERE artist_id = ${a1}`],
      [
        "tracked_album_count",
        `UPDATE library_artist_stats SET tracked_album_count = 99 WHERE artist_id = ${a1}`,
      ],
      [
        "available_album_count",
        `UPDATE library_artist_stats SET available_album_count = 99 WHERE artist_id = ${a1}`,
      ],
      ["track_count", `UPDATE library_artist_stats SET track_count = 99 WHERE artist_id = ${a1}`],
      [
        "visible_track_count",
        `UPDATE library_artist_stats SET visible_track_count = 99 WHERE artist_id = ${a1}`,
      ],
      [
        "available_track_count",
        `UPDATE library_artist_stats SET available_track_count = 99 WHERE artist_id = ${a1}`,
      ],
      [
        "size_on_disk",
        `UPDATE library_artist_stats SET size_on_disk = 999999 WHERE artist_id = ${a1}`,
      ],
      [
        "visible_size_on_disk",
        `UPDATE library_artist_stats SET visible_size_on_disk = 999999 WHERE artist_id = ${a1}`,
      ],
      [
        "all_size_on_disk",
        `UPDATE library_artist_stats SET all_size_on_disk = 999999 WHERE artist_id = ${a1}`,
      ],
      ["sources", `UPDATE library_artist_stats SET sources = 'wrong' WHERE artist_id = ${a1}`],
      [
        "visible_sources",
        `UPDATE library_artist_stats SET visible_sources = 'wrong' WHERE artist_id = ${a1}`,
      ],
      [
        "available_sources",
        `UPDATE library_artist_stats SET available_sources = 'wrong' WHERE artist_id = ${a1}`,
      ],
      [
        "friend_library_ids",
        `UPDATE library_artist_stats SET friend_library_ids = 'wrong' WHERE artist_id = ${a2}`,
      ],
      ["available", `UPDATE library_artist_stats SET available = 0 WHERE artist_id = ${a1}`],
      [
        "library_visible",
        `UPDATE library_artist_stats SET library_visible = 0 WHERE artist_id = ${a1}`,
      ],
      [
        "has_unconditional_missing_album",
        `UPDATE library_artist_stats SET has_unconditional_missing_album = 1 WHERE artist_id = ${a1}`,
      ],
      [
        "min_managed_missing_release_day",
        `UPDATE library_artist_stats SET min_managed_missing_release_day = '1999-01-01' WHERE artist_id = ${a1}`,
      ],
      [
        "latest_media_created_at",
        `UPDATE library_artist_stats SET latest_media_created_at = 42 WHERE artist_id = ${a1}`,
      ],
      [
        "latest_available_media_created_at",
        `UPDATE library_artist_stats SET latest_available_media_created_at = 42 WHERE artist_id = ${a1}`,
      ],
      [
        "latest_release_date",
        `UPDATE library_artist_stats SET latest_release_date = '1999-01-01' WHERE artist_id = ${a1}`,
      ],
      [
        "catalog_genres",
        `UPDATE library_artist_stats SET catalog_genres = 'Wrong' WHERE artist_id = ${a1}`,
      ],
      [
        "file_genres",
        `UPDATE library_artist_stats SET file_genres = 'Wrong' WHERE artist_id = ${a1}`,
      ],
      [
        "canonical_key",
        `UPDATE library_artist_stats SET canonical_key = 'id:wrong' WHERE artist_id = ${a1}`,
      ],
    ];
    for (const [col, sql] of artistFaults) {
      db.exec(sql);
      const res = verifyAndRepairLibraryRollups(db, { full: true });
      expect(res, `artist_stats fault in ${col}`).toEqual({
        repaired: true,
        reason: "artist_stats_drift",
      });
      expect(checkLibraryRollupsDrift(db, { full: true }), `clean after ${col}`).toBeNull();
    }

    // Every column of play_track_title_stats
    const playFaults: [string, string][] = [
      ["play_count", "UPDATE play_track_title_stats SET play_count = 42 WHERE user_id = 1"],
      ["last_played_at", "UPDATE play_track_title_stats SET last_played_at = 42 WHERE user_id = 1"],
      ["title", "UPDATE play_track_title_stats SET title = 'Wrong Title' WHERE user_id = 1"],
      ["artist", "UPDATE play_track_title_stats SET artist = 'Wrong Artist' WHERE user_id = 1"],
      [
        "extra_row",
        "INSERT INTO play_track_title_stats (user_id, title, artist, play_count, last_played_at) VALUES (1, 'Ghost', 'Ghost', 1, 1)",
      ],
      ["missing_row", "DELETE FROM play_track_title_stats WHERE user_id = 1"],
    ];
    for (const [col, sql] of playFaults) {
      db.exec(sql);
      const res = verifyAndRepairLibraryRollups(db, { full: true });
      expect(res, `play_title_stats fault in ${col}`).toEqual({
        repaired: true,
        reason: "play_title_stats_drift",
      });
      expect(checkLibraryRollupsDrift(db, { full: true }), `clean after ${col}`).toBeNull();
    }
  } finally {
    if (conn2.open) conn2.close();
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("syncedRevision is read inside the transaction so a commit in the post-commit gap is never swallowed", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aurral-rollup-rev-race-"));
  const dbPath = path.join(dir, "race.db");
  const conn1 = openTestDb(dbPath, true);
  const conn2 = new Database(dbPath);
  conn2.pragma("foreign_keys = ON");
  conn2.pragma("busy_timeout = 5000");
  try {
    const now = Date.UTC(2026, 0, 1);
    const a1 = Number(
      conn1
        .prepare(
          "INSERT INTO library_artists (identity_key, name, sort_name, created_at, updated_at) VALUES ('r:a1', 'Race Artist', 'Race Artist', ?, ?)",
        )
        .run(now, now).lastInsertRowid,
    );
    const alb1 = Number(
      conn1
        .prepare(
          "INSERT INTO library_albums (identity_key, artist_id, title, created_at, updated_at) VALUES ('r:alb1', ?, 'Album 1', ?, ?)",
        )
        .run(a1, now, now).lastInsertRowid,
    );
    const t1 = Number(
      conn1
        .prepare(
          "INSERT INTO library_tracks (identity_key, title, artist_name, created_at, updated_at) VALUES ('r:t1', 'T1', 'Race Artist', ?, ?)",
        )
        .run(now, now).lastInsertRowid,
    );
    conn1
      .prepare(
        "INSERT INTO library_album_tracks (album_id, track_id, disc_number, track_number, created_at) VALUES (?, ?, 1, 1, ?)",
      )
      .run(alb1, t1, now);

    // Intercept conn1.transaction so right after COMMIT returns (before sync/rebuild reads any
    // post-tx state), conn2 commits a brand-new album leaving dirty rows in library_rollup_dirty.
    const origTx = conn1.transaction.bind(conn1);
    let injectConcurrentCommit: (() => void) | null = null;
    (conn1 as unknown as { transaction: typeof conn1.transaction }).transaction = ((
      fn: (...a: unknown[]) => unknown,
    ) => {
      const tx = origTx(fn);
      const wrap =
        (runner: (...a: unknown[]) => unknown) =>
        (...args: unknown[]) => {
          const res = runner(...args);
          if (injectConcurrentCommit) {
            const hook = injectConcurrentCommit;
            injectConcurrentCommit = null;
            hook();
          }
          return res;
        };
      return Object.assign(wrap(tx), {
        default: wrap(tx.default),
        deferred: wrap(tx.deferred),
        immediate: wrap(tx.immediate),
        exclusive: wrap(tx.exclusive),
      });
    }) as typeof conn1.transaction;

    let concurrentAlbum2 = 0;
    injectConcurrentCommit = () => {
      concurrentAlbum2 = Number(
        conn2
          .prepare(
            "INSERT INTO library_albums (identity_key, artist_id, title, created_at, updated_at) VALUES ('r:alb2', ?, 'Concurrent Album 2', ?, ?)",
          )
          .run(a1, now, now).lastInsertRowid,
      );
    };
    syncLibraryRollups(conn1);
    const revAfterConn2 =
      conn1
        .prepare<[], { revision: number }>("SELECT revision FROM library_revision WHERE id = 1")
        .get()?.revision ?? 0;
    expect(getSyncedRollupRevision(conn1)).toBeLessThan(revAfterConn2);
    // Next read must flush conn2's album instead of skipping due to stale syncedRevision.
    ensureLibraryRollups(conn1);
    expect(
      conn1
        .prepare<[number], { album_id: number }>(
          "SELECT album_id FROM library_album_stats WHERE album_id = ?",
        )
        .get(concurrentAlbum2),
    ).toEqual({ album_id: concurrentAlbum2 });

    // Same gap test for rebuildLibraryRollups
    let concurrentAlbum3 = 0;
    injectConcurrentCommit = () => {
      concurrentAlbum3 = Number(
        conn2
          .prepare(
            "INSERT INTO library_albums (identity_key, artist_id, title, created_at, updated_at) VALUES ('r:alb3', ?, 'Concurrent Album 3', ?, ?)",
          )
          .run(a1, now, now).lastInsertRowid,
      );
    };
    rebuildLibraryRollups(conn1);
    const revAfterConn2Rebuild =
      conn1
        .prepare<[], { revision: number }>("SELECT revision FROM library_revision WHERE id = 1")
        .get()?.revision ?? 0;
    expect(getSyncedRollupRevision(conn1)).toBeLessThan(revAfterConn2Rebuild);
    ensureLibraryRollups(conn1);
    expect(
      conn1
        .prepare<[number], { album_id: number }>(
          "SELECT album_id FROM library_album_stats WHERE album_id = ?",
        )
        .get(concurrentAlbum3),
    ).toEqual({ album_id: concurrentAlbum3 });
  } finally {
    if (conn2.open) conn2.close();
    if (conn1.open) conn1.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SIGKILL partway through storeLibraryReadRollups migration or startup rebuild rolls back cleanly and finishes identically", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aurral-rollup-mig-kill-"));
  const dbPath = path.join(dir, "pre-mig.db");
  const rollupIndex = migrations.findIndex((step) => step.name === "storeLibraryReadRollups");
  expect(rollupIndex).toBeGreaterThanOrEqual(0);
  const preSteps = migrations.slice(0, rollupIndex);
  let db = openTestDb(dbPath, true, preSteps);
  try {
    expect(db.pragma("user_version", { simple: true })).toBe(preSteps.length);
    const rng = makeRng(0x51a111);
    const seq = { n: 1 };
    for (let i = 0; i < 120; i += 1) mutateOnce(db, rng, seq, "insert");
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.close();

    // 1. SIGKILL inside the frozen DDL migration transaction before commit.
    const killMigScript = `
      import Database from "better-sqlite3";
      import { migrate, migrations } from "./backend/config/migrations.ts";
      const db = new Database(process.argv[1]);
      db.pragma("journal_mode = WAL");
      db.pragma("foreign_keys = ON");
      const rollup = migrations[${rollupIndex}];
      const interruptedSteps = [
        ...migrations.slice(0, ${rollupIndex}),
        {
          name: rollup.name,
          run: (d) => {
            rollup.run(d);
            process.stdout.write("MID_MIGRATION\\n");
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
          },
        },
      ];
      migrate(db, interruptedSteps);
    `;
    const child1 = spawn(process.execPath, ["--input-type=module", "-e", killMigScript, dbPath], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "inherit"],
    });
    await new Promise<void>((resolve, reject) => {
      let out = "";
      child1.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString();
        if (out.includes("MID_MIGRATION")) child1.kill("SIGKILL");
      });
      child1.on("exit", () => resolve());
      child1.on("error", reject);
    });

    db = openTestDb(dbPath);
    expect(db.pragma("user_version", { simple: true })).toBe(preSteps.length);
    expect(
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'library_album_stats'",
        )
        .get(),
    ).toBeUndefined();

    // Run frozen migration, then SIGKILL partway through startup initializeLibraryRollups().
    migrate(db);
    expect(db.pragma("user_version", { simple: true })).toBe(migrations.length);
    db.close();

    const killInitScript = `
      import Database from "better-sqlite3";
      import { initializeLibraryRollups } from "./backend/config/library-rollups.ts";
      const db = new Database(process.argv[1]);
      db.pragma("journal_mode = WAL");
      db.pragma("foreign_keys = ON");
      db.transaction(() => {
        initializeLibraryRollups(db);
        process.stdout.write("MID_INIT\\n");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
      }).immediate();
    `;
    const child2 = spawn(process.execPath, ["--input-type=module", "-e", killInitScript, dbPath], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "inherit"],
    });
    await new Promise<void>((resolve, reject) => {
      let out = "";
      child2.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString();
        if (out.includes("MID_INIT")) child2.kill("SIGKILL");
      });
      child2.on("exit", () => resolve());
      child2.on("error", reject);
    });

    db = openTestDb(dbPath);
    expect(
      db
        .prepare<[], { value: string }>(
          "SELECT value FROM settings WHERE key = 'libraryRollupVersion'",
        )
        .get(),
    ).toBeUndefined();

    // Restarting runs initializeLibraryRollups cleanly and populates exact totals.
    initializeLibraryRevision(db);
    initializeLibraryRollups(db);
    assertMatchesFullRebuild(db, "after SIGKILL mid-migration and mid-init recovery");
  } finally {
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const [
  writerState,
  { db: writerDb },
  libraryStore,
  { scanMusicRoot },
  { setLibraryManagement, clearLibraryManagement },
  { recordPlayEvent },
  { userOps },
  { SHARE_ORIGIN },
  { upsertConnectedFriendLibrary },
  { syncConnectedFriendLibrary },
  { savePluginUserSettings },
  { getLibraryPage },
  { getLibraryArtistPage },
  { getLibraryArtistProjection },
  { invalidateLibraryCache },
  { libraryCache },
] = await setupIsolatedBackend(
  "library-rollups-writers",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/libraryFileScanner.ts"),
  () => import("../../backend/services/libraryManagementStore.ts"),
  () => import("../../backend/services/playEventService.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/shareLinks/store.ts"),
  () => import("../../backend/services/friendLibraries/friendLibraryStore.ts"),
  () => import("../../backend/services/friendLibraries/friendLibraryService.ts"),
  () => import("../../backend/services/plugins/pluginUserStore.ts"),
  () => import("../../backend/services/libraryQuery/libraryPage.ts"),
  () => import("../../backend/services/libraryQuery/subsonicPages.ts"),
  () => import("../../backend/services/libraryQuery/projections.ts"),
  () => import("../../backend/services/libraryStore/core.ts"),
  () => import("../../backend/services/libraryQuery/core.ts"),
);

afterAll(async () => {
  await cleanupIsolatedState(writerState);
});

test("every Library writer path (scan, import, friend sync, merge, edit, delete, monitoring, plays, plugins) maintains exact rollup parity", async () => {
  resetDatabase(writerDb);
  const admin = userOps.createUser("writer-admin", "password123", "admin");
  expect(admin).toBeTruthy();

  // 1. Real filesystem scan (add, modify, delete)
  const musicRoot = path.join(writerState.dataDir, "writer-scan-music");
  const albumDir = path.join(musicRoot, "Scan Artist", "Scan Album");
  mkdirSync(albumDir, { recursive: true });
  const f1 = path.join(albumDir, "01 First.flac");
  const f2 = path.join(albumDir, "02 Second.flac");
  writeFileSync(
    f1,
    flacHeader(["ARTIST=Scan Artist", "ALBUM=Scan Album", "TITLE=First", "TRACKNUMBER=1"]),
  );
  writeFileSync(
    f2,
    flacHeader(["ARTIST=Scan Artist", "ALBUM=Scan Album", "TITLE=Second", "TRACKNUMBER=2"]),
  );

  const metaReader = (filePath: string) =>
    Promise.resolve({
      format: {
        duration: filePath.endsWith("01 First.flac") ? 185 : 210,
        bitrate: 900_000,
        container: "FLAC",
      },
      common: {
        artist: "Scan Artist",
        albumartist: "Scan Artist",
        album: "Scan Album",
        title: filePath.endsWith("01 First.flac") ? "First" : "Second",
        genre: ["Electronic"],
        year: 2024,
        track: { no: filePath.endsWith("01 First.flac") ? 1 : 2, of: 2 },
        disk: { no: 1, of: 1 },
      },
    });
  await scanMusicRoot({
    source: "aurral",
    rootPath: musicRoot,
    syncSearch: true,
    metadataReader: metaReader,
  });
  assertMatchesFullRebuild(writerDb, "writer: initial scanMusicRoot");

  // Modify & delete on rescan
  unlinkSync(f2);
  await scanMusicRoot({
    source: "aurral",
    rootPath: musicRoot,
    syncSearch: true,
    metadataReader: metaReader,
  });
  assertMatchesFullRebuild(writerDb, "writer: delete file rescan");

  // 2. Direct imports, editions/tracklists, and album credits
  const importedArtist = libraryStore.upsertLibraryArtist({
    identityKey: libraryStore.buildIdentityKey("mbid", uuid(1, 501))!,
    mbid: uuid(1, 501),
    name: "Import Artist",
    metadata: { genres: ["Jazz"] },
  });
  const importedAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: libraryStore.buildIdentityKey("release-group", uuid(2, 501))!,
    mbid: uuid(3, 501),
    releaseGroupMbid: uuid(2, 501),
    artistId: importedArtist.id,
    title: "Import Album",
    releaseDate: "2023-09-15",
    metadata: { genres: ["Jazz", "Soul"] },
  });
  libraryStore.storeLibraryAlbumTrackList(importedAlbum.id, {
    release: {
      id: uuid(3, 501),
      title: "Import Album",
      tracks: [
        {
          id: "t-501",
          title: "Imported Song A",
          recordingId: uuid(4, 501),
          oldRecordingIds: [],
          mediumNumber: 1,
          trackNumber: 1,
          trackPosition: 1,
          durationMs: 180_000,
          artistId: uuid(1, 501),
        },
        {
          id: "t-502",
          title: "Imported Song B",
          recordingId: uuid(4, 502),
          oldRecordingIds: [],
          mediumNumber: 1,
          trackNumber: 2,
          trackPosition: 2,
          durationMs: 210_000,
          artistId: uuid(1, 501),
        },
      ],
    },
  });
  libraryStore.setLibraryAlbumCredits(importedAlbum.id, [uuid(1, 501), uuid(1, 502)]);
  assertMatchesFullRebuild(writerDb, "writer: import + storeLibraryAlbumTrackList + credits");

  // 3. Monitoring changes (artist monitorRules + album monitorMode + clear)
  setLibraryManagement({
    entityKind: "artist",
    entityId: importedArtist.id,
    monitorMode: "all",
    monitorRules: { releaseTypes: ["album"] },
  });
  setLibraryManagement({
    entityKind: "album",
    entityId: importedAlbum.id,
    monitorMode: "all",
  });
  assertMatchesFullRebuild(writerDb, "writer: setLibraryManagement");
  clearLibraryManagement("artist", importedArtist.id);
  clearLibraryManagement("album", importedAlbum.id);
  assertMatchesFullRebuild(writerDb, "writer: clearLibraryManagement");

  // 4. Friend library sync (initial sync, rename update, purge)
  writerDb
    .prepare(
      "INSERT INTO hub_links (user_id, origin, token, handle, account_id, linked_at, broken) VALUES (?, ?, ?, ?, ?, ?, 0)",
    )
    .run(admin!.id, SHARE_ORIGIN, "f".repeat(43), "owner", "acct-owner", Date.now());
  upsertConnectedFriendLibrary({
    id: "grant-rollup-test",
    handle: "friend-rollup",
    instanceId: "inst-rollup",
  });
  let friendRev = 1;
  let friendTrackTitle = "Friend Track One";
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/v1/friend-libraries/grant-rollup-test/token")) {
      return Response.json({
        grantId: "grant-rollup-test",
        instanceId: "inst-rollup",
        handle: "friend-rollup",
        tunnelUrl: "https://friend-rollup.trycloudflare.com",
        token: "peer-token",
        expiresAt: Date.now() + 600_000,
      });
    }
    if (url.startsWith("https://friend-rollup.trycloudflare.com/share/library/manifest")) {
      return Response.json({
        revision: friendRev,
        artists: [{ id: 1, mbid: uuid(1, 601), name: "Friend Artist", sortName: "Friend Artist" }],
        albums: [
          {
            id: 10,
            artistId: 1,
            mbid: uuid(3, 601),
            releaseGroupMbid: uuid(2, 601),
            title: "Friend Album",
            albumArtist: "Friend Artist",
            releaseDate: "2022-04-01",
          },
        ],
        tracks: [
          {
            id: 100,
            albumId: 10,
            mbid: uuid(4, 601),
            title: friendTrackTitle,
            artistName: "Friend Artist",
            artistTag: null,
            discNumber: 1,
            trackNumber: 1,
            format: "flac",
            size: 42_000,
            durationMs: 240_000,
            mtimeMs: 5_000,
          },
        ],
      });
    }
    return new Response(null, { status: 404 });
  });
  try {
    const synced1 = await syncConnectedFriendLibrary("grant-rollup-test", admin!.id);
    expect(synced1.status).toBe("online");
    assertMatchesFullRebuild(writerDb, "writer: friend sync initial");

    friendRev = 2;
    friendTrackTitle = "Friend Track Renamed";
    const synced2 = await syncConnectedFriendLibrary("grant-rollup-test", admin!.id);
    expect(synced2.status).toBe("online");
    assertMatchesFullRebuild(writerDb, "writer: friend sync update");
  } finally {
    vi.unstubAllGlobals();
  }
  libraryStore.purgeFriendLibraryMedia("grant-rollup-test");
  assertMatchesFullRebuild(writerDb, "writer: purgeFriendLibraryMedia");

  // 5. Merges & reparenting (reconcileLibraryAlbums, mergeReleaseKeyedLibraryAlbums, reparentLibraryAlbum)
  const dupArtist = libraryStore.upsertLibraryArtist({
    identityKey: libraryStore.buildFallbackIdentityKey("artist", "Import Artist")!,
    name: "Import Artist",
  });
  const releaseKeyedAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: libraryStore.buildIdentityKey("release", uuid(3, 501))!,
    mbid: uuid(3, 501),
    releaseGroupMbid: uuid(2, 501),
    artistId: dupArtist.id,
    title: "Import Album",
  });
  const extraTrack = libraryStore.upsertLibraryTrack({
    identityKey: "writer:extra-track",
    title: "Extra Track",
    artistName: "Import Artist",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: releaseKeyedAlbum.id,
    trackId: extraTrack.id,
    discNumber: 1,
    trackNumber: 3,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: extraTrack.id,
    albumId: releaseKeyedAlbum.id,
    source: "aurral",
    path: "/writer/extra.flac",
    size: 12_345,
    mtimeMs: 10_000,
    durationMs: 195_000,
  });
  libraryStore.reparentLibraryAlbum(releaseKeyedAlbum.id, importedArtist.id);
  assertMatchesFullRebuild(writerDb, "writer: reparentLibraryAlbum");
  libraryStore.mergeReleaseKeyedLibraryAlbums();
  libraryStore.reconcileLibraryAlbums();
  assertMatchesFullRebuild(
    writerDb,
    "writer: mergeReleaseKeyedLibraryAlbums + reconcileLibraryAlbums",
  );

  // 6. Edits & deletes (artist rename, mtime_ms edit, remove media & empty tracks)
  writerDb
    .prepare("UPDATE library_artists SET name = 'Import Artist Renamed' WHERE id = ?")
    .run(importedArtist.id);
  writerDb
    .prepare("UPDATE library_media_files SET mtime_ms = 20000 WHERE track_id = ?")
    .run(extraTrack.id);
  writerDb
    .prepare("UPDATE library_media_files SET mtime_ms = 500 WHERE track_id = ?")
    .run(extraTrack.id);
  assertMatchesFullRebuild(writerDb, "writer: artist rename + mtime_ms up/down");
  libraryStore.removeLibraryMediaFiles("aurral", ["/writer/extra.flac"]);
  libraryStore.removeLibraryAlbumTracksWithoutAvailableMedia(importedAlbum.id);
  assertMatchesFullRebuild(writerDb, "writer: removeLibraryMediaFiles + cleanup");

  // 7. Play events + plugin writes alongside plugin-sourced download completion into Library
  recordPlayEvent(admin!.id, {
    trackId: "song:first",
    title: "First",
    artist: "Scan Artist",
    album: "Scan Album",
    durationMs: 185_000,
    playedAt: Date.now(),
    source: "web",
  });
  writerDb
    .prepare(
      "INSERT OR REPLACE INTO plugins (id, enabled, settings, priority, disabled, updated_at) VALUES ('rollup-test-plugin', 1, '', 0, '[]', ?)",
    )
    .run(Date.now());
  savePluginUserSettings(admin!.id, "rollup-test-plugin", { endpoint: "https://plugin.test" });
  const pluginArtist = libraryStore.upsertLibraryArtist({
    identityKey: "writer:plugin-artist",
    name: "Plugin Artist",
  });
  const pluginAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: "writer:plugin-album",
    artistId: pluginArtist.id,
    title: "Plugin Album",
  });
  const pluginTrack = libraryStore.upsertLibraryTrack({
    identityKey: "writer:plugin-track",
    title: "Plugin Track",
    artistName: "Import Artist Renamed",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: pluginAlbum.id,
    trackId: pluginTrack.id,
    discNumber: 1,
    trackNumber: 1,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: pluginTrack.id,
    albumId: pluginAlbum.id,
    source: "aurral",
    path: "/writer/plugin-download.flac",
    size: 55_000,
    mtimeMs: 30_000,
    durationMs: 215_000,
  });
  assertMatchesFullRebuild(writerDb, "writer: play events + plugin writes + linked media");

  // Writers flush inside their own transactions, leaving zero dirty rows for readers.
  setLibraryManagement({ entityKind: "artist", entityId: pluginArtist.id, monitorMode: "all" });
  expect(
    writerDb.prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM library_rollup_dirty").get()?.c,
  ).toBe(0);
  clearLibraryManagement("artist", pluginArtist.id);
  expect(
    writerDb.prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM library_rollup_dirty").get()?.c,
  ).toBe(0);
});

test("Library reads never wait on a held write lock, restore busy_timeout, and reflect updates once unlocked", () => {
  resetDatabase(writerDb);
  const now = Date.UTC(2026, 0, 1);
  const artist1 = libraryStore.upsertLibraryArtist({
    identityKey: "lock:artist:1",
    name: "Lock Artist 1",
  });
  const album1 = libraryStore.upsertLibraryAlbum({
    identityKey: "lock:album:1",
    artistId: artist1.id,
    title: "Lock Album 1",
  });
  const track1 = libraryStore.upsertLibraryTrack({
    identityKey: "lock:track:1",
    title: "Lock Track 1",
    artistName: "Lock Artist 1",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: album1.id,
    trackId: track1.id,
    discNumber: 1,
    trackNumber: 1,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: track1.id,
    albumId: album1.id,
    source: "aurral",
    path: "/lock/1.flac",
    size: 1000,
    mtimeMs: 100,
    durationMs: 180_000,
  });
  const initialPage = getLibraryPage({ kind: "albums", availableOnly: true });
  expect(initialPage.total).toBe(1);

  // Second connection commits a change that leaves dirty rows, then holds the write lock open.
  const conn2 = new Database(writerState.dbPath);
  conn2.pragma("foreign_keys = ON");
  conn2.pragma("busy_timeout = 5000");
  try {
    conn2.transaction(() => {
      const a2 = Number(
        conn2
          .prepare(
            "INSERT INTO library_albums (identity_key, artist_id, title, created_at, updated_at) VALUES ('lock:album:2', ?, 'Lock Album 2', ?, ?)",
          )
          .run(artist1.id, now, now).lastInsertRowid,
      );
      const t2 = Number(
        conn2
          .prepare(
            "INSERT INTO library_tracks (identity_key, title, artist_name, created_at, updated_at) VALUES ('lock:track:2', 'Lock Track 2', 'Lock Artist 1', ?, ?)",
          )
          .run(now, now).lastInsertRowid,
      );
      conn2
        .prepare(
          "INSERT INTO library_album_tracks (album_id, track_id, disc_number, track_number, created_at) VALUES (?, ?, 1, 1, ?)",
        )
        .run(a2, t2, now);
      conn2
        .prepare(
          "INSERT INTO library_media_files (track_id, album_id, source, path, size, mtime_ms, duration_ms, available, created_at, updated_at) VALUES (?, ?, 'aurral', '/lock/2.flac', 2000, 200, 190000, 1, ?, ?)",
        )
        .run(t2, a2, now, now);
    })();
    const revAfterCommit =
      conn2
        .prepare<[], { revision: number }>("SELECT revision FROM library_revision WHERE id = 1")
        .get()?.revision ?? 0;

    // Hold conn2's next write transaction open while conn1 reads.
    conn2.exec("BEGIN IMMEDIATE");
    const started = performance.now();
    const busyAlbumPage = getLibraryPage({ kind: "albums", availableOnly: true });
    const busyArtistPage = getLibraryArtistPage({ availableOnly: true, includeStats: true });
    const busyProjection = getLibraryArtistProjection();
    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(250);
    expect(busyAlbumPage.total).toBe(1);
    expect(busyArtistPage.artists[0]?.albumCount).toBe(1);
    expect(busyProjection[0]?.statistics.albumCount).toBe(1);
    expect(writerDb.pragma("busy_timeout", { simple: true })).toBe(5000);
    expect(getSyncedRollupRevision(writerDb)).toBeLessThan(revAfterCommit);

    // Release conn2's write lock -> next reads flush immediately and reflect the new album.
    conn2.exec("ROLLBACK");
    const freshAlbumPage = getLibraryPage({ kind: "albums", availableOnly: true });
    const freshArtistPage = getLibraryArtistPage({ availableOnly: true, includeStats: true });
    const freshProjection = getLibraryArtistProjection();
    expect(freshAlbumPage.total).toBe(2);
    expect(freshArtistPage.artists[0]?.albumCount).toBe(2);
    expect(freshProjection[0]?.statistics.albumCount).toBe(2);
  } finally {
    if (conn2.inTransaction) conn2.exec("ROLLBACK");
    if (conn2.open) conn2.close();
  }
});

test("trackless albums count for artist projection and unstated artist pages, but not includeStats with availableOnly=false", () => {
  resetDatabase(writerDb);
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: "awk:artist:mixed",
    name: "Mixed Artist",
  });
  const emptyArtist = libraryStore.upsertLibraryArtist({
    identityKey: "awk:artist:empty",
    name: "Empty Artist",
  });
  const trackedAlbum = libraryStore.upsertLibraryAlbum({
    identityKey: "awk:album:tracked",
    artistId: artist.id,
    title: "Tracked Album",
  });
  libraryStore.upsertLibraryAlbum({
    identityKey: "awk:album:empty",
    artistId: artist.id,
    title: "Trackless Album",
  });
  const track = libraryStore.upsertLibraryTrack({
    identityKey: "awk:track:1",
    title: "Only Track",
    artistName: "Mixed Artist",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: trackedAlbum.id,
    trackId: track.id,
    discNumber: 1,
    trackNumber: 1,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: trackedAlbum.id,
    source: "aurral",
    path: "/awk/1.flac",
    size: 5000,
    mtimeMs: 100,
    durationMs: 180_000,
  });

  const proj = getLibraryArtistProjection({ artistIds: [artist.id] });
  expect(proj[0]?.statistics.albumCount).toBe(2);

  const withoutStats = getLibraryArtistPage({
    artistIds: [artist.id],
    availableOnly: false,
    includeStats: false,
  });
  expect(withoutStats.artists[0]?.albumCount).toBe(2);

  const withStats = getLibraryArtistPage({
    artistIds: [artist.id],
    availableOnly: false,
    includeStats: true,
  });
  expect(withStats.artists[0]?.albumCount).toBe(1);

  const availEmpty = getLibraryArtistPage({
    artistIds: [emptyArtist.id],
    availableOnly: true,
    includeStats: false,
  });
  expect(availEmpty.artists).toEqual([]);
});

test("invalidateLibraryCache never waits on or throws for a held write lock, with or without dirty rows, and always clears caches", () => {
  resetDatabase(writerDb);
  const now = Date.UTC(2026, 0, 1);
  const artist1 = libraryStore.upsertLibraryArtist({
    identityKey: "inv:artist:1",
    name: "Inv Artist 1",
  });
  const album1 = libraryStore.upsertLibraryAlbum({
    identityKey: "inv:album:1",
    artistId: artist1.id,
    title: "Inv Album 1",
  });
  const track1 = libraryStore.upsertLibraryTrack({
    identityKey: "inv:track:1",
    title: "Inv Track 1",
    artistName: "Inv Artist 1",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: album1.id,
    trackId: track1.id,
    discNumber: 1,
    trackNumber: 1,
  });
  libraryStore.upsertLibraryMediaFile({
    trackId: track1.id,
    albumId: album1.id,
    source: "aurral",
    path: "/inv/1.flac",
    size: 1000,
    mtimeMs: 100,
    durationMs: 180_000,
  });
  ensureLibraryRollups(writerDb);
  expect(
    writerDb.prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM library_rollup_dirty").get()?.c,
  ).toBe(0);

  const conn2 = new Database(writerState.dbPath);
  conn2.pragma("foreign_keys = ON");
  conn2.pragma("busy_timeout = 5000");
  try {
    // Case A: nothing dirty + conn2 holds write lock -> returns immediately without locking, clears query cache
    libraryCache.set("sentinel-clean", { artists: [], albums: [], tracks: [] });
    conn2.exec("BEGIN IMMEDIATE");
    const tClean0 = performance.now();
    invalidateLibraryCache();
    syncLibraryRollups(writerDb);
    const cleanMs = performance.now() - tClean0;
    expect(cleanMs).toBeLessThan(200);
    expect(libraryCache.has("sentinel-clean")).toBe(false);
    expect(writerDb.pragma("busy_timeout", { simple: true })).toBe(5000);
    conn2.exec("ROLLBACK");

    // Case B: dirty rows exist + conn2 holds write lock -> returns immediately, leaves dirty rows, clears query cache
    conn2.transaction(() => {
      const a2 = Number(
        conn2
          .prepare(
            "INSERT INTO library_albums (identity_key, artist_id, title, created_at, updated_at) VALUES ('inv:album:2', ?, 'Inv Album 2', ?, ?)",
          )
          .run(artist1.id, now, now).lastInsertRowid,
      );
      const t2 = Number(
        conn2
          .prepare(
            "INSERT INTO library_tracks (identity_key, title, artist_name, created_at, updated_at) VALUES ('inv:track:2', 'Inv Track 2', 'Inv Artist 1', ?, ?)",
          )
          .run(now, now).lastInsertRowid,
      );
      conn2
        .prepare(
          "INSERT INTO library_album_tracks (album_id, track_id, disc_number, track_number, created_at) VALUES (?, ?, 1, 1, ?)",
        )
        .run(a2, t2, now);
      conn2
        .prepare(
          "INSERT INTO library_media_files (track_id, album_id, source, path, size, mtime_ms, duration_ms, available, created_at, updated_at) VALUES (?, ?, 'aurral', '/inv/2.flac', 2000, 200, 190000, 1, ?, ?)",
        )
        .run(t2, a2, now, now);
    })();
    expect(
      writerDb.prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM library_rollup_dirty").get()
        ?.c,
    ).toBeGreaterThan(0);

    libraryCache.set("sentinel-dirty", { artists: [], albums: [], tracks: [] });
    conn2.exec("BEGIN IMMEDIATE");
    const tDirty0 = performance.now();
    invalidateLibraryCache();
    const dirtyMs = performance.now() - tDirty0;
    expect(dirtyMs).toBeLessThan(200);
    expect(libraryCache.has("sentinel-dirty")).toBe(false);
    expect(writerDb.pragma("busy_timeout", { simple: true })).toBe(5000);
    expect(
      writerDb.prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM library_rollup_dirty").get()
        ?.c,
    ).toBeGreaterThan(0);
    conn2.exec("ROLLBACK");

    // Once unlocked, readers flush the remaining dirty rows cleanly.
    expect(getLibraryPage({ kind: "albums", availableOnly: true }).total).toBe(2);
    expect(
      writerDb.prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM library_rollup_dirty").get()
        ?.c,
    ).toBe(0);
  } finally {
    if (conn2.inTransaction) conn2.exec("ROLLBACK");
    if (conn2.open) conn2.close();
  }
});

test("cheap and full drift checks are stable on repeated track links and awkward Library shapes", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aurral-rollup-awkward-stable-"));
  const db = openTestDb(path.join(dir, "awkward.db"), true);
  try {
    const now = Date.UTC(2026, 0, 1);
    const a1 = Number(
      db
        .prepare(
          "INSERT INTO library_artists (identity_key, name, sort_name, created_at, updated_at) VALUES ('s:a1', 'Repeated Link Artist', 'Repeated Link Artist', ?, ?)",
        )
        .run(now, now).lastInsertRowid,
    );
    // Artist with no albums
    db.prepare(
      "INSERT INTO library_artists (identity_key, name, sort_name, created_at, updated_at) VALUES ('s:a2', 'No Albums Artist', 'No Albums Artist', ?, ?)",
    ).run(now, now);
    const albRepeated = Number(
      db
        .prepare(
          "INSERT INTO library_albums (identity_key, artist_id, title, release_date, created_at, updated_at) VALUES ('s:alb1', ?, 'Double Disc Reprise', '2024-01-01', ?, ?)",
        )
        .run(a1, now, now).lastInsertRowid,
    );
    // Trackless album + malformed release date
    db.prepare(
      "INSERT INTO library_albums (identity_key, artist_id, title, release_date, created_at, updated_at) VALUES ('s:alb2', ?, 'Trackless Weird Date', 'unknown', ?, ?)",
    ).run(a1, now, now);
    const albFriend = Number(
      db
        .prepare(
          "INSERT INTO library_albums (identity_key, artist_id, title, release_date, created_at, updated_at) VALUES ('s:alb3', ?, 'Friend Album', NULL, ?, ?)",
        )
        .run(a1, now, now).lastInsertRowid,
    );
    const tRep = Number(
      db
        .prepare(
          "INSERT INTO library_tracks (identity_key, title, artist_name, created_at, updated_at) VALUES ('s:t1', 'Reprise Track', 'Repeated Link Artist', ?, ?)",
        )
        .run(now, now).lastInsertRowid,
    );
    const tFriend = Number(
      db
        .prepare(
          "INSERT INTO library_tracks (identity_key, title, artist_name, created_at, updated_at) VALUES ('s:t2', 'Friend Track', 'Repeated Link Artist', ?, ?)",
        )
        .run(now, now).lastInsertRowid,
    );
    const tUnavail = Number(
      db
        .prepare(
          "INSERT INTO library_tracks (identity_key, title, artist_name, created_at, updated_at) VALUES ('s:t3', 'Unavail Track', 'Repeated Link Artist', ?, ?)",
        )
        .run(now, now).lastInsertRowid,
    );
    // Same track linked TWICE on albRepeated (disc 1 track 1 + disc 2 track 1) AND once on albFriend
    db.prepare(
      `INSERT INTO library_album_tracks (album_id, track_id, disc_number, track_number, created_at)
       VALUES (?, ?, 1, 1, ?), (?, ?, 2, 1, ?), (?, ?, 1, 2, ?), (?, ?, 1, 1, ?)`,
    ).run(
      albRepeated,
      tRep,
      now,
      albRepeated,
      tRep,
      now,
      albRepeated,
      tUnavail,
      now,
      albFriend,
      tFriend,
      now,
    );
    // Album-scoped file + album_id IS NULL file + unavailable file + friend-only file
    db.prepare(
      `INSERT INTO library_media_files (track_id, album_id, source, path, size, mtime_ms, duration_ms, available, friend_library_id, created_at, updated_at)
       VALUES (?, ?, 'aurral', '/s/1.flac', 10000, 100, 180000, 1, NULL, ?, ?),
              (?, NULL, 'readonly', '/s/null.flac', 5000, 100, 180000, 1, NULL, ?, ?),
              (?, ?, 'aurral', '/s/unavail.flac', 7000, 100, 120000, 0, NULL, ?, ?),
              (?, ?, 'friend', 'friend://fr-0/1/1', 9000, 100, 200000, 1, 'fr-0', ?, ?)`,
    ).run(
      tRep,
      albRepeated,
      now,
      now,
      tRep,
      now,
      now,
      tUnavail,
      albRepeated,
      now,
      now,
      tFriend,
      albFriend,
      now,
      now,
    );
    db.prepare(
      "INSERT INTO play_events (user_id, track_id, title, artist, album, duration_ms, played_at, source, created_at) VALUES (1, 's:t1', 'reprise track', 'Repeated Link Artist', 'Double Disc Reprise', 180000, ?, 'web', ?)",
    ).run(now, now);
    syncLibraryRollups(db);

    const albumStats = db
      .prepare<
        [number],
        { track_count: number; available_track_count: number; duration_sec: number }
      >(
        "SELECT track_count, available_track_count, duration_sec FROM library_album_stats WHERE album_id = ?",
      )
      .get(albRepeated);
    expect(albumStats).toEqual({ track_count: 2, available_track_count: 1, duration_sec: 180 });

    // Both cheap and full drift checks must report clean across consecutive calls (zero rebuild loop).
    expect(verifyAndRepairLibraryRollups(db, { full: false })).toEqual({
      repaired: false,
      reason: null,
    });
    expect(verifyAndRepairLibraryRollups(db, { full: false })).toEqual({
      repaired: false,
      reason: null,
    });
    expect(verifyAndRepairLibraryRollups(db, { full: true })).toEqual({
      repaired: false,
      reason: null,
    });
    expect(verifyAndRepairLibraryRollups(db, { full: true })).toEqual({
      repaired: false,
      reason: null,
    });
  } finally {
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("incremental play_events delete and update triggers match full rebuild across edge cases", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aurral-rollup-play-trig-"));
  const db = openTestDb(path.join(dir, "plays.db"), true);
  try {
    const ins = db.prepare(
      "INSERT INTO play_events (user_id, track_id, title, artist, album, duration_ms, played_at, source, created_at) VALUES (?, ?, ?, ?, 'Alb', 200000, ?, ?, ?)",
    );
    // Insert plays with mixed case, ties on played_at, and two sources.
    const p1 = Number(ins.run(1, "t:1", "Song A", "Artist A", 1000, "web", 1000).lastInsertRowid);
    const p2 = Number(
      ins.run(1, "t:1", "song a", "artist a", 5000, "import:s1", 5000).lastInsertRowid,
    );
    const p3 = Number(
      ins.run(1, "t:1", "SONG A", "ARTIST A", 5000, "import:s1", 5000).lastInsertRowid,
    );
    const p4 = Number(
      ins.run(1, "t:1", "Song A", "Artist A", 3000, "import:s1", 3000).lastInsertRowid,
    );
    ins.run(1, "t:2", "Only Imported", "Artist B", 9000, "import:s1", 9000);
    ins.run(1, "t:2", "only imported", "artist b", 8000, "import:s1", 8000);

    const assertPlayParity = (label: string) => {
      const actual = snapshotRollups(db).play_track_title_stats;
      rebuildPlayTrackTitleStats(db);
      const expected = snapshotRollups(db).play_track_title_stats;
      expect(actual, label).toEqual(expected);
    };
    assertPlayParity("initial inserts");

    // Delete non-latest play (p4, played_at=3000 < 5000)
    db.prepare("DELETE FROM play_events WHERE id = ?").run(p4);
    assertPlayParity("delete non-latest play");

    // Delete one of two tied latest plays (p2, played_at=5000)
    db.prepare("DELETE FROM play_events WHERE id = ?").run(p2);
    assertPlayParity("delete tied latest play");

    // Update remaining latest play timestamp downward below p1 (5000 -> 500)
    db.prepare("UPDATE play_events SET played_at = 500 WHERE id = ?").run(p3);
    assertPlayParity("update latest play timestamp downward");

    // Rename p3 to a different title
    db.prepare("UPDATE play_events SET title = 'Renamed Song' WHERE id = ?").run(p3);
    assertPlayParity("rename play title");

    // Bulk delete all imported plays (leaving web play p1 intact, removing Only Imported completely)
    db.prepare("DELETE FROM play_events WHERE user_id = 1 AND source = 'import:s1'").run();
    assertPlayParity("bulk delete imported plays");

    // Delete the final remaining play
    db.prepare("DELETE FROM play_events WHERE id = ?").run(p1);
    assertPlayParity("delete last play");
    expect(
      db.prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM play_track_title_stats").get()?.c,
    ).toBe(0);
  } finally {
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
