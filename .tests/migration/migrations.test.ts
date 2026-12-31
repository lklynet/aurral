import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { createHash, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { resolve } from "node:path";
import { test, vi } from "vite-plus/test";
import { migrate, migrations, migrationStatus } from "../../backend/config/migrations.ts";
import { decryptIntegrations, encryptWithKey } from "../../backend/config/encryption.ts";
import { db as libraryDb } from "../../backend/config/db-sqlite.ts";
import {
  getLibraryAlbumsToList,
  linkLibraryAlbumTrack,
  storeLibraryAlbumTrackList,
  upsertLibraryAlbum,
  upsertLibraryArtist,
  upsertLibraryMediaFile,
  upsertLibraryTrack,
} from "../../backend/services/libraryMediaStore.ts";

const version = (db: Database.Database) => db.pragma("user_version", { simple: true });

const step = (name: string, run: (db: Database.Database) => void = () => {}) => ({ name, run });

test("each migration runs once, in order, and a later release runs only its new ones", () => {
  const db = new Database(":memory:");
  const ran: string[] = [];
  const [first, second, third] = ["first", "second", "third"].map((name) =>
    step(name, () => void ran.push(name)),
  );

  migrate(db, [first!, second!]);
  migrate(db, [first!, second!]);
  assert.deepEqual(ran, ["first", "second"]);
  assert.equal(version(db), 2);

  migrate(db, [first!, second!, third!]);
  assert.deepEqual(ran, ["first", "second", "third"]);
  assert.equal(version(db), 3);
});

test("a database that only counted its migrations runs the ones after that count", () => {
  const db = new Database(":memory:");
  db.pragma("user_version = 2");
  const ran: string[] = [];
  migrate(
    db,
    ["first", "second", "third"].map((name) => step(name, () => void ran.push(name))),
  );
  assert.deepEqual(ran, ["third"]);
});

test("a database from a preview build still gets the migrations main added in the same place", () => {
  const db = new Database(":memory:");
  const ran: string[] = [];
  const main = ["first", "from-main"].map((name) => step(name, () => void ran.push(name)));
  migrate(db, [step("first"), step("from-preview")]);

  assert.deepEqual(migrationStatus(db, main).unknown, ["from-preview"]);
  migrate(db, main);
  assert.deepEqual(ran, ["from-main"]);
});

test("an older version leaves a newer database's migrations alone", () => {
  const db = new Database(":memory:");
  const ran: string[] = [];
  const steps = ["first", "second"].map((name) => step(name, () => void ran.push(name)));
  migrate(db, steps);
  migrate(db, steps.slice(0, 1));
  assert.equal(version(db), 2);
  migrate(db, steps);
  assert.deepEqual(ran, ["first", "second"]);
});

test("a failed migration leaves the database as it was", () => {
  const db = new Database(":memory:");
  const create = step("create", (database) => database.exec("CREATE TABLE kept (id INTEGER)"));
  const add = step("add", (database) => database.exec("CREATE TABLE added (id INTEGER)"));
  migrate(db, [create]);

  assert.throws(() =>
    migrate(db, [
      create,
      add,
      step("broken", () => {
        throw new Error("broken migration");
      }),
    ]),
  );
  assert.equal(version(db), 1);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'added'").get(), undefined);
  assert.deepEqual(
    migrationStatus(db, [create, add]).pending.map((pending) => pending.name),
    ["add"],
  );
});

test("upgrading drops what only Lidarr mode read and keeps the rest", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 2));
  db.exec(`
    ALTER TABLE library_management ADD COLUMN managed_by TEXT NOT NULL DEFAULT 'aurral';
    ALTER TABLE download_jobs ADD COLUMN managed_by TEXT;
    ALTER TABLE users ADD COLUMN lidarr_root_folder_path TEXT;
    ALTER TABLE users ADD COLUMN lidarr_quality_profile_id INTEGER;
    CREATE INDEX idx_library_management_managed_by ON library_management (managed_by);
    CREATE TABLE lidarr_artist_id_map (musicbrainz_id TEXT PRIMARY KEY);
  `);
  const setting = (key: string, value: unknown) =>
    db
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)")
      .run(key, JSON.stringify(value));
  const slskd = { url: "http://slskd.test" };
  const kept = { source: "slskd", remote: "/downloads", local: "/data/downloads" };
  setting("integrations", { lidarr: { url: "http://lidarr.test", apiKey: "key" }, slskd });
  setting("rootFolderPath", "/music");
  setting("pathMappings", [kept, { source: "Lidarr", remote: "/music", local: "/data/music" }]);
  db.prepare(
    `INSERT INTO library_management (entity_kind, entity_id, managed_by, monitor_mode, created_at, updated_at)
     VALUES ('artist', 1, 'aurral', 'all', 1, 1)`,
  ).run();
  const request = db.prepare(
    `INSERT INTO aurral_history (id, kind, title, status, status_label, metadata, created_at)
     VALUES (?, 'album_requested', ?, ?, ?, ?, 1)`,
  );
  request.run(
    "searching",
    "Searching Lidarr for Third",
    "processing",
    "Searching",
    '{"albumName":"Third"}',
  );
  request.run("unnamed", "Searching Lidarr", "processing", "Searching", "not json");
  request.run("requested", "Requested Dummy", "completed", "Requested", null);

  migrate(db);

  const read = (key: string): unknown =>
    JSON.parse(
      db.prepare<[string], string>("SELECT value FROM settings WHERE key = ?").pluck().get(key) ??
        "null",
    );
  assert.deepEqual(read("integrations"), { slskd });
  assert.equal(read("rootFolderPath"), null);
  assert.deepEqual(read("pathMappings"), [kept]);
  assert.deepEqual(db.prepare("SELECT entity_id, monitor_mode FROM library_management").all(), [
    { entity_id: 1, monitor_mode: "all" },
  ]);
  const columns = (table: string) =>
    db.prepare<[string], string>("SELECT name FROM pragma_table_info(?)").pluck().all(table);
  assert.ok(!columns("library_management").includes("managed_by"));
  assert.ok(!columns("download_jobs").includes("managed_by"));
  assert.ok(!columns("users").some((column) => column.startsWith("lidarr_")));
  assert.deepEqual(
    db.prepare("SELECT id, title, status, status_label FROM aurral_history ORDER BY id").all(),
    [
      { id: "requested", title: "Requested Dummy", status: "completed", status_label: "Requested" },
      { id: "searching", title: "Requested Third", status: "completed", status_label: "Requested" },
      { id: "unnamed", title: "Requested album", status: "completed", status_label: "Requested" },
    ],
  );
});

test("upgrading fails finished downloads without a file and statuses Aurral does not read", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 6));
  const insert = db.prepare<[string, string, string | null]>(
    `INSERT INTO download_jobs (id, artist_name, track_name, owner_id, status, final_path, created_at)
     VALUES (?, 'Artist', 'Song', 'library', ?, ?, 1)`,
  );
  insert.run("kept", "done", "/library/Song.flac");
  insert.run("pending", "pending", null);
  insert.run("null-path", "done", null);
  insert.run("empty-path", "done", "");
  insert.run("unknown", "finished", "/library/Other.flac");

  migrate(db);

  assert.deepEqual(db.prepare("SELECT id, status FROM download_jobs ORDER BY id").all(), [
    { id: "empty-path", status: "failed" },
    { id: "kept", status: "done" },
    { id: "null-path", status: "failed" },
    { id: "pending", status: "pending" },
    { id: "unknown", status: "failed" },
  ]);
});

test("upgrading lets albums that failed to load try again, and keeps rate-limit waits", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 7));
  const insert = db.prepare<[string, number, number]>(
    "INSERT INTO metadata_request_state (cache_key, failure_count, retry_after, updated_at) VALUES (?, ?, ?, 1000)",
  );
  const day = 24 * 60 * 60 * 1000;
  insert.run("failed", 3, 1000 + day);
  insert.run("rate-limited", 0, 1000 + 7 * day);
  insert.run("rate-limited-after-failing", 1, 1000 + day / 2);

  migrate(db, migrations.slice(0, 8));

  assert.deepEqual(
    db.prepare("SELECT cache_key FROM metadata_request_state ORDER BY cache_key").pluck().all(),
    ["rate-limited", "rate-limited-after-failing"],
  );
});

test("upgrading keeps cached metadata for the maintainers' server and drops relay failures", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 26));
  const cache = db.prepare<[string, string]>(
    "INSERT INTO metadata_response_cache (cache_key, response, fresh_until, stale_until) VALUES (?, ?, 1, 2)",
  );
  cache.run("https://lidarrapi.brainzmash.cc/album/a:{}", "relay album");
  cache.run("https://lidarrapi.brainzmash.cc/artist/b:{}", "relay artist");
  cache.run("https://brainzmash.kell.ly/artist/b:{}", "fallback artist");
  cache.run("http://metadata.local/album/c:{}", "own server");
  db.prepare(
    "INSERT INTO metadata_request_state (cache_key, failure_count, retry_after) VALUES (?, 2, 1)",
  ).run("https://lidarrapi.brainzmash.cc/album/d:{}");

  migrate(db, migrations.slice(0, 27));

  assert.deepEqual(
    db
      .prepare(
        "SELECT cache_key, CAST(response AS TEXT) AS response FROM metadata_response_cache ORDER BY cache_key",
      )
      .all(),
    [
      { cache_key: "http://metadata.local/album/c:{}", response: "own server" },
      { cache_key: "https://brainzmash.kell.ly/album/a:{}", response: "relay album" },
      { cache_key: "https://brainzmash.kell.ly/artist/b:{}", response: "fallback artist" },
    ],
  );
  assert.equal(db.prepare("SELECT count(*) FROM metadata_request_state").pluck().get(), 0);
});

test("upgrading clears a saved BrainzMash relay address and keeps a server you set", () => {
  const upgrade = (baseUrl: string): unknown => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    migrate(db, migrations.slice(0, 27));
    db.prepare("INSERT INTO settings (key, value) VALUES ('integrations', ?)").run(
      JSON.stringify({ slskd: { apiKey: "AURRAL_ENC:secret" }, metadata: { baseUrl } }),
    );
    migrate(db);
    return JSON.parse(
      db
        .prepare<[], string>("SELECT value FROM settings WHERE key = 'integrations'")
        .pluck()
        .get() ?? "null",
    );
  };

  assert.deepEqual(upgrade("https://lidarrapi.brainzmash.cc/"), {
    slskd: { apiKey: "AURRAL_ENC:secret" },
    metadata: { baseUrl: "" },
  });
  assert.deepEqual(upgrade("http://metadata.local:5002"), {
    slskd: { apiKey: "AURRAL_ENC:secret" },
    metadata: { baseUrl: "http://metadata.local:5002" },
  });
});

test("upgrading clears BrainzMash cache rows and saved defaults when moving to data.aurral.org", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 28));
  db.prepare("INSERT INTO settings (key, value) VALUES ('integrations', ?)").run(
    JSON.stringify({ metadata: { baseUrl: "https://brainzmash.kell.ly/" } }),
  );
  const cache = db.prepare<[string, string]>(
    "INSERT INTO metadata_response_cache (cache_key, response, fresh_until, stale_until) VALUES (?, ?, 1, 2)",
  );
  cache.run("https://brainzmash.kell.ly/artist/a:{}", "old artist");
  cache.run("https://data.aurral.org/v1/artist/a:{}", "v1 artist");
  cache.run("http://metadata.local/v1/album/b:{}", "own server");
  db.prepare(
    "INSERT INTO metadata_request_state (cache_key, failure_count, retry_after) VALUES (?, 2, 1)",
  ).run("https://brainzmash.kell.ly/album/c:{}");

  migrate(db);

  assert.deepEqual(
    JSON.parse(
      db
        .prepare<[], string>("SELECT value FROM settings WHERE key = 'integrations'")
        .pluck()
        .get() ?? "null",
    ),
    { metadata: { baseUrl: "" } },
  );
  assert.deepEqual(
    db
      .prepare(
        "SELECT cache_key, CAST(response AS TEXT) AS response FROM metadata_response_cache ORDER BY cache_key",
      )
      .all(),
    [
      { cache_key: "http://metadata.local/v1/album/b:{}", response: "own server" },
      { cache_key: "https://data.aurral.org/v1/artist/a:{}", response: "v1 artist" },
    ],
  );
  assert.deepEqual(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('metadata_request_state', 'listenbrainz_release_groups', 'listenbrainz_artist_tags')",
      )
      .pluck()
      .all(),
    [],
  );
});

test("upgrading renames stored discovery sources that still say Last.fm", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 31));
  const cache = db.prepare<[string, string]>(
    "INSERT INTO discovery_cache (key, value, last_updated) VALUES (?, ?, 1)",
  );
  cache.run(
    "user:1:recommendations",
    JSON.stringify([
      { name: "Bridge", sourceTypes: ["lastfm_related"], tagSource: "lastfm_artist" },
      { name: "Kept", sourceTypes: ["library"], tagSource: "inherited" },
    ]),
  );

  migrate(db);

  assert.deepEqual(
    JSON.parse(
      db
        .prepare<[], string>(
          "SELECT value FROM discovery_cache WHERE key = 'user:1:recommendations'",
        )
        .pluck()
        .get() ?? "null",
    ),
    [
      { name: "Bridge", sourceTypes: ["similar"], tagSource: "artist" },
      { name: "Kept", sourceTypes: ["library"], tagSource: "inherited" },
    ],
  );
});

test("upgrading names a Usenet job's download by its client and its turned-down releases by album", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 8));
  const insert = db.prepare<[string, string, string, string | null, string | null]>(
    `INSERT INTO download_jobs (id, artist_name, track_name, owner_id, status, download_source,
       download_client, download_client_id, denied_remote_sources, created_at)
     VALUES (?, 'Artist', 'Song', 'library', 'downloading', ?, ?, ?, ?, 1)`,
  );
  insert.run("nzbget", "usenet", "nzbget", "42", JSON.stringify([["usenet", "Guid-A"]]));
  insert.run(
    "tidarr",
    "tidarr",
    "tidarr",
    "SABnzbd_nzo_1",
    JSON.stringify([
      ["tidarr", "123-lossless"],
      ["slskd", "user\0file"],
    ]),
  );
  insert.run("qbittorrent", "qbittorrent", "qbittorrent", "aurral-tag", null);

  migrate(db);

  assert.deepEqual(
    db
      .prepare("SELECT id, download_client, download_client_id FROM download_jobs ORDER BY id")
      .all(),
    [
      {
        id: "nzbget",
        download_client: "usenet",
        download_client_id: "nzbget:42",
      },
      {
        id: "qbittorrent",
        download_client: "qbittorrent",
        download_client_id: "aurral-tag",
      },
      {
        id: "tidarr",
        download_client: "tidarr",
        download_client_id: "tidarr:SABnzbd_nzo_1",
      },
    ],
  );
  assert.deepEqual(
    db
      .prepare(
        "SELECT source, candidate_key FROM rejected_download_sources ORDER BY source, candidate_key",
      )
      .raw()
      .all(),
    [
      ["slskd", "user\0file"],
      ["tidarr", "album:tidarr:123"],
      ["usenet", "album:guid-a"],
    ],
  );
});

test("upgrading drops settings that became fixed and keeps each user's discovery mode", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 9));
  db.exec(`
    INSERT INTO users (id, username, password_hash) VALUES (1, 'test', ''), (2, 'listener', '');
  `);
  const setting = (key: string, value: unknown) =>
    db
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)")
      .run(key, JSON.stringify(value));
  setting("integrations", {
    lastfm: { apiKey: "key", discoveryMode: "deeper", discoveryAutoRefreshHours: 24 },
    nzbget: { url: "http://nzbget.test", addPaused: true, deleteLeftovers: false },
    prowlarr: { url: "http://prowlarr.test", categories: [3010], maxResults: 10 },
  });
  setting("security", { ssoOnly: true, localNetworkBypass: { enabled: true } });
  setting("missingTrackSearch", { enabled: false, intervalDays: 3 });
  setting("reviewTimeoutHours", 0);
  setting("subsonic", { favoriteAutoKeep: false });
  setting("playlistFiles", { prefixOwnerUsername: false });

  migrate(db);

  const read = (key: string): unknown =>
    JSON.parse(
      db.prepare<[string], string>("SELECT value FROM settings WHERE key = ?").pluck().get(key) ??
        "null",
    );
  assert.deepEqual(read("integrations"), {
    nzbget: { url: "http://nzbget.test" },
    prowlarr: { url: "http://prowlarr.test" },
  });
  assert.deepEqual(read("security"), { localNetworkBypass: { enabled: true } });
  assert.equal(read("user:1:discoveryMode"), "deeper");
  assert.equal(read("user:2:discoveryMode"), "deeper");
  for (const key of ["missingTrackSearch", "reviewTimeoutHours", "subsonic", "playlistFiles"]) {
    assert.equal(read(key), null, key);
  }
});

test("upgrading drops obsolete settings and refresh jobs while keeping other integrations", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 10));
  const insert = db.prepare<[string, string]>("INSERT INTO settings (key, value) VALUES (?, ?)");
  insert.run("quality", "standard");
  insert.run("releaseTypes", JSON.stringify(["Album"]));
  insert.run("queueCleaner", "{}");
  insert.run(
    "integrations",
    JSON.stringify({
      news: { enabled: true, feeds: [] },
      musicbrainz: { email: "old@example.com" },
      soulseek: { username: "old", password: "old" },
      lastfm: { apiKey: "key", discoveryPeriod: "none" },
      ticketmaster: { apiKey: "key", localDiscoveryIncludeTrending: false },
      metadata: { provider: "brainzmash", baseUrl: "https://meta.example", userAgentSuffix: "x" },
    }),
  );
  insert.run("inbox", JSON.stringify({ enabled: false, releases: true, news: true }));
  insert.run("inboxRefresh:12", "{}");
  insert.run("news:refreshState", "{}");
  db.exec(`
    INSERT INTO jobs(queue,kind,payload,state,run_at,max_attempts,created_at)
      VALUES ('system-task-maintenance','news-refresh','{}','pending',0,1,0),
             ('system-task-inbox','inbox-refresh','{}','running',0,1,0);
    INSERT INTO job_schedules(name,queue,kind,payload,interval_ms,next_run_at,priority,max_attempts)
      VALUES ('inbox-refresh','system-task-inbox','inbox-refresh','{}',10,0,0,1),
             ('charts','system-task-maintenance','trending-charts-refresh','{}',10,0,0,1);
  `);

  migrate(db);

  const setting = (key: string) =>
    db.prepare<[string], string>("SELECT value FROM settings WHERE key = ?").pluck().get(key);
  assert.deepEqual(db.prepare("SELECT kind FROM jobs").all(), []);
  assert.deepEqual(db.prepare("SELECT name FROM job_schedules").pluck().all(), ["charts"]);
  for (const key of [
    "quality",
    "releaseTypes",
    "queueCleaner",
    "inbox",
    "inboxRefresh:12",
    "news:refreshState",
  ]) {
    assert.equal(setting(key), undefined);
  }
  assert.deepEqual(JSON.parse(setting("integrations") ?? ""), {
    metadata: { baseUrl: "https://meta.example" },
  });
});

test("upgrading turns a Gotify setup into a webhook that still reads its token", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 11));
  const key = randomBytes(32);
  const hook = { url: "http://ntfy.test", headers: [], events: ["notifyFlowDone"] };
  db.prepare("INSERT INTO settings (key, value) VALUES ('integrations', ?)").run(
    JSON.stringify({
      gotify: {
        url: "http://gotify.test/ ",
        token: encryptWithKey("gotify-token", key),
        notifyRequestMade: true,
        notifyFlowDone: false,
        notifyTrackAdded: true,
      },
      webhooks: [hook],
    }),
  );

  migrate(db);

  const stored = db
    .prepare<[], string>("SELECT value FROM settings WHERE key = 'integrations'")
    .pluck()
    .get();
  assert.doesNotMatch(stored ?? "", /gotify-token/);
  assert.deepEqual(decryptIntegrations(JSON.parse(stored ?? ""), key), {
    webhooks: [
      hook,
      {
        url: "http://gotify.test/message",
        headers: [{ key: "X-Gotify-Key", value: "gotify-token" }],
        body: '{"title":"$title","message":"$message","priority":5}',
        events: ["notifyRequestMade", "notifyTrackAdded"],
      },
    ],
  });
});

test("upgrading gives ownerless playlists and flows to the first admin and turns Blends on", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 15));
  db.exec(`
    INSERT INTO users (id, username, password_hash, role) VALUES
      (1, 'listener', 'hash', 'user'), (2, 'lee', 'hash', 'admin'), (3, 'ada', 'hash', 'admin');
  `);
  const store = db.prepare<[string, string]>("INSERT INTO settings (key, value) VALUES (?, ?)");
  store.run("staticPlaylists", JSON.stringify([{ id: "old" }, { id: "mine", ownerUserId: 1 }]));
  store.run("flows", JSON.stringify([{ id: "flow", ownerUserId: null }]));

  migrate(db);

  assert.deepEqual(
    db.prepare("SELECT owner_user_id FROM playlists ORDER BY position").pluck().all(),
    [2, 1],
  );
  assert.deepEqual(
    db.prepare("SELECT owner_user_id FROM flows ORDER BY position").pluck().all(),
    [2],
  );
  assert.deepEqual(db.prepare("SELECT DISTINCT blend FROM users").pluck().all(), [1]);
});

test("upgrading restores track credits from stored ARTISTS tags", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 21));
  db.prepare("INSERT INTO settings (key, value) VALUES ('librarySearchIndexVersion', '3')").run();
  const insert = db.prepare<[string, string, string, string]>(
    `INSERT INTO library_tracks
       (identity_key, title, artist_name, metadata_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, 10, 20)`,
  );
  insert.run(
    "missing-guest",
    "Missing Guest",
    "PinkPantheress",
    JSON.stringify({
      tags: {
        artist: "PinkPantheress",
        albumartist: "PinkPantheress",
        artists: ["PinkPantheress", "Anitta"],
      },
    }),
  );
  insert.run(
    "full-credit",
    "Full Credit",
    "PinkPantheress with Anitta",
    JSON.stringify({
      tags: {
        artist: "PinkPantheress with Anitta",
        albumartist: "PinkPantheress",
        artists: ["PinkPantheress", "Anitta"],
      },
    }),
  );
  insert.run(
    "corrected",
    "Corrected",
    "Manual credit",
    JSON.stringify({
      tags: {
        artist: "PinkPantheress",
        albumartist: "PinkPantheress",
        artists: ["PinkPantheress", "Anitta"],
      },
    }),
  );
  insert.run(
    "already-restored",
    "Already Restored",
    "PinkPantheress, Anitta",
    JSON.stringify({
      tags: {
        artist: "PinkPantheress",
        albumartist: "PinkPantheress",
        artists: ["PinkPantheress", "Anitta"],
      },
    }),
  );
  const insertFile = db.prepare<[number, string, string]>(
    `INSERT INTO library_media_files (track_id, source, path, artist_tag, created_at, updated_at)
     VALUES (?, 'library', ?, ?, 10, 20)`,
  );
  insertFile.run(1, "/music/missing-guest.flac", "PinkPantheress");
  insertFile.run(1, "/music/missing-guest.mp3", "PinkPantheress feat. Anitta");
  insertFile.run(3, "/music/corrected.flac", "PinkPantheress");
  insertFile.run(4, "/music/already-restored.flac", "PinkPantheress");

  migrate(db);

  assert.deepEqual(
    db
      .prepare("SELECT identity_key, artist_name, updated_at FROM library_tracks ORDER BY id")
      .all(),
    [
      { identity_key: "missing-guest", artist_name: "PinkPantheress, Anitta", updated_at: 20 },
      {
        identity_key: "full-credit",
        artist_name: "PinkPantheress with Anitta",
        updated_at: 20,
      },
      { identity_key: "corrected", artist_name: "Manual credit", updated_at: 20 },
      { identity_key: "already-restored", artist_name: "PinkPantheress, Anitta", updated_at: 20 },
    ],
  );
  assert.deepEqual(
    db.prepare("SELECT path, artist_tag FROM library_media_files ORDER BY id").all(),
    [
      { path: "/music/missing-guest.flac", artist_tag: "PinkPantheress, Anitta" },
      { path: "/music/missing-guest.mp3", artist_tag: "PinkPantheress feat. Anitta" },
      { path: "/music/corrected.flac", artist_tag: "PinkPantheress" },
      { path: "/music/already-restored.flac", artist_tag: "PinkPantheress, Anitta" },
    ],
  );
  assert.equal(
    db.prepare("SELECT value FROM settings WHERE key = 'librarySearchIndexVersion'").get(),
    undefined,
  );
});

test("upgrading drops what only Last.fm read and keeps the rest", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 23));
  db.exec(`
    ALTER TABLE users ADD COLUMN lastfm_username TEXT;
    CREATE TABLE lastfm_link_states (token_hash TEXT PRIMARY KEY);
    INSERT INTO users (id, username, password_hash) VALUES (1, 'lee', 'hash'), (2, 'ada', 'hash');
    INSERT INTO listen_history_sources (user_id, provider, account) VALUES
      (1, 'lastfm', 'lee'), (1, 'listenbrainz', 'lee');
  `);
  const store = db.prepare<[string, string]>("INSERT INTO settings (key, value) VALUES (?, ?)");
  const slskd = { url: "http://slskd.test" };
  const listenbrainz = { token: "sealed", displayName: "lee" };
  store.run("integrations", JSON.stringify({ lastfm: { apiKey: "key" }, slskd }));
  store.run(
    "scrobbleConnections",
    JSON.stringify({ 1: { lastfm: { token: "sealed" }, listenbrainz }, 2: { lastfm: {} } }),
  );
  store.run("lastfmRejectedKey", JSON.stringify("fingerprint"));
  const job = db.prepare<[string, string, string, string]>(
    "INSERT INTO jobs (queue, kind, payload, state, run_at, max_attempts, created_at) VALUES (?, ?, ?, ?, 0, 1, 0)",
  );
  job.run("play-events", "play-events", JSON.stringify({ provider: "lastfm" }), "pending");
  job.run("play-events", "play-events", JSON.stringify({ provider: "lastfm" }), "running");
  job.run("play-events", "play-events", JSON.stringify({ provider: "listenbrainz" }), "pending");
  job.run("maintenance", "lastfm-key-check", "{}", "pending");
  job.run("maintenance", "lastfm-key-check", "{}", "done");

  migrate(db);

  const read = (key: string): unknown =>
    JSON.parse(
      db.prepare<[string], string>("SELECT value FROM settings WHERE key = ?").pluck().get(key) ??
        "null",
    );
  assert.deepEqual(read("integrations"), { slskd });
  assert.deepEqual(read("scrobbleConnections"), { 1: { listenbrainz } });
  assert.equal(read("lastfmRejectedKey"), null);
  assert.deepEqual(db.prepare("SELECT provider FROM listen_history_sources").pluck().all(), [
    "listenbrainz",
  ]);
  assert.deepEqual(db.prepare("SELECT kind, state, payload FROM jobs ORDER BY id").all(), [
    { kind: "play-events", state: "pending", payload: '{"provider":"listenbrainz"}' },
    { kind: "lastfm-key-check", state: "done", payload: "{}" },
  ]);
  const columns = db.prepare("SELECT name FROM pragma_table_info('users')").pluck().all();
  assert.ok(!columns.includes("lastfm_username"));
  assert.equal(
    db.prepare("SELECT 1 FROM sqlite_master WHERE name LIKE 'lastfm%'").get(),
    undefined,
  );
});

test("upgrading stops treating an album's release group as its release", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 32));
  db.exec(`
    INSERT INTO library_artists (id, identity_key, name, created_at, updated_at)
      VALUES (1, 'artist', 'Artist', 0, 0);
    INSERT INTO library_albums (id, identity_key, mbid, release_group_mbid, artist_id, title, created_at, updated_at)
      VALUES (1, 'added', 'group-a', 'group-a', 1, 'Added', 0, 0),
        (2, 'scanned', 'release-b', 'group-b', 1, 'Scanned', 0, 0),
        (3, 'release-only', 'release-c', NULL, 1, 'Release Only', 0, 0);
  `);

  migrate(db);

  assert.deepEqual(
    db.prepare("SELECT id, mbid, release_group_mbid FROM library_albums ORDER BY id").raw().all(),
    [
      [1, null, "group-a"],
      [2, "release-b", "group-b"],
      [3, "release-c", null],
    ],
  );
});

test("upgrading marks the files whose album or track tags named a release", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 35));
  db.exec(`
    INSERT INTO library_artists (id, identity_key, name, created_at, updated_at)
      VALUES (1, 'artist', 'Artist', 0, 0);
    INSERT INTO library_albums (id, identity_key, artist_id, title, metadata_json, created_at, updated_at)
      VALUES (1, 'tagged', 1, 'Tagged', '{"tags":{"musicbrainz_albumid":"release-a"}}', 0, 0),
        (2, 'untagged', 1, 'Untagged', '{"tags":{}}', 0, 0);
    INSERT INTO library_tracks (id, identity_key, title, metadata_json, created_at, updated_at)
      VALUES (1, 'group', 'Group', '{"tags":{"musicbrainz_releasegroupid":"group-a"}}', 0, 0),
        (2, 'release', 'Release', '{"tags":{"musicbrainz_albumid":"release-b"}}', 0, 0),
        (3, 'untagged', 'Untagged', '{"tags":{"title":"Untagged"}}', 0, 0),
        (4, 'shared', 'Shared', '{"tags":{"musicbrainz_albumid":"release-a"}}', 0, 0),
        (5, 'unfiled', 'Unfiled', '{"tags":{"title":"Unfiled"}}', 0, 0);
    INSERT INTO library_album_tracks (album_id, track_id, created_at)
      VALUES (2, 1, 0), (1, 3, 0), (1, 4, 0), (2, 4, 0), (1, 5, 0);
    INSERT INTO library_media_files (track_id, album_id, source, path, created_at, updated_at)
      VALUES (1, 2, 'aurral', '/1.flac', 0, 0), (2, NULL, 'aurral', '/2.flac', 0, 0),
        (3, 1, 'aurral', '/3.flac', 0, 0), (4, 1, 'aurral', '/4a.flac', 0, 0),
        (4, 2, 'aurral', '/4b.flac', 0, 0), (5, NULL, 'aurral', '/5.flac', 0, 0);
  `);

  migrate(db);

  assert.deepEqual(
    db.prepare("SELECT path, release_tagged FROM library_media_files ORDER BY path").raw().all(),
    [
      ["/1.flac", 1],
      ["/2.flac", 1],
      ["/3.flac", 1],
      ["/4a.flac", 1],
      ["/4b.flac", 0],
      ["/5.flac", 1],
    ],
  );
});

test("upgrading keeps the track lists stored for an album's release and files", () => {
  const artist = upsertLibraryArtist({ identityKey: "artist:kept-list", name: "Kept List" });
  const albums = ["kept-group", "kept-release"].map((name, index) => {
    const album = upsertLibraryAlbum({
      identityKey: `release-group:${name}`,
      mbid: index === 0 ? name : `${name}-edition`,
      releaseGroupMbid: name,
      artistId: artist.id,
      title: name,
    });
    const track = upsertLibraryTrack({ identityKey: `track:${name}`, title: "Song" });
    linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
    const path = `/music/Kept List/${name}/01 Song.flac`;
    upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "aurral",
      path,
      mtimeMs: 1,
    });
    const basis = createHash("sha1")
      .update(JSON.stringify([album.mbid, [[path, 1]]]))
      .digest("hex");
    storeLibraryAlbumTrackList(album.id, { release: null, basis });
    return album.id;
  });

  for (const step of migrations.slice(32)) step.run(libraryDb);

  assert.equal(
    libraryDb.prepare("SELECT mbid FROM library_albums WHERE id = ?").pluck().get(albums[0]),
    null,
  );
  assert.deepEqual(
    getLibraryAlbumsToList().filter((album) => albums.includes(album.id)),
    [],
  );
});

test("upgrading marks every album once, and a changed file marks its album again", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 61));
  db.exec(`
    INSERT INTO library_artists (id, identity_key, name, created_at, updated_at)
      VALUES (1, 'artist', 'Artist', 0, 0);
    INSERT INTO library_albums (id, identity_key, artist_id, title, created_at, updated_at)
      VALUES (1, 'one', 1, 'One', 0, 0), (2, 'two', 1, 'Two', 0, 0);
    INSERT INTO library_tracks (id, identity_key, title, created_at, updated_at)
      VALUES (1, 'song-one', 'Song One', 0, 0), (2, 'song-two', 'Song Two', 0, 0);
    INSERT INTO library_album_tracks (album_id, track_id, created_at) VALUES (1, 1, 0), (2, 2, 0);
    INSERT INTO library_media_files (id, track_id, album_id, source, path, mtime_ms, created_at, updated_at)
      VALUES (1, 1, 1, 'aurral', '/1.flac', 1, 0, 0), (2, 2, 2, 'aurral', '/2.flac', 1, 0, 0);
  `);
  const marks = () =>
    db
      .prepare<[], { album_id: number; version: number }>(
        "SELECT album_id, version FROM library_albums_changed ORDER BY album_id",
      )
      .all();

  migrate(db);
  assert.deepEqual(
    marks().map((mark) => mark.album_id),
    [1, 2],
  );

  db.exec("DELETE FROM library_albums_changed");
  db.exec("UPDATE library_media_files SET mtime_ms = 1, updated_at = 9 WHERE id = 1");
  assert.deepEqual(marks(), []);
  db.exec("UPDATE library_media_files SET mtime_ms = 2 WHERE id = 1");
  const [first, ...others] = marks();
  assert.equal(first?.album_id, 1);
  assert.deepEqual(others, []);
  db.exec("UPDATE library_media_files SET mtime_ms = 3 WHERE id = 1");
  const [second] = marks();
  assert.equal(second?.album_id, 1);
  assert.equal(Number(second?.version) > Number(first?.version), true);
  db.close();
});

test("upgrading keeps only the first of several NUL-separated album artist values", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 37));
  db.prepare("INSERT INTO settings (key, value) VALUES ('librarySearchIndexVersion', '3')").run();
  db.prepare(
    `INSERT INTO library_artists (identity_key, name, created_at, updated_at)
     VALUES ('name:artist:proxy', ?, 1, 1), ('name:artist:ac dc', 'AC/DC', 1, 1)`,
  ).run("Proxy\0﻿\0﻿");
  db.prepare(
    `INSERT INTO library_albums (identity_key, artist_id, title, album_artist, created_at, updated_at)
     VALUES ('name:album:bubble', 1, 'Bubble Bite EP', ?, 1, 1)`,
  ).run("Proxy\0﻿\0﻿");
  db.prepare(
    `INSERT INTO download_jobs (id, artist_name, track_name, owner_id, status, created_at)
     VALUES ('job', ?, 'Bubble', 'library', 'failed', 1)`,
  ).run("Proxy\0﻿\0﻿");

  migrate(db);

  assert.deepEqual(db.prepare("SELECT name FROM library_artists ORDER BY id").pluck().all(), [
    "Proxy",
    "AC/DC",
  ]);
  assert.equal(db.prepare("SELECT album_artist FROM library_albums").pluck().get(), "Proxy");
  assert.equal(db.prepare("SELECT artist_name FROM download_jobs").pluck().get(), "Proxy");
  assert.equal(
    db.prepare("SELECT value FROM settings WHERE key = 'librarySearchIndexVersion'").get(),
    undefined,
  );
});

test("upgrading stores day-first album release dates year first", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 38));
  db.prepare(
    `INSERT INTO library_artists (identity_key, name, created_at, updated_at)
     VALUES ('name:artist:a', 'A', 1, 1)`,
  ).run();
  const insert = db.prepare<[string, string, string]>(
    `INSERT INTO library_albums (identity_key, artist_id, title, release_date, created_at, updated_at)
     VALUES (?, 1, ?, ?, 1, 1)`,
  );
  for (const [key, date] of [
    ["day-first", "25/03/2022"],
    ["ambiguous", "05/04/2022"],
    ["iso", "2022-03-25"],
    ["unknown", "Unknown"],
  ] as const) {
    insert.run(key, key, date);
  }

  migrate(db);

  assert.deepEqual(
    db.prepare("SELECT release_date FROM library_albums ORDER BY id").pluck().all(),
    ["2022-03-25", "2022", "2022-03-25", "Unknown"],
  );
});

test("upgrading names the Various Artists artist Various Artists again", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 39));
  db.prepare("INSERT INTO settings (key, value) VALUES ('librarySearchIndexVersion', '3')").run();
  db.prepare(
    `INSERT INTO library_artists (identity_key, mbid, name, created_at, updated_at)
     VALUES ('mbid:89ad4ac3-39f7-470e-963a-56509c546377', '89ad4ac3-39f7-470e-963a-56509c546377', 'Shygirl', 1, 1),
       ('name:artist:shygirl', NULL, 'Shygirl', 1, 1)`,
  ).run();

  migrate(db);

  assert.deepEqual(db.prepare("SELECT name FROM library_artists ORDER BY id").pluck().all(), [
    "Various Artists",
    "Shygirl",
  ]);
  assert.equal(
    db.prepare("SELECT value FROM settings WHERE key = 'librarySearchIndexVersion'").get(),
    undefined,
  );
});

test("upgrading finishes album deletes that left an album behind for sharing songs", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 40));
  db.prepare("INSERT INTO settings (key, value) VALUES ('librarySearchIndexVersion', '3')").run();
  const requested = JSON.stringify({ librarySource: "aurral", monitored: true });
  const scanned = JSON.stringify({ tags: { album: "Scanned" } });
  db.exec(`
    INSERT INTO library_artists (id, identity_key, name, created_at, updated_at)
      VALUES (1, 'artist:kept', 'Kept', 0, 0), (2, 'artist:deleted', 'Deleted', 0, 0);
  `);
  const album = db.prepare(
    `INSERT INTO library_albums (id, identity_key, release_group_mbid, artist_id, title, metadata_json, created_at, updated_at)
     VALUES (?, 'release-group:' || ?, ?, ?, ?, ?, 0, 0)`,
  );
  const exclude = db.prepare(
    `INSERT INTO library_monitoring_exclusions (kind, exclusion_key, mbid, title, normalized_title, created_at)
     VALUES ('album', ?, ?, ?, ?, 0)`,
  );
  for (const [id, mbid, artistId, metadata, excluded] of [
    [1, "kept", 1, requested, false],
    [2, "deleted", 2, requested, true],
    [3, "interrupted-add", 1, requested, false],
    [4, "waiting", 1, requested, true],
    [5, "unmonitored", 1, requested, true],
    [6, "scanned", 1, scanned, true],
    [7, "claimed", 1, requested, true],
    [8, "own-file", 1, requested, true],
    [9, "loose-file", 1, requested, true],
  ] as const) {
    album.run(id, mbid, mbid, artistId, mbid, metadata);
    if (excluded) exclude.run(mbid, mbid, mbid, mbid);
  }
  db.exec(`
    INSERT INTO library_management (entity_kind, entity_id, monitor_mode, created_at, updated_at)
      VALUES ('artist', 1, 'none', 0, 0), ('album', 1, 'monitored', 0, 0),
        ('album', 4, 'monitored', 0, 0), ('album', 5, 'unmonitored', 0, 0),
        ('album', 7, NULL, 0, 0);
    INSERT INTO library_tracks (id, identity_key, title, created_at, updated_at)
      VALUES (1, 'track:shared', 'Shared', 0, 0), (2, 'track:deleted', 'Deleted', 0, 0),
        (3, 'track:waiting', 'Waiting', 0, 0), (4, 'track:own', 'Own', 0, 0),
        (5, 'track:loose', 'Loose', 0, 0);
    INSERT INTO library_album_tracks (album_id, track_id, created_at)
      VALUES (1, 1, 0), (2, 1, 0), (2, 2, 0), (3, 1, 0), (4, 3, 0), (5, 3, 0), (6, 3, 0),
        (7, 3, 0), (8, 4, 0), (9, 5, 0);
    INSERT INTO library_media_files (track_id, album_id, source, path, available, created_at, updated_at)
      VALUES (1, 1, 'aurral', '/kept/shared.flac', 1, 0, 0),
        (2, 2, 'aurral', '/deleted/deleted.flac', 0, 0, 0),
        (4, 8, 'readonly', '/readonly/own.flac', 1, 0, 0),
        (5, NULL, 'aurral', '/loose.flac', 1, 0, 0);
  `);
  const kept = () => ({
    links: db
      .prepare(
        "SELECT album_id, track_id, disc_number, track_number, monitored, created_at FROM library_album_tracks WHERE album_id = 1",
      )
      .all(),
    track: db.prepare("SELECT * FROM library_tracks WHERE id = 1").get(),
    file: db
      .prepare(
        "SELECT id, track_id, album_id, source, path, format, size, mtime_ms, duration_ms, quality_json, available, last_seen_scan_id, artist_tag, created_at, updated_at FROM library_media_files WHERE track_id = 1",
      )
      .all(),
  });
  const before = kept();

  migrate(db);

  assert.deepEqual(
    db.prepare("SELECT id FROM library_albums ORDER BY id").pluck().all(),
    [1, 3, 4, 5, 6, 7, 8, 9],
  );
  assert.deepEqual(kept(), before);
  assert.deepEqual(
    db.prepare("SELECT id FROM library_tracks ORDER BY id").pluck().all(),
    [1, 3, 4, 5],
  );
  assert.deepEqual(db.prepare("SELECT path FROM library_media_files ORDER BY path").pluck().all(), [
    "/kept/shared.flac",
    "/loose.flac",
    "/readonly/own.flac",
  ]);
  assert.deepEqual(db.prepare("SELECT id FROM library_artists").pluck().all(), [1]);
  assert.equal(
    db.prepare("SELECT value FROM settings WHERE key = 'librarySearchIndexVersion'").get(),
    undefined,
  );
});

test("upgrading adds the index that lists a queue's active jobs", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 60));
  db.exec("DROP INDEX IF EXISTS jobs_active_by_queue");

  migrate(db);

  const indexes = db
    .prepare<[], { name: string }>("SELECT name FROM pragma_index_list('jobs')")
    .all();
  assert.ok(indexes.some((index) => index.name === "jobs_active_by_queue"));
});

test("upgrading keeps old downloads findable by their playlist and their file", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 42));
  const insert = db.prepare(
    `INSERT INTO download_jobs (id, artist_name, track_name, owner_id, owner_type, status, final_path, created_at)
     VALUES (?, 'Artist', 'Track', ?, ?, ?, ?, 0)`,
  );
  insert.run("unowned", "mix", null, "pending", null);
  insert.run("blank", "mix", "", "pending", "");
  insert.run("respelled", "mix", "mix", "done", "/music/disc/../song.flac");
  insert.run("relative", "mix", "mix", "done", "music/song.flac");
  insert.run("kept", "playlist", "library", "done", "/music/song.flac");

  migrate(db);

  assert.deepEqual(
    db
      .prepare("SELECT id, owner_type, final_path, queue_rank, retry_cycle FROM download_jobs")
      .raw()
      .all(),
    [
      ["unowned", "mix", null, 0, 0],
      ["blank", "mix", "", 0, 0],
      ["respelled", "mix", "/music/song.flac", 0, 0],
      ["relative", "mix", resolve("music/song.flac"), 0, 0],
      ["kept", "library", "/music/song.flac", 0, 0],
    ],
  );
});

test("upgrading adds artist_mbid and artist_mbids_json to library_tracks and backfills them from stored tags", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(
    db,
    migrations.slice(
      0,
      migrations.findIndex((step) => step.name === "addTrackArtistMbids"),
    ),
  );
  db.exec(`
    ALTER TABLE library_tracks DROP COLUMN artist_mbid;
    ALTER TABLE library_tracks DROP COLUMN artist_mbids_json;
  `);
  const blawan = "c27d4389-390e-497c-9a41-dd446ace742c";
  const partner = "11111111-2222-4333-8444-555555555555";
  const insert = db.prepare(
    `INSERT INTO library_tracks (identity_key, title, artist_name, metadata_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, 0, 0)`,
  );
  insert.run("t1", "Bohla", "Blawan", JSON.stringify({ tags: { mbArtistId: [blawan, partner] } }));
  insert.run("t2", "Solo", "Blawan", JSON.stringify({ tags: { musicbrainz_artistid: blawan } }));
  insert.run("t3", "Untagged", "Someone", null);

  migrate(db);

  assert.deepEqual(
    db
      .prepare(
        "SELECT identity_key, artist_mbid, artist_mbids_json FROM library_tracks ORDER BY id",
      )
      .raw()
      .all(),
    [
      ["t1", blawan, JSON.stringify([blawan, partner])],
      ["t2", blawan, JSON.stringify([blawan])],
      ["t3", null, null],
    ],
  );
});

test("upgrading moves flows and static playlists out of settings and links library tracks", () => {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(
    db,
    migrations.slice(
      0,
      migrations.findIndex((step) => step.name === "storePlaylistsInTables"),
    ),
  );
  db.exec(`
    INSERT INTO library_artists (id, identity_key, name, created_at, updated_at)
      VALUES (10, 'artist:1', 'Burial', 1, 1);
    INSERT INTO library_albums (id, identity_key, artist_id, title, created_at, updated_at)
      VALUES (20, 'album:1', 10, 'Untrue', 1, 1);
    INSERT INTO library_tracks (id, identity_key, title, artist_name, created_at, updated_at)
      VALUES (30, 'track:1', 'Archangel', 'Burial', 1, 1);
    INSERT INTO library_media_files (track_id, album_id, source, path, size, available, created_at, updated_at)
      VALUES (30, 20, 'aurral', '/music/Burial/Untrue/02 Archangel.flac', 100, 1, 1, 1);
    INSERT INTO download_jobs (id, artist_name, track_name, owner_id, owner_type, status, final_path, created_at)
      VALUES ('job-1', 'Burial', 'Archangel', 'library', 'library', 'done', '/music/Burial/Untrue/02 Archangel.flac', 1);
  `);
  const store = db.prepare<[string, string]>(
    "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
  );
  store.run(
    "flows",
    JSON.stringify([{ id: "flow-1", name: "Night Drive", ownerUserId: 1, enabled: true }]),
  );
  store.run(
    "staticPlaylists",
    JSON.stringify([
      {
        id: "pl-1",
        name: "Late Night",
        ownerUserId: 1,
        memberUserIds: [2],
        tracks: [
          {
            membershipId: "m-1",
            artistName: "Burial",
            trackName: "Archangel",
            canonicalJobId: "job-1",
          },
        ],
      },
    ]),
  );

  migrate(db);

  assert.equal(
    db
      .prepare("SELECT count(*) FROM settings WHERE key IN ('flows', 'staticPlaylists')")
      .pluck()
      .get(),
    0,
  );
  assert.deepEqual(db.prepare("SELECT id, name, enabled FROM flows").raw().all(), [
    ["flow-1", "Night Drive", 1],
  ]);
  assert.deepEqual(db.prepare("SELECT playlist_id, user_id FROM playlist_members").raw().all(), [
    ["pl-1", 2],
  ]);
  assert.deepEqual(
    db
      .prepare(
        "SELECT membership_id, library_track_id, library_album_id, canonical_job_id FROM playlist_tracks",
      )
      .raw()
      .all(),
    [["m-1", 30, 20, "job-1"]],
  );

  db.prepare("DELETE FROM library_tracks WHERE id = 30").run();
  assert.deepEqual(
    db.prepare("SELECT membership_id, library_track_id FROM playlist_tracks").raw().all(),
    [["m-1", null]],
  );
});

test("upgrading moves download attempts, cancellations, and rejected sources out of legacy storage", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(
    db,
    migrations.slice(
      0,
      migrations.findIndex((step) => step.name === "simplifyDownloadJobState"),
    ),
  );
  db.exec(`
    INSERT INTO download_jobs (
      id, artist_name, track_name, track_mbid, album_mbid, owner_id, status,
      denied_remote_sources, created_at
    ) VALUES (
      'job-1', 'Burial', 'Archangel', 'rec-1', 'alb-1', 'library', 'downloading',
      '[["slskd","peer\\u0000bad.flac"],["usenet","album:guid-1"]]', 1
    );
    INSERT INTO settings (key, value) VALUES ('activeDownloadAttempt:job-1', '"attempt-42"');
    INSERT INTO download_job_cancellations (job_id, cancelled_at) VALUES ('job-1', 999);
  `);

  migrate(db);

  assert.equal(
    db
      .prepare("SELECT count(*) FROM settings WHERE key LIKE 'activeDownloadAttempt:%'")
      .pluck()
      .get(),
    0,
  );
  assert.equal(
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'download_job_cancellations'",
      )
      .get(),
    undefined,
  );
  assert.equal(
    db
      .prepare(
        "SELECT 1 FROM pragma_table_info('download_jobs') WHERE name = 'denied_remote_sources'",
      )
      .get(),
    undefined,
  );
  assert.deepEqual(
    db
      .prepare("SELECT active_attempt_id, cancelled_at FROM download_jobs WHERE id = 'job-1'")
      .get(),
    { active_attempt_id: "attempt-42", cancelled_at: 999 },
  );
  assert.deepEqual(
    db
      .prepare(
        "SELECT target_key, source, candidate_key, explicit FROM rejected_download_sources ORDER BY source",
      )
      .raw()
      .all(),
    [
      ["recording:rec-1", "slskd", "peer\0bad.flac", 0],
      ["album:alb-1", "usenet", "album:guid-1", 0],
    ],
  );
});

test("upgrading drops covers stored in Library tags and keeps everything else", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 54));
  const cover = '{"title":"Song","picture":[{"format":"image/jpeg","data":{"0":255,"1":216}}]}';
  const kept = [
    '{"tags":{"title":"Song"}}',
    '{"tags":{"title":"A picture of you"}}',
    '{"tags":"picture"',
    null,
  ];
  db.prepare(
    `INSERT INTO library_artists (id, identity_key, name, metadata_json, created_at, updated_at)
     VALUES (1, 'artist', 'Artist', ?, 0, 0)`,
  ).run(`{"tags":${cover}}`);
  db.prepare(
    `INSERT INTO library_albums (id, identity_key, artist_id, title, metadata_json, created_at, updated_at)
     VALUES (1, 'album', 1, 'Album', ?, 0, 0)`,
  ).run(`{"tags":${cover},"trackList":{"release":"r","recordings":["a"]}}`);
  const track = db.prepare<[number, string, string | null]>(
    `INSERT INTO library_tracks (id, identity_key, title, metadata_json, created_at, updated_at)
     VALUES (?, ?, 'Song', ?, 0, 0)`,
  );
  track.run(1, "track:1", `{"tags":${cover}}`);
  kept.forEach((metadata, index) => track.run(index + 2, `track:${index + 2}`, metadata));

  migrate(db);

  const stored = (table: string) =>
    db.prepare(`SELECT metadata_json FROM ${table} ORDER BY id`).pluck().all();
  assert.deepEqual(stored("library_artists"), ['{"tags":{"title":"Song"}}']);
  assert.deepEqual(stored("library_albums"), [
    '{"tags":{"title":"Song"},"trackList":{"release":"r","recordings":["a"]}}',
  ]);
  assert.deepEqual(stored("library_tracks"), ['{"tags":{"title":"Song"}}', ...kept]);
});

test("only welcome picks become favorites once and removing them survives restart", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 58));
  db.exec("INSERT INTO users (id, username, password_hash) VALUES (1,'listener','')");
  const pick = {
    artistId: "00000000-0000-4000-8000-000000000001",
    artistName: "First",
    action: "more_like_this",
    sourceContext: "onboarding",
  };
  const other = {
    ...pick,
    artistName: "Second",
    artistId: "00000000-0000-4000-8000-000000000002",
    sourceContext: "discover",
  };
  db.prepare("INSERT INTO settings(key,value) VALUES('discoveryFeedback:1',?)").run(
    JSON.stringify([pick, other]),
  );
  migrate(db);
  assert.deepEqual(db.prepare("SELECT entity_key FROM subsonic_stars").all(), [
    { entity_key: "mbid:" + pick.artistId },
  ]);
  assert.equal(
    db.prepare("SELECT value FROM settings WHERE key='discoveryFeedback:1'").pluck().get(),
    JSON.stringify([other]),
  );
  db.exec("DELETE FROM subsonic_stars");
  migrate(db);
  assert.deepEqual(db.prepare("SELECT * FROM subsonic_stars").all(), []);
  db.close();
});

test("upgrading follows completed Library moves without guessing at other copies", () => {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 58));
  db.exec(`
    INSERT INTO library_tracks (id, identity_key, title, created_at, updated_at)
      VALUES (1, 'song', 'Song', 1, 1), (2, 'other', 'Song', 1, 1);
    INSERT INTO library_file_operations (id, kind, status, options_json, created_at, updated_at)
      VALUES (1, 'ingest', 'complete', '{"mode":"move"}', 10, 20),
             (2, 'ingest', 'complete', '{"mode":"move"}', 30, 40),
             (3, 'ingest', 'complete', '{"mode":"copy"}', 30, 40),
             (4, 'ingest', 'complete', 'invalid', 30, 40);
    INSERT INTO library_file_operation_items
      (operation_id, position, source_path, target_path, status, details_json, updated_at)
      VALUES (1, 0, '/old', '/middle', 'done', NULL, 15),
             (2, 0, '/middle', '/current', 'done', NULL, 35),
             (2, 1, '/identical', '/current', 'duplicate', '{"action":"remove-duplicate"}', 35),
             (2, 2, '/kept', '/current', 'duplicate', '{"removable":true}', 35),
             (2, 3, '/failed', '/current', 'failed', NULL, 35),
             (2, 4, '/different', '/current', 'done', NULL, 35),
             (2, 5, '/offline', '/missing', 'done', NULL, 35),
             (2, 6, '/reused', '/current', 'done', NULL, 35),
             (2, 7, '/ambiguous', '/current', 'done', NULL, 35),
             (1, 1, '/ambiguous', '/other', 'done', NULL, 15),
             (2, 8, '/new-job', '/current', 'done', NULL, 35),
             (2, 9, '/broken', '/current', 'duplicate', 'invalid', 35),
             (3, 0, '/copy', '/current', 'done', NULL, 35),
             (4, 0, '/invalid', '/current', 'done', NULL, 35);
    INSERT INTO library_media_files (track_id, source, path, available, created_at, updated_at)
      SELECT CASE WHEN source_path = '/different' THEN 2 ELSE 1 END,
             'aurral', source_path, source_path = '/reused', 1,
             CASE WHEN source_path = '/reused' THEN 50 ELSE 1 END
      FROM library_file_operation_items GROUP BY source_path;
    INSERT INTO library_media_files (track_id, source, path, available, created_at, updated_at)
      VALUES (1, 'aurral', '/current', 1, 40, 40), (1, 'aurral', '/other', 1, 1, 1),
             (1, 'aurral', '/missing', 0, 1, 1), (1, 'readonly', '/old', 1, 1, 1);
    INSERT INTO download_jobs (id, artist_name, track_name, owner_id, owner_type, status, final_path, created_at)
      SELECT path, 'Artist', 'Song', 'library', 'library', 'done', path, 1
      FROM library_media_files WHERE source = 'aurral';
    UPDATE download_jobs SET completed_at = 60 WHERE id = '/new-job';
    INSERT INTO playlists (id, name, imported_at, created_at, updated_at)
      VALUES ('p', 'Imported', 1, 1, 1);
    INSERT INTO playlist_tracks (membership_id, playlist_id, position, canonical_job_id, artist_name, track_name)
      VALUES ('member', 'p', 0, '/old', 'Artist', 'Song');
  `);
  migrate(db);
  assert.equal(
    db
      .prepare(`SELECT final_path FROM playlist_tracks JOIN download_jobs ON id = canonical_job_id
    WHERE membership_id = 'member'`)
      .pluck()
      .get(),
    "/current",
  );
  assert.deepEqual(
    db
      .prepare("SELECT id FROM download_jobs WHERE final_path = '/current' ORDER BY id")
      .pluck()
      .all(),
    ["/current", "/identical", "/middle", "/old"],
  );
  assert.deepEqual(db.prepare("SELECT path FROM library_media_files ORDER BY path").pluck().all(), [
    "/ambiguous",
    "/broken",
    "/copy",
    "/current",
    "/different",
    "/failed",
    "/invalid",
    "/kept",
    "/missing",
    "/new-job",
    "/offline",
    "/old",
    "/other",
    "/reused",
  ]);
  db.close();
});

test("separate Flow, editing and sharing permissions preserve legacy users and custom defaults", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 69));
  const insert = db.prepare(
    "INSERT INTO users(username,password_hash,permissions) VALUES (?, 'hash', ?)",
  );
  const old = { accessPlaylists: true, addAlbum: false, addArtist: true, deleteTrack: true };
  insert.run("member", JSON.stringify(old));
  insert.run("legacy", null);
  db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('security',?)").run(
    JSON.stringify({ defaultPermissions: old, aurralAccounts: false }),
  );
  migrate(db);
  const expected = {
    ...old,
    accessFlows: true,
    editAlbumMetadata: false,
    editArtistMetadata: true,
    shareFiles: true,
  };
  const users = db
    .prepare<[], { permissions: string }>("SELECT permissions FROM users ORDER BY id")
    .all();
  assert.deepEqual(
    users.map((row) => JSON.parse(row.permissions)),
    [
      expected,
      {
        accessPlaylists: false,
        accessFlows: false,
        editAlbumMetadata: true,
        editArtistMetadata: true,
        shareFiles: true,
      },
    ],
  );
  const row = db
    .prepare<[], { value: string }>("SELECT value FROM settings WHERE key='security'")
    .get();
  assert.ok(row);
  assert.deepEqual(JSON.parse(row.value), { defaultPermissions: expected, aurralAccounts: false });
  db.close();
});

test("upgrading keeps radio profiles and only queues files still awaiting analysis", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const next = migrations.findIndex((step) => step.name === "storeAudioProfiles");
  migrate(db, migrations.slice(0, next));
  db.exec(`
    INSERT INTO library_tracks (id, identity_key, title, created_at, updated_at)
      VALUES (1, 'song', 'Song', 0, 0);
    INSERT INTO library_media_files (id, track_id, source, path, created_at, updated_at)
      VALUES (1, 1, 'readonly', '/1.flac', 0, 0), (2, 1, 'readonly', '/2.flac', 0, 0),
        (3, 1, 'readonly', '/3.flac', 0, 0);
    UPDATE shuffle_songs SET bpm=0 WHERE file_id=2;
  `);
  const beats = Buffer.alloc(39 * 48, 200);
  for (let i = 0; i < beats.length; i += 39) beats[i + 6] = 176;
  db.prepare("UPDATE shuffle_songs SET bpm=118, sample=1234, beats=? WHERE file_id=1").run(beats);
  db.exec(`
    INSERT INTO sound_profiles(file_id,features) VALUES (1,zeroblob(384));
    INSERT INTO sound_groups(id,title,members) VALUES ('mix','Saved','[1]');
    UPDATE sound_index SET changes=0,indexed=1;
  `);
  migrate(db);
  assert.equal(db.prepare("SELECT sample FROM audio_profiles WHERE file_id=1").pluck().get(), 1234);
  assert.equal(db.prepare("SELECT members FROM sound_groups WHERE id='mix'").pluck().get(), "[1]");
  assert.equal(db.prepare("SELECT changes FROM sound_index").pluck().get(), 0);
  assert.deepEqual(db.pragma("foreign_key_check"), []);
  const profiles = db
    .prepare<[], { bpm: number | null; features: Buffer | null }>(
      "SELECT bpm, features FROM audio_profiles ORDER BY file_id",
    )
    .all();
  assert.deepEqual(
    profiles.map((p) => p.bpm),
    [118, 0, null],
  );
  assert.equal(profiles[0]?.features?.length, 192);
  assert.equal(profiles[0]?.features?.readFloatLE(0), -24);
  assert.equal(profiles[0]?.features?.readFloatLE(24 * 4), 0);
  db.close();
});

test("smart rules can use existing cached metadata without refreshing it", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 72));
  const put = db.prepare(
    "INSERT INTO metadata_response_cache(cache_key,response,fresh_until,stale_until) VALUES (?,?,0,?)",
  );
  const response = gzipSync(JSON.stringify({ id: "artist", listeners: 123 }));
  put.run("test/v1/artist/artist:{}", response, Date.now() + 60000);
  put.run("test/v1/artist/expired:{}", response, 1);
  put.run("test/v1/artist/corrupt:{}", Buffer.from("bad"), Date.now() + 60000);
  migrate(db);
  assert.deepEqual(
    db
      .prepare(
        "SELECT json_extract(fields_json,'$.listeners') FROM metadata_response_cache WHERE fields_json IS NOT NULL",
      )
      .pluck()
      .all(),
    [123],
  );
  db.close();
});

test("upgrading leaves existing playlist tracks without a date added", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(
    db,
    migrations.slice(
      0,
      migrations.findIndex((step) => step.name === "recordPlaylistTrackAddedAt"),
    ),
  );
  db.exec(`
    INSERT INTO playlists (id, name, imported_at, created_at, updated_at)
      VALUES ('mix', 'Mix', 10, 10, 20);
    INSERT INTO playlist_tracks (membership_id, playlist_id, position, artist_name, track_name)
      VALUES ('old', 'mix', 0, 'Artist', 'Song');
  `);

  migrate(db);

  assert.deepEqual(db.prepare("SELECT membership_id, added_at FROM playlist_tracks").all(), [
    { membership_id: "old", added_at: null },
  ]);
});

test("upgraded accounts get two weeks before the first supporter prompt", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(
    db,
    migrations.slice(
      0,
      migrations.findIndex((step) => step.name === "scheduleSupporterPrompt"),
    ),
  );
  db.exec("INSERT INTO users (username, password_hash) VALUES ('listener', 'hash')");
  const now = vi.spyOn(Date, "now").mockReturnValue(1000);
  try {
    migrate(db);
    assert.equal(
      db.prepare("SELECT supporter_prompt_at FROM users").pluck().get(),
      1000 + 14 * 86400000,
    );
  } finally {
    now.mockRestore();
    db.close();
  }
});

test("upgrading a database without key scopes keeps existing keys limited to plugins", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, 83));
  db.exec(`
    ALTER TABLE plugin_dev_keys DROP COLUMN scope;
    INSERT INTO plugin_dev_keys (key_hash, hint, created_at, expires_at)
      VALUES ('existing', 'hint', 1, 2);
  `);

  migrate(db);

  assert.deepEqual(db.prepare("SELECT key_hash, scope FROM plugin_dev_keys").all(), [
    { key_hash: "existing", scope: "plugins" },
  ]);
  db.close();
});

test("upgrading clears bogus edition ownership and unwatches unrequested missing tracks on unwatched albums", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(
    db,
    migrations.slice(
      0,
      migrations.findIndex((step) => step.name === "unwatchUnrequestedAlbumMissingTracks"),
    ),
  );
  db.exec(`
    INSERT INTO library_artists (id, identity_key, name, created_at, updated_at)
      VALUES (1, 'mbid:artist-1', 'Artist', 1, 1);
    INSERT INTO library_albums (id, identity_key, release_group_mbid, artist_id, title, metadata_json, created_at, updated_at)
      VALUES
        (1, 'release-group:partial', 'partial', 1, 'Partial Edition',
          '{"monitored":false,"requestedRelease":"pseudo-1","edition":"standard","trackListComplete":true}', 1, 1),
        (2, 'release-group:owned', 'owned', 1, 'Requested Album',
          '{"librarySource":"aurral","monitored":true,"trackListComplete":true}', 1, 1),
        (3, 'release-group:unwatched-owned', 'unwatched-owned', 1, 'Unwatched Owned',
          '{"librarySource":"aurral","monitored":false,"trackListComplete":true}', 1, 1);
    INSERT INTO library_management (entity_kind, entity_id, monitor_mode, created_at, updated_at)
      VALUES
        ('album', 1, NULL, 1, 1),
        ('album', 2, 'monitored', 1, 1),
        ('album', 3, 'unmonitored', 1, 1);
    INSERT INTO library_tracks (id, identity_key, mbid, title, monitored, created_at, updated_at)
      VALUES
        (1, 'recording:rec-owned', 'rec-owned', 'Owned Song', 1, 1, 1),
        (2, 'recording:rec-unwanted', 'rec-unwanted', 'Unwanted Missing', 1, 1, 1),
        (3, 'recording:rec-requested', 'rec-requested', 'Requested Missing', 1, 1, 1),
        (4, 'recording:rec-album-missing', 'rec-album-missing', 'Album Missing', 1, 1, 1),
        (5, 'recording:rec-manual-req', 'rec-manual-req', 'Requested On Unwatched', 1, 1, 1),
        (6, 'recording:rec-unwanted-bonus', 'rec-unwanted-bonus', 'Unwanted Bonus', 1, 1, 1),
        (7, 'recording:rec-unavailable-file', 'rec-unavailable-file', 'Unavailable Media', 1, 1, 1);
    INSERT INTO library_album_tracks (album_id, track_id, disc_number, track_number, monitored, created_at)
      VALUES
        (1, 1, 1, 1, 1, 1),
        (1, 2, 1, 2, 1, 1),
        (1, 3, 1, 3, 1, 1),
        (2, 4, 1, 1, 1, 1),
        (3, 5, 1, 1, 1, 1),
        (3, 6, 1, 2, 1, 1),
        (3, 7, 1, 3, 1, 1);
    INSERT INTO library_media_files (id, track_id, album_id, source, path, available, created_at, updated_at)
      VALUES
        (1, 1, 1, 'aurral', '/music/01.flac', 1, 1, 1),
        (2, 7, 3, 'aurral', '/music/03-gone.flac', 0, 1, 1);
    INSERT INTO download_jobs (id, artist_name, track_name, album_mbid, track_mbid, owner_id, owner_type, status, cause, request_kind, request_group_id, created_at)
      VALUES
        ('job-auto-pending', 'Artist', 'Unwanted Missing', 'partial', 'rec-unwanted', 'library', 'library', 'pending', 'missing', 'album', 'grp-auto', 1),
        ('job-unlinked-edition', 'Artist', 'Removed Edition Track', 'partial', 'rec-removed-edition', 'library', 'library', 'pending', 'missing', 'album', 'grp-auto', 1),
        ('job-user-request', 'Artist', 'Requested Missing', 'partial', 'rec-requested', 'library', 'library', 'failed', 'request', 'track', 'grp-single', 1),
        ('job-watched-missing', 'Artist', 'Album Missing', 'owned', 'rec-album-missing', 'library', 'library', 'pending', 'missing', 'album', 'grp-owned', 1),
        ('job-unwatched-req', 'Artist', 'Requested On Unwatched', 'unwatched-owned', 'rec-manual-req', 'library', 'library', 'pending', 'request', 'track', 'grp-req', 1),
        ('job-unwatched-bonus', 'Artist', 'Unwanted Bonus', 'unwatched-owned', 'rec-unwanted-bonus', 'library', 'library', 'pending', 'missing', 'album', 'grp-bonus', 1);
  `);

  migrate(db);

  const partialMeta = JSON.parse(
    String(db.prepare("SELECT metadata_json FROM library_albums WHERE id = 1").pluck().get()),
  ) as Record<string, unknown>;
  assert.equal("trackListComplete" in partialMeta, false);
  assert.equal(partialMeta.requestedRelease, "pseudo-1");
  assert.equal(partialMeta.edition, "standard");

  for (const id of [2, 3]) {
    const ownedMeta = JSON.parse(
      String(db.prepare("SELECT metadata_json FROM library_albums WHERE id = ?").pluck().get(id)),
    ) as Record<string, unknown>;
    assert.equal(ownedMeta.trackListComplete, true);
  }

  assert.deepEqual(
    db
      .prepare(
        "SELECT album_id, track_id, monitored FROM library_album_tracks ORDER BY album_id, track_id",
      )
      .all(),
    [
      { album_id: 1, track_id: 1, monitored: 1 },
      { album_id: 1, track_id: 2, monitored: 0 },
      { album_id: 1, track_id: 3, monitored: 1 },
      { album_id: 2, track_id: 4, monitored: 1 },
      { album_id: 3, track_id: 5, monitored: 1 },
      { album_id: 3, track_id: 6, monitored: 0 },
      { album_id: 3, track_id: 7, monitored: 0 },
    ],
  );
  assert.deepEqual(
    db.prepare("SELECT id, status, request_group_id FROM download_jobs ORDER BY id").all(),
    [
      { id: "job-unwatched-req", status: "pending", request_group_id: "grp-req" },
      { id: "job-user-request", status: "failed", request_group_id: null },
      { id: "job-watched-missing", status: "pending", request_group_id: "grp-owned" },
    ],
  );
  db.close();
});

const withLibraryFolderEnv = (env: Record<string, string>, run: () => void) => {
  const names = ["LIBRARY_FOLDER", "PLAYLIST_FOLDER", "WEEKLY_FLOW_FOLDER", "DOWNLOAD_FOLDER"];
  for (const name of names) vi.stubEnv(name, env[name]);
  try {
    run();
  } finally {
    vi.unstubAllEnvs();
  }
};

const BEFORE_36 = migrations.findIndex((step) => step.name === "keepAlbumOwnershipInManagement");

test("albums keep their owner and monitoring when only the management rows say so (#2104)", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, BEFORE_36));
  db.prepare(
    `INSERT INTO library_artists (id, identity_key, name, created_at, updated_at)
     VALUES (1, 'artist', 'Artist', 1, 1)`,
  ).run();
  const cases: [metadata: object | null, mode: string | null | undefined, expected: unknown][] = [
    [{ librarySource: "aurral", monitored: true }, "monitored", "monitored"],
    [{ librarySource: "aurral", monitored: true }, null, "monitored"],
    [{ librarySource: "aurral", monitored: true }, "none", "monitored"],
    [{ librarySource: "aurral", monitored: true }, "unmonitored", "unmonitored"],
    [{ librarySource: "aurral", monitored: false }, "monitored", "none"],
    [{ librarySource: "aurral", monitored: false }, "unmonitored", "unmonitored"],
    [{ librarySource: "aurral", monitored: true }, undefined, "none"],
    [{ trackListComplete: true }, null, "none"],
    [{ monitored: false }, null, null],
    [{}, undefined, undefined],
    [null, null, null],
  ];
  for (const [index, [metadata, mode]] of cases.entries()) {
    db.prepare(
      `INSERT INTO library_albums (id, identity_key, artist_id, title, metadata_json, created_at, updated_at)
       VALUES (?, ?, 1, 'Album', ?, 1, 1)`,
    ).run(index + 1, `album-${index}`, metadata && JSON.stringify(metadata));
    if (mode === undefined) continue;
    db.prepare(
      `INSERT INTO library_management (entity_kind, entity_id, monitor_mode, created_at, updated_at)
       VALUES ('album', ?, ?, 1, 1)`,
    ).run(index + 1, mode);
  }

  migrate(db);

  const modeOf = db
    .prepare<[number], string | null>(
      "SELECT monitor_mode FROM library_management WHERE entity_kind = 'album' AND entity_id = ?",
    )
    .pluck();
  assert.deepEqual(
    cases.map((_, index) => modeOf.get(index + 1)),
    cases.map(([, , expected]) => expected),
  );
  db.close();
});

test("an install that names its Library folder the old way keeps it in Settings (#2104)", () => {
  const folderAfter = (env: Record<string, string>, stored?: string) => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    migrate(db, migrations.slice(0, BEFORE_36));
    if (stored !== undefined)
      db.prepare("INSERT INTO settings (key, value) VALUES ('downloadFolderPath', ?)").run(stored);
    withLibraryFolderEnv(env, () => migrate(db));
    const folder = db
      .prepare("SELECT value FROM settings WHERE key = 'downloadFolderPath'")
      .pluck()
      .get();
    db.close();
    return folder;
  };
  assert.equal(folderAfter({ DOWNLOAD_FOLDER: "/old/music" }), resolve("/old/music"));
  assert.equal(
    folderAfter({ DOWNLOAD_FOLDER: "/old/music", PLAYLIST_FOLDER: "/old/playlists" }),
    resolve("/old/playlists"),
  );
  assert.equal(folderAfter({ DOWNLOAD_FOLDER: "/old/music" }, "/chosen"), "/chosen");
  assert.equal(
    folderAfter({ LIBRARY_FOLDER: "/library", DOWNLOAD_FOLDER: "/old/music" }),
    undefined,
  );
  assert.equal(folderAfter({}), undefined);
});

test("what 3.0 kept from old media servers and Lidarr is forgotten (#2104)", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migrate(db, migrations.slice(0, BEFORE_36));
  const set = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)");
  const slskd = { url: "http://slskd.test" };
  set.run(
    "integrations",
    JSON.stringify({ slskd, navidrome: { url: "a" }, plex: { token: "b" }, jellyfin: {} }),
  );
  set.run("lidarrConversion", JSON.stringify({ connection: { apiKey: "key" } }));
  set.run("plexConnections", "{}");
  migrate(db);
  assert.deepEqual(
    db
      .prepare(
        "SELECT key, value FROM settings WHERE key IN ('integrations', 'lidarrConversion', 'plexConnections')",
      )
      .all(),
    [{ key: "integrations", value: JSON.stringify({ slskd }) }],
  );
  db.close();
});
