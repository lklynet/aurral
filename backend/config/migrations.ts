import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import path from "node:path";
import { createAurral3Schema } from "./aurral-3-schema.ts";
import { NOTIFICATION_EVENTS } from "../../lib/notificationEvents.ts";
import { isRecord } from "../../lib/isRecord.ts";
import {
  artistMbidsFromTag,
  tagValues,
  trackArtistCreditFromTags,
  VARIOUS_ARTISTS_MBID,
} from "../../lib/artistCredit.ts";
import { yearFirstReleaseDate } from "../../lib/releaseDate.ts";
import type { LibraryAlbumsRow, LibraryTracksRow, SettingsRow, UsersRow } from "../db/rows.ts";

type Migration = (db: Database.Database) => void;

const indexFinishedDownloadNames: Migration = (db) =>
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_download_jobs_done_name
      ON download_jobs(lower(trim(coalesce(track_name, ''))))
      WHERE status = 'done' AND final_path IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_download_jobs_done_unicode_name
      ON download_jobs(id)
      WHERE status = 'done' AND final_path IS NOT NULL AND (track_name GLOB '*[^ -~]*' OR length(track_name) <> length(CAST(track_name AS BLOB)));
  `);

// Aurral runs every Library, so nothing reads who managed an artist, an album,
// or a download, and Lidarr's settings, IDs, and open requests have no reader.
const dropLidarrMode: Migration = (db) => {
  db.exec("DROP INDEX IF EXISTS idx_library_management_managed_by");
  const hasColumn = db.prepare<[string, string]>(
    "SELECT 1 FROM pragma_table_info(?) WHERE name = ?",
  );
  for (const [table, column] of [
    ["library_management", "managed_by"],
    ["download_jobs", "managed_by"],
    ["users", "lidarr_root_folder_path"],
    ["users", "lidarr_quality_profile_id"],
  ] as const) {
    if (hasColumn.get(table, column)) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }
  db.exec(`
    DROP TABLE IF EXISTS lidarr_artist_id_map;
    UPDATE settings SET value = json_remove(value, '$.lidarr')
      WHERE key = 'integrations' AND json_valid(value);
    DELETE FROM settings WHERE key = 'rootFolderPath';
    UPDATE settings SET value = (
        SELECT json_group_array(json(mapping.value)) FROM json_each(settings.value) AS mapping
        WHERE mapping.type = 'object'
          AND lower(trim(coalesce(mapping.value ->> '$.source', ''))) <> 'lidarr'
      )
      WHERE key = 'pathMappings' AND json_valid(value) AND json_type(value) = 'array';
    UPDATE aurral_history SET status = 'completed', status_label = 'Requested',
        title = 'Requested ' || coalesce(
          CASE WHEN json_valid(metadata) THEN metadata ->> '$.albumName' END, 'album')
      WHERE kind = 'album_requested' AND status = 'processing';
  `);
};

const storeListenbrainzReleaseGroups: Migration = (db) =>
  db.exec(`
    CREATE TABLE IF NOT EXISTS listenbrainz_release_groups (
      mbid TEXT PRIMARY KEY,
      first_release_date TEXT,
      dates_checked_at INTEGER,
      listen_count INTEGER,
      listener_count INTEGER,
      popularity_checked_at INTEGER
    );
  `);

const storeListenbrainzArtistTags: Migration = (db) =>
  db.exec(`
    CREATE TABLE IF NOT EXISTS listenbrainz_artist_tags (
      mbid TEXT PRIMARY KEY,
      tags_json TEXT NOT NULL,
      checked_at INTEGER NOT NULL
    );
  `);

const indexPlaysByArtist: Migration = (db) =>
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_play_events_user_artist
      ON play_events(user_id, artist COLLATE NOCASE);
  `);

// A finished download always has its file, and every status is one Aurral reads.
const failUnreadableDownloadJobs: Migration = (db) =>
  db.exec(`
    UPDATE download_jobs SET status = 'failed'
    WHERE (status = 'done' AND coalesce(final_path, '') = '')
      OR status NOT IN (
        'pending', 'downloading', 'blocked', 'done', 'failed', 'cancel_requested', 'cancelled',
        'saved'
      );
  `);

// Album fetches that failed used to wait an hour, six hours, then a day before
// trying again. Any other wait is one BrainzMash asked for, so it stays.
const clearMetadataFailureBackoff: Migration = (db) =>
  db.exec(`
    DELETE FROM metadata_request_state
    WHERE failure_count > 0 AND retry_after - updated_at IN (3600000, 21600000, 86400000);
  `);

// Usenet and Tidarr became download sources like qBittorrent: a job names
// its download with the client that holds it, and a release it turned down
// by the album identity the source lists.
const nameUsenetDownloadsBySource: Migration = (db) => {
  db.exec(`
    UPDATE download_jobs
    SET download_client_id = download_client || ':' || download_client_id,
      download_client = download_source
    WHERE download_source IN ('usenet', 'tidarr')
      AND download_client IN ('nzbget', 'sabnzbd', 'tidarr')
      AND coalesce(download_client_id, '') <> ''
      AND instr(download_client_id, ':') = 0;
  `);
  const rows = db
    .prepare<[], { id: string; denied: string }>(
      `SELECT id, denied_remote_sources AS denied FROM download_jobs
       WHERE denied_remote_sources LIKE '%"usenet"%' OR denied_remote_sources LIKE '%"tidarr"%'`,
    )
    .all();
  const update = db.prepare<[string, string]>(
    "UPDATE download_jobs SET denied_remote_sources = ? WHERE id = ?",
  );
  const identity = (guid: string) => {
    const id = guid.trim().toLowerCase();
    const album = /^(\d+)-(hires_lossless|lossless|high|low)$/.exec(id)?.[1];
    return `album:${album ? `tidarr:${album}` : id}`;
  };
  for (const { id, denied } of rows) {
    let entries: unknown;
    try {
      entries = JSON.parse(denied);
    } catch {
      continue;
    }
    if (!Array.isArray(entries)) continue;
    const renamed = entries.map((entry: unknown) =>
      Array.isArray(entry) &&
      (entry[0] === "usenet" || entry[0] === "tidarr") &&
      typeof entry[1] === "string" &&
      !entry[1].startsWith("album:")
        ? [entry[0], identity(entry[1])]
        : entry,
    );
    update.run(JSON.stringify(renamed), id);
  }
};

// These settings became fixed behavior. Each user keeps the discovery mode
// the server used.
const dropFixedSettings: Migration = (db) =>
  db.exec(`
    INSERT OR IGNORE INTO settings (key, value)
      SELECT 'user:' || users.id || ':discoveryMode', json_quote(integrations.value ->> '$.lastfm.discoveryMode')
      FROM users, settings AS integrations
      WHERE integrations.key = 'integrations' AND json_valid(integrations.value)
        AND integrations.value ->> '$.lastfm.discoveryMode' IN ('safer', 'deeper');
    UPDATE settings SET value = json_remove(value,
        '$.lastfm.discoveryMode', '$.lastfm.discoveryAutoRefreshHours',
        '$.lastfm.discoveryRecommendationsPerRefresh', '$.slskd.cleanupAfterRuns',
        '$.prowlarr.categories', '$.prowlarr.maxResults', '$.nzbget.nzbPriority',
        '$.nzbget.addPaused', '$.nzbget.deleteLeftovers', '$.sabnzbd.addPaused',
        '$.sabnzbd.deleteLeftovers')
      WHERE key = 'integrations' AND json_valid(value);
    UPDATE settings SET value = json_remove(value, '$.ssoOnly')
      WHERE key = 'security' AND json_valid(value);
    DELETE FROM settings WHERE key IN ('missingTrackSearch', 'reviewTimeoutHours', 'subsonic', 'playlistFiles');
  `);

// These settings had no reader or no way to change them. A turned-off Inbox
// keeps every item off, which is how Inbox is turned off now.
const dropUnusedSettings: Migration = (db) =>
  db.exec(`
    DELETE FROM settings WHERE key IN ('quality', 'releaseTypes', 'queueCleaner');
    UPDATE settings SET value = json_remove(value,
        '$.lastfm.discoveryPeriod',
        '$.ticketmaster.localDiscoveryIncludeRecommendations',
        '$.ticketmaster.localDiscoveryIncludeTrending',
        '$.metadata.provider',
        '$.metadata.userAgentSuffix',
        '$.metadata.enableNarrowFallbacks')
      WHERE key = 'integrations' AND json_valid(value);
    UPDATE settings SET value = json_set(value,
        '$.releases', json('false'), '$.shows', json('false'), '$.news', json('false'),
        '$.recommendedNews', json('false'), '$.discoveries', json('false'))
      WHERE key = 'inbox' AND json_valid(value) AND json_type(value, '$.enabled') = 'false';
    UPDATE settings SET value = json_remove(value, '$.enabled')
      WHERE key = 'inbox' AND json_valid(value);
  `);

// Gotify is a webhook to its /message endpoint. Its token is stored encrypted
// the same way webhook header values are, so it moves over as it is.
const moveGotifyToWebhook: Migration = (db) => {
  const row = db
    .prepare<[], string>("SELECT value FROM settings WHERE key = 'integrations'")
    .pluck()
    .get();
  let integrations: unknown;
  try {
    integrations = JSON.parse(row ?? "");
  } catch {
    return;
  }
  if (!isRecord(integrations) || !("gotify" in integrations)) return;
  const { gotify, ...rest } = integrations;
  const url = isRecord(gotify) && typeof gotify.url === "string" ? gotify.url.trim() : "";
  const token = isRecord(gotify) && typeof gotify.token === "string" ? gotify.token.trim() : "";
  const webhooks = Array.isArray(rest.webhooks) ? rest.webhooks : [];
  if (isRecord(gotify) && url && token) {
    webhooks.push({
      url: `${url.replace(/\/+$/, "")}/message`,
      headers: [{ key: "X-Gotify-Key", value: token }],
      body: '{"title":"$title","message":"$message","priority":5}',
      events: NOTIFICATION_EVENTS.filter((event) => gotify[event] === true),
    });
  }
  db.prepare("UPDATE settings SET value = ? WHERE key = 'integrations'").run(
    JSON.stringify({ ...rest, webhooks }),
  );
};

const recordDownloadCauses: Migration = (db) => {
  const hasColumn = db.prepare<[string]>(
    "SELECT 1 FROM pragma_table_info('download_jobs') WHERE name = ?",
  );
  for (const column of ["cause", "cause_playlist_id"]) {
    if (!hasColumn.get(column)) db.exec(`ALTER TABLE download_jobs ADD COLUMN ${column} TEXT`);
  }
};

const createHubLinks: Migration = (db) =>
  db.exec(`
    CREATE TABLE IF NOT EXISTS hub_links (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      origin TEXT NOT NULL,
      token TEXT NOT NULL,
      user_code TEXT,
      expires_at INTEGER,
      handle TEXT,
      linked_at INTEGER,
      broken INTEGER NOT NULL DEFAULT 0
    );
  `);

const createHubPublications: Migration = (db) =>
  db.exec(`
    CREATE TABLE IF NOT EXISTS hub_publications (
      playlist_id TEXT NOT NULL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES hub_links(user_id) ON DELETE CASCADE,
      publication_id TEXT NOT NULL,
      manifest_hash TEXT NOT NULL,
      published_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_hub_publications_user ON hub_publications (user_id);
  `);

const ownOrphanedPlaylists: Migration = (db) => {
  const admin = db
    .prepare<[], Pick<UsersRow, "id">>(
      "SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1",
    )
    .get();
  if (!admin) return;
  const read = db.prepare<[string], Pick<SettingsRow, "value">>(
    "SELECT value FROM settings WHERE key = ? AND json_valid(value)",
  );
  const write = db.prepare<[string, string]>("UPDATE settings SET value = ? WHERE key = ?");
  for (const key of ["staticPlaylists", "flows"]) {
    const stored: unknown = JSON.parse(read.get(key)?.value ?? "null");
    if (!Array.isArray(stored)) continue;
    const owned = stored.map((item: unknown) =>
      isRecord(item) && item.ownerUserId == null ? { ...item, ownerUserId: admin.id } : item,
    );
    write.run(JSON.stringify(owned), key);
  }
};

const shareListeningWithFriends: Migration = (db) => {
  if (
    db.prepare("SELECT 1 FROM pragma_table_info('hub_links') WHERE name = 'share_listening'").get()
  )
    return;
  db.exec("ALTER TABLE hub_links ADD COLUMN share_listening INTEGER NOT NULL DEFAULT 1");
};

const blendWithPeopleOnServer: Migration = (db) => {
  if (db.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name = 'blend'").get()) return;
  db.exec("ALTER TABLE users ADD COLUMN blend INTEGER NOT NULL DEFAULT 0");
};

const blendByDefault: Migration = (db) =>
  db.exec(`
    ALTER TABLE users DROP COLUMN blend;
    ALTER TABLE users ADD COLUMN blend INTEGER NOT NULL DEFAULT 1;
  `);

const storeFriendBlendTracks: Migration = (db) =>
  db.exec(`
    CREATE TABLE IF NOT EXISTS hub_friend_tracks (
      user_id INTEGER NOT NULL REFERENCES hub_links(user_id) ON DELETE CASCADE,
      handle TEXT NOT NULL,
      tracks TEXT NOT NULL,
      fetched_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, handle)
    );
  `);

const renewSessionsOnUse: Migration = (db) => {
  if (
    !db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'last_used_at'").get()
  ) {
    db.exec("ALTER TABLE sessions ADD COLUMN last_used_at INTEGER");
  }
};

const restoreStoredTrackArtistCredits: Migration = (db) => {
  const rows = db
    .prepare<
      [],
      Pick<LibraryTracksRow, "id" | "artist_name" | "metadata_json">
    >(`SELECT id, artist_name, metadata_json FROM library_tracks
       WHERE json_valid(metadata_json)
         AND json_type(metadata_json, '$.tags.artists') IN ('array', 'text')`)
    .all();
  const update = db.prepare<[string, number]>(
    "UPDATE library_tracks SET artist_name = ? WHERE id = ?",
  );
  let changed = false;
  for (const row of rows) {
    const metadata: unknown = JSON.parse(row.metadata_json ?? "null");
    if (!isRecord(metadata) || !isRecord(metadata.tags)) continue;
    const current = String(row.artist_name ?? "").trim();
    const tagged = String(metadata.tags.artist ?? metadata.tags.albumartist ?? "").trim();
    if (current && current.toLocaleLowerCase() !== tagged.toLocaleLowerCase()) continue;
    const credit = trackArtistCreditFromTags(metadata.tags.artist, metadata.tags.artists);
    if (!credit || credit === current) continue;
    update.run(credit, row.id);
    changed = true;
  }
  if (changed) db.prepare("DELETE FROM settings WHERE key = 'librarySearchIndexVersion'").run();
};

const syncRestoredFileArtistTags: Migration = (db) => {
  const rows = db
    .prepare<
      [],
      Pick<LibraryTracksRow, "id" | "artist_name" | "metadata_json">
    >(`SELECT id, artist_name, metadata_json FROM library_tracks AS track
       WHERE json_valid(metadata_json)
         AND json_type(metadata_json, '$.tags.artists') IN ('array', 'text')
         AND EXISTS (SELECT 1 FROM library_media_files
           WHERE track_id = track.id AND artist_tag <> track.artist_name)`)
    .all();
  const update = db.prepare<[string, number, string]>(
    "UPDATE library_media_files SET artist_tag = ? WHERE track_id = ? AND artist_tag = ?",
  );
  for (const row of rows) {
    const metadata: unknown = JSON.parse(row.metadata_json ?? "null");
    if (!isRecord(metadata) || !isRecord(metadata.tags)) continue;
    const credit = trackArtistCreditFromTags(metadata.tags.artist, metadata.tags.artists);
    const tagged = String(metadata.tags.artist ?? "").trim();
    if (!tagged || credit === tagged || credit !== row.artist_name) continue;
    update.run(credit, row.id, tagged);
  }
};

// Aurral no longer talks to Last.fm, so its keys, scrobble sessions, link
// state, history usernames, and queued Last.fm work have no reader.
const dropLastfm: Migration = (db) => {
  if (db.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name = 'lastfm_username'").get()) {
    db.exec("ALTER TABLE users DROP COLUMN lastfm_username");
  }
  db.exec(`
    DROP TABLE IF EXISTS lastfm_link_states;
    DELETE FROM listen_history_sources WHERE provider = 'lastfm';
    DELETE FROM settings WHERE key = 'lastfmRejectedKey';
    UPDATE settings SET value = json_remove(value, '$.lastfm')
      WHERE key = 'integrations' AND json_valid(value);
    UPDATE settings SET value = (
        SELECT json_group_object(entry.key, json_remove(entry.value, '$.lastfm'))
        FROM json_each(settings.value) AS entry
        WHERE entry.type = 'object' AND json_remove(entry.value, '$.lastfm') <> '{}'
      )
      WHERE key = 'scrobbleConnections' AND json_valid(value);
    DELETE FROM jobs WHERE state IN ('pending', 'running') AND (
      kind = 'lastfm-key-check'
      OR (queue = 'play-events' AND json_valid(payload) AND payload ->> '$.provider' = 'lastfm')
    );
  `);
};

const storeReleaseFeed: Migration = (db) =>
  db.exec(`
    DROP TABLE IF EXISTS library_release_calendar_artists;
    CREATE TABLE IF NOT EXISTS release_feed (
      artist_mbid TEXT NOT NULL,
      release_group_mbid TEXT NOT NULL,
      title TEXT NOT NULL,
      release_date TEXT NOT NULL,
      release_type TEXT NOT NULL,
      fetched_at INTEGER NOT NULL,
      PRIMARY KEY (artist_mbid, release_group_mbid)
    ) WITHOUT ROWID;
  `);

const storeReleaseFeedCovers: Migration = (db) => {
  if (
    db.prepare("SELECT 1 FROM pragma_table_info('release_feed') WHERE name = 'cover_url'").get()
  ) {
    return;
  }
  db.exec(`
    DELETE FROM release_feed;
    ALTER TABLE release_feed ADD COLUMN cover_url TEXT;
  `);
};

// Aurral moved from the BrainzMash relay to the maintainers' server, which
// serves the same data, so cached answers carry over and relay waits do not.
const moveMetadataToMaintainersServer: Migration = (db) =>
  db.exec(`
    UPDATE OR IGNORE metadata_response_cache
    SET cache_key = 'https://brainzmash.kell.ly' || substr(cache_key, 32)
    WHERE substr(cache_key, 1, 31) = 'https://lidarrapi.brainzmash.cc';
    DELETE FROM metadata_response_cache
    WHERE substr(cache_key, 1, 31) = 'https://lidarrapi.brainzmash.cc';
    DELETE FROM metadata_request_state
    WHERE substr(cache_key, 1, 31) = 'https://lidarrapi.brainzmash.cc';
  `);

// Installs set up before #1575 saved the relay's address as their own server,
// which would keep them on the relay after the default moved.
const forgetSavedRelayAddress: Migration = (db) =>
  db.exec(`
    UPDATE settings SET value = json_set(value, '$.metadata.baseUrl', '')
    WHERE key = 'integrations' AND json_valid(value)
      AND rtrim(lower(value ->> '$.metadata.baseUrl'), '/')
        IN ('https://lidarrapi.brainzmash.cc', 'http://lidarrapi.brainzmash.cc');
  `);

// Aurral moved to static v1 files on data.aurral.org, which replace BrainzMash's
// entity shapes, so old BrainzMash cache rows and saved defaults are cleared.
const moveMetadataToDataAurral: Migration = (db) =>
  db.exec(`
    UPDATE settings SET value = json_set(value, '$.metadata.baseUrl', '')
    WHERE key = 'integrations' AND json_valid(value)
      AND rtrim(lower(value ->> '$.metadata.baseUrl'), '/')
        IN ('https://brainzmash.kell.ly', 'http://brainzmash.kell.ly');
    DELETE FROM metadata_response_cache
    WHERE substr(cache_key, 1, 26) = 'https://brainzmash.kell.ly';
    DROP TABLE IF EXISTS metadata_request_state;
    DROP TABLE IF EXISTS listenbrainz_release_groups;
    DROP TABLE IF EXISTS listenbrainz_artist_tags;
  `);

const forgetArtistCoverAlbums: Migration = (db) =>
  db.exec("DELETE FROM deezer_mbid_cache WHERE cache_key LIKE 'artist_rg:%'");

const indexPlaysByArtistId: Migration = (db) =>
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_play_events_user_artist_mbid
      ON play_events(user_id, artist_mbid);
  `);

const renameDiscoverySourceLabels: Migration = (db) =>
  db.exec(`
    UPDATE discovery_cache
    SET value = replace(replace(value, '"lastfm_related"', '"similar"'), '"lastfm_artist"', '"artist"')
    WHERE instr(value, '"lastfm_') > 0;
  `);

// Adding an album and importing an untagged download once stored the release
// group as the album's release.
const clearReleaseGroupsStoredAsReleases: Migration = (db) =>
  db.exec("UPDATE library_albums SET mbid = NULL WHERE mbid = release_group_mbid");

// A track list remembers the album ID and files it was listed for, so clearing
// those IDs had every such album look its tracks up again on the next scan.
// Each one listed for the release group in the ID's place keeps its list.
const keepTrackListsOfClearedReleases: Migration = (db) => {
  const albums = db
    .prepare<[], { id: number; releaseGroupMbid: string; listedFor: string }>(
      `SELECT id, release_group_mbid AS releaseGroupMbid, metadata_json ->> '$.trackList.for' AS listedFor
       FROM library_albums
       WHERE mbid IS NULL AND release_group_mbid IS NOT NULL
         AND json_valid(metadata_json) AND metadata_json ->> '$.trackList.for' IS NOT NULL`,
    )
    .all();
  const files = db.prepare<[number], { path: string; mtimeMs: number | null }>(
    `SELECT DISTINCT track.mbid, track.title, media.path, media.mtime_ms AS mtimeMs
     FROM library_album_tracks AS link
     JOIN library_tracks AS track ON track.id = link.track_id
     JOIN library_media_files AS media ON media.track_id = track.id
       AND (media.album_id = link.album_id OR media.album_id IS NULL)
     WHERE link.album_id = ?
     ORDER BY media.path`,
  );
  const listedFor = (mbid: string | null, songs: { path: string; mtimeMs: number | null }[]) =>
    createHash("sha1")
      .update(JSON.stringify([mbid, songs.map((file) => [file.path, file.mtimeMs])]))
      .digest("hex");
  const relist = db.prepare<[string, number]>(
    "UPDATE library_albums SET metadata_json = json_set(metadata_json, '$.trackList.for', ?) WHERE id = ?",
  );
  for (const album of albums) {
    const songs = files.all(album.id);
    if (album.listedFor === listedFor(album.releaseGroupMbid, songs)) {
      relist.run(listedFor(null, songs), album.id);
    }
  }
};

const listTracksForFilesOnly: Migration = (db) => {
  const albums = db
    .prepare<[], { id: number; mbid: string | null; listedFor: string }>(
      `SELECT id, mbid, metadata_json ->> '$.trackList.for' AS listedFor
       FROM library_albums
       WHERE release_group_mbid IS NOT NULL
         AND json_valid(metadata_json) AND metadata_json ->> '$.trackList.for' IS NOT NULL`,
    )
    .all();
  const files = db.prepare<[number], { path: string; mtimeMs: number | null }>(
    `SELECT DISTINCT track.mbid, track.title, media.path, media.mtime_ms AS mtimeMs
     FROM library_album_tracks AS link
     JOIN library_tracks AS track ON track.id = link.track_id
     JOIN library_media_files AS media ON media.track_id = track.id
       AND (media.album_id = link.album_id OR media.album_id IS NULL)
     WHERE link.album_id = ?
     ORDER BY media.path`,
  );
  const hash = (value: unknown) => createHash("sha1").update(JSON.stringify(value)).digest("hex");
  const relist = db.prepare<[string, number]>(
    "UPDATE library_albums SET metadata_json = json_set(metadata_json, '$.trackList.for', ?) WHERE id = ?",
  );
  for (const album of albums) {
    const songs = files.all(album.id).map((file) => [file.path, file.mtimeMs]);
    if (album.listedFor === hash([album.mbid, songs])) relist.run(hash(songs), album.id);
  }
};

const storeFileReleaseTags: Migration = (db) => {
  if (
    db
      .prepare(
        "SELECT 1 FROM pragma_table_info('library_media_files') WHERE name = 'release_tagged'",
      )
      .get()
  )
    return;
  const namesRelease = `json_valid(metadata_json)
    AND (coalesce(json_extract(metadata_json, '$.tags.musicbrainz_releasegroupid'), '') <> ''
      OR coalesce(json_extract(metadata_json, '$.tags.musicbrainz_albumid'), '') <> '')`;
  db.exec(`
    ALTER TABLE library_media_files ADD COLUMN release_tagged INTEGER NOT NULL DEFAULT 0;
    UPDATE library_media_files AS media SET release_tagged = 1
    WHERE EXISTS (
        SELECT 1 FROM library_album_tracks AS link
        JOIN library_albums ON library_albums.id = link.album_id
        WHERE link.track_id = media.track_id
          AND (media.album_id = link.album_id OR media.album_id IS NULL)
          AND ${namesRelease}
      )
      OR (
        EXISTS (SELECT 1 FROM library_tracks WHERE id = media.track_id AND ${namesRelease})
        AND NOT EXISTS (
          SELECT 1 FROM library_media_files AS other
          WHERE other.track_id = media.track_id AND other.id <> media.id
        )
      );
  `);
};

const storeHubAccountId: Migration = (db) => {
  if (db.prepare("SELECT 1 FROM pragma_table_info('hub_links') WHERE name = 'account_id'").get()) {
    return;
  }
  db.exec("ALTER TABLE hub_links ADD COLUMN account_id TEXT");
  db.exec("CREATE INDEX IF NOT EXISTS idx_hub_links_account ON hub_links (origin, account_id)");
};

const dropAlbumArtistTagSeparators: Migration = (db) => {
  let changed = false;
  for (const [table, column] of [
    ["library_artists", "name"],
    ["library_albums", "album_artist"],
    ["download_jobs", "artist_name"],
  ] as const) {
    const rows = db
      .prepare<[], { id: number | string; value: string }>(
        `SELECT id, ${column} AS value FROM ${table} WHERE instr(CAST(${column} AS BLOB), X'00') > 0`,
      )
      .all();
    const update = db.prepare<[string, number | string]>(
      `UPDATE ${table} SET ${column} = ? WHERE id = ?`,
    );
    for (const row of rows) {
      const [name] = tagValues(row.value);
      if (!name) continue;
      update.run(name, row.id);
      changed = true;
    }
  }
  if (changed) db.prepare("DELETE FROM settings WHERE key = 'librarySearchIndexVersion'").run();
};

const storeReleaseDatesYearFirst: Migration = (db) => {
  const rows = db
    .prepare<[], Pick<LibraryAlbumsRow, "id" | "release_date">>(
      "SELECT id, release_date FROM library_albums WHERE release_date GLOB '*[0-9][./-]*[0-9][./-][0-9][0-9][0-9][0-9]'",
    )
    .all();
  const update = db.prepare<[string | null, number]>(
    "UPDATE library_albums SET release_date = ? WHERE id = ?",
  );
  for (const row of rows) {
    const date = yearFirstReleaseDate(row.release_date ?? "");
    if (date !== row.release_date) update.run(date, row.id);
  }
};

const nameVariousArtists: Migration = (db) => {
  const renamed = db
    .prepare<[string]>(
      "UPDATE library_artists SET name = 'Various Artists' WHERE mbid = ? AND name <> 'Various Artists'",
    )
    .run(VARIOUS_ARTISTS_MBID).changes;
  if (renamed) db.prepare("DELETE FROM settings WHERE key = 'librarySearchIndexVersion'").run();
};

// Before #2257, deleting an album that shared songs with a kept album cleared its
// management row but left the album and those links. Only that delete leaves an
// album Aurral requested with no management row and a monitoring exclusion.
const finishAlbumDeletesThatKeptSharedSongs: Migration = (db) => {
  const albums = db
    .prepare<[], Pick<LibraryAlbumsRow, "id" | "artist_id">>(
      `SELECT album.id, album.artist_id FROM library_albums AS album
       WHERE json_valid(album.metadata_json)
         AND json_extract(album.metadata_json, '$.librarySource') = 'aurral'
         AND json_extract(album.metadata_json, '$.monitored') = 1
         AND NOT EXISTS (
           SELECT 1 FROM library_management
           WHERE entity_kind = 'album' AND entity_id = album.id
         )
         AND EXISTS (
           SELECT 1 FROM library_monitoring_exclusions AS exclusion
           WHERE exclusion.kind = 'album'
             AND exclusion.mbid IN (album.release_group_mbid, album.mbid)
         )
         AND NOT EXISTS (
           SELECT 1 FROM library_media_files AS media
           WHERE media.available = 1
             AND (media.album_id = album.id OR (media.album_id IS NULL AND media.track_id IN (
               SELECT track_id FROM library_album_tracks WHERE album_id = album.id
             )))
         )`,
    )
    .all();
  if (albums.length === 0) return;
  const trackIds = db.prepare<[number], number>(
    "SELECT track_id FROM library_album_tracks WHERE album_id = ?",
  );
  const unlink = db.prepare<[number]>("DELETE FROM library_album_tracks WHERE album_id = ?");
  const forgetMissingFiles = db.prepare<[number]>(
    "DELETE FROM library_media_files WHERE album_id = ? AND available = 0",
  );
  const removeAlbum = db.prepare<[number]>("DELETE FROM library_albums WHERE id = ?");
  const removeTrack = db.prepare<[number]>(
    `DELETE FROM library_tracks WHERE id = ?
       AND NOT EXISTS (SELECT 1 FROM library_album_tracks WHERE track_id = library_tracks.id)
       AND NOT EXISTS (SELECT 1 FROM library_media_files WHERE track_id = library_tracks.id)`,
  );
  const removeArtist = db.prepare<[number]>(
    `DELETE FROM library_artists WHERE id = ?
       AND NOT EXISTS (SELECT 1 FROM library_albums WHERE artist_id = library_artists.id)
       AND NOT EXISTS (
         SELECT 1 FROM library_management
         WHERE entity_kind = 'artist' AND entity_id = library_artists.id
       )`,
  );
  for (const album of albums) {
    const tracks = trackIds.pluck().all(album.id);
    unlink.run(album.id);
    forgetMissingFiles.run(album.id);
    removeAlbum.run(album.id);
    for (const track of tracks) removeTrack.run(track);
    removeArtist.run(album.artist_id);
  }
  db.prepare("DELETE FROM settings WHERE key = 'librarySearchIndexVersion'").run();
};

const dropMetadataCallsAndIndexDownloads: Migration = (db) =>
  db.exec(`
    DROP TABLE IF EXISTS metadata_calls;
    CREATE INDEX IF NOT EXISTS idx_download_jobs_owner_type_status
      ON download_jobs(owner_type, status);
    CREATE INDEX IF NOT EXISTS idx_download_jobs_final_path
      ON download_jobs(final_path) WHERE final_path IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_download_jobs_upgrade_for
      ON download_jobs(upgrade_for_job_id) WHERE upgrade_for_job_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_download_jobs_album_mbid
      ON download_jobs(album_mbid) WHERE album_mbid IS NOT NULL;
  `);

// Album status reads an album's download jobs by album MBID, matched trimmed
// and in any case. See selectByAlbumMbidsStmt in downloadTracker.ts.
const indexDownloadAlbumKeys: Migration = (db) =>
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_download_jobs_album_key
      ON download_jobs(lower(trim(album_mbid))) WHERE album_mbid IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_download_jobs_unicode_album_mbid
      ON download_jobs(id)
      WHERE album_mbid GLOB '*[^ -~]*' OR length(album_mbid) <> length(CAST(album_mbid AS BLOB));
  `);

const queueDownloadsInDatabase: Migration = (db) => {
  const hasColumn = db.prepare<[string]>(
    "SELECT 1 FROM pragma_table_info('download_jobs') WHERE name = ?",
  );
  for (const column of ["queue_rank", "retry_cycle"]) {
    if (!hasColumn.get(column)) {
      db.exec(`ALTER TABLE download_jobs ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
    }
  }
  db.exec("UPDATE download_jobs SET owner_type = owner_id WHERE coalesce(owner_type, '') = ''");
  const setFinalPath = db.prepare<[string, string]>(
    "UPDATE download_jobs SET final_path = ? WHERE id = ?",
  );
  for (const { id, finalPath } of db
    .prepare<[], { id: string; finalPath: string }>(
      "SELECT id, final_path AS finalPath FROM download_jobs WHERE coalesce(final_path, '') <> ''",
    )
    .all()) {
    const resolved = path.resolve(finalPath);
    if (resolved !== finalPath) setFinalPath.run(resolved, id);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_download_jobs_pending_queue
      ON download_jobs(retry_cycle, queue_rank, created_at)
      WHERE status = 'pending' AND manual_replacement_search = 0;
    CREATE INDEX IF NOT EXISTS idx_download_jobs_pending_owner_queue
      ON download_jobs(retry_cycle, owner_type, queue_rank, created_at)
      WHERE status = 'pending' AND manual_replacement_search = 0;
    CREATE INDEX IF NOT EXISTS idx_download_jobs_download_client_id
      ON download_jobs(download_client_id) WHERE download_client_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_download_jobs_release_guid
      ON download_jobs(release_guid) WHERE release_guid IS NOT NULL;
  `);
};

const dropUnreadIntegrations: Migration = (db) =>
  db.exec(`
    UPDATE settings SET value = json_remove(value, '$.musicbrainz', '$.soulseek')
    WHERE key = 'integrations' AND json_valid(value) AND json_type(value) = 'object'
  `);

const indexDownloadQualityTiers: Migration = (db) =>
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_download_jobs_done_quality
      ON download_jobs(quality_tier)
      WHERE status = 'done' AND upgrade_for_job_id IS NULL AND final_path IS NOT NULL;
  `);

const allowHubSignInPerLink: Migration = (db) => {
  if (
    db.prepare("SELECT 1 FROM pragma_table_info('hub_links') WHERE name = 'allow_sign_in'").get()
  ) {
    return;
  }
  db.exec("ALTER TABLE hub_links ADD COLUMN allow_sign_in INTEGER NOT NULL DEFAULT 0");
};

const addFriendLibraries: Migration = (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS friend_library_grants (
      grant_id TEXT NOT NULL PRIMARY KEY,
      account_id TEXT NOT NULL UNIQUE,
      handle TEXT NOT NULL,
      accepted INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS connected_friend_libraries (
      id TEXT NOT NULL PRIMARY KEY,
      handle TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      server_name TEXT,
      color_slot INTEGER NOT NULL,
      tunnel_url TEXT,
      last_revision INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'syncing',
      track_count INTEGER NOT NULL DEFAULT 0,
      last_synced_at INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS friend_library_downloads (
      job_id TEXT NOT NULL PRIMARY KEY,
      grant_id TEXT NOT NULL,
      remote_album_id INTEGER NOT NULL,
      remote_track_id INTEGER NOT NULL,
      format TEXT,
      created_at INTEGER NOT NULL
    );
  `);
  if (
    !db
      .prepare(
        "SELECT 1 FROM pragma_table_info('library_media_files') WHERE name = 'friend_library_id'",
      )
      .get()
  ) {
    db.exec(
      "ALTER TABLE library_media_files ADD COLUMN friend_library_id TEXT REFERENCES connected_friend_libraries(id) ON DELETE CASCADE",
    );
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_library_media_files_friend_available
      ON library_media_files (friend_library_id, available)
      WHERE friend_library_id IS NOT NULL;
  `);
};

const addTrackArtistMbids: Migration = (db) => {
  const hasColumn = db.prepare<[string]>(
    "SELECT 1 FROM pragma_table_info('library_tracks') WHERE name = ?",
  );
  if (!hasColumn.get("artist_mbid")) {
    db.exec("ALTER TABLE library_tracks ADD COLUMN artist_mbid TEXT");
  }
  if (!hasColumn.get("artist_mbids_json")) {
    db.exec("ALTER TABLE library_tracks ADD COLUMN artist_mbids_json TEXT");
  }
  const rows = db
    .prepare<[], { id: number; raw_ids: unknown }>(`
      SELECT id,
        COALESCE(
          json_extract(metadata_json, '$.tags.mbArtistId'),
          json_extract(metadata_json, '$.tags.musicbrainz_artistid')
        ) AS raw_ids
      FROM library_tracks
      WHERE artist_mbid IS NULL
        AND metadata_json IS NOT NULL
        AND json_valid(metadata_json)
        AND COALESCE(
          json_extract(metadata_json, '$.tags.mbArtistId'),
          json_extract(metadata_json, '$.tags.musicbrainz_artistid')
        ) IS NOT NULL
    `)
    .all();
  const update = db.prepare<[string, string, number]>(
    "UPDATE library_tracks SET artist_mbid = ?, artist_mbids_json = ? WHERE id = ?",
  );
  for (const row of rows) {
    if (typeof row.raw_ids !== "string") continue;
    let parsed: unknown = row.raw_ids;
    if (row.raw_ids.startsWith("[")) {
      try {
        parsed = JSON.parse(row.raw_ids);
      } catch {
        parsed = row.raw_ids;
      }
    }
    const mbids = artistMbidsFromTag(parsed);
    if (mbids.length > 0) update.run(mbids[0]!, JSON.stringify(mbids), row.id);
  }
};

const indexMediaCreatedAt: Migration = (db) => {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_library_media_files_created_album
      ON library_media_files (created_at DESC, album_id, source, available);
  `);
};

const indexLibraryJobNames: Migration = (db) => {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_download_jobs_library_name
      ON download_jobs (lower(trim(coalesce(track_name, ''))))
      WHERE owner_type = 'library' AND upgrade_for_job_id IS NULL;
    CREATE INDEX IF NOT EXISTS idx_download_jobs_library_unicode_name
      ON download_jobs (id)
      WHERE owner_type = 'library' AND upgrade_for_job_id IS NULL
        AND (track_name GLOB '*[^ -~]*' OR length(track_name) <> length(CAST(track_name AS BLOB)));
  `);
};

const indexFriendLibraryMedia: Migration = (db) => {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_library_media_files_friend_album_available
      ON library_media_files (friend_library_id, album_id, available, created_at DESC)
      WHERE source = 'friend' AND friend_library_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_library_media_files_friend_available_created
      ON library_media_files (friend_library_id, available, created_at DESC, album_id, track_id)
      WHERE source = 'friend' AND friend_library_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_library_media_files_friend_track_available
      ON library_media_files (friend_library_id, track_id, available, created_at DESC)
      WHERE source = 'friend' AND friend_library_id IS NOT NULL;
  `);
};

export const migrations: Migration[] = [
  createAurral3Schema,
  indexFinishedDownloadNames,
  dropLidarrMode,
  storeListenbrainzReleaseGroups,
  storeListenbrainzArtistTags,
  indexPlaysByArtist,
  failUnreadableDownloadJobs,
  clearMetadataFailureBackoff,
  nameUsenetDownloadsBySource,
  dropFixedSettings,
  dropUnusedSettings,
  moveGotifyToWebhook,
  recordDownloadCauses,
  createHubLinks,
  createHubPublications,
  ownOrphanedPlaylists,
  shareListeningWithFriends,
  blendWithPeopleOnServer,
  blendByDefault,
  storeFriendBlendTracks,
  renewSessionsOnUse,
  restoreStoredTrackArtistCredits,
  syncRestoredFileArtistTags,
  dropLastfm,
  storeReleaseFeed,
  storeReleaseFeedCovers,
  moveMetadataToMaintainersServer,
  forgetSavedRelayAddress,
  moveMetadataToDataAurral,
  forgetArtistCoverAlbums,
  indexPlaysByArtistId,
  renameDiscoverySourceLabels,
  clearReleaseGroupsStoredAsReleases,
  keepTrackListsOfClearedReleases,
  listTracksForFilesOnly,
  storeFileReleaseTags,
  storeHubAccountId,
  dropAlbumArtistTagSeparators,
  storeReleaseDatesYearFirst,
  nameVariousArtists,
  finishAlbumDeletesThatKeptSharedSongs,
  dropMetadataCallsAndIndexDownloads,
  queueDownloadsInDatabase,
  dropUnreadIntegrations,
  indexDownloadAlbumKeys,
  indexDownloadQualityTiers,
  allowHubSignInPerLink,
  addFriendLibraries,
  addTrackArtistMbids,
  indexMediaCreatedAt,
  indexLibraryJobNames,
  indexFriendLibraryMedia,
];

export function migrate(db: Database.Database, steps: readonly Migration[] = migrations) {
  const applied = () => Number(db.pragma("user_version", { simple: true }));
  if (applied() >= steps.length) return;
  db.transaction(() => {
    for (const step of steps.slice(applied())) step(db);
    db.pragma(`user_version = ${steps.length}`);
  }).immediate();
}
