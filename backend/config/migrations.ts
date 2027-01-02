import { gunzipSync } from "node:zlib";
import { catalogFields } from "../services/providers/catalogFields.ts";
import type Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { createAurral3Schema } from "./aurral-3-schema.ts";
import { NOTIFICATION_EVENTS } from "../../lib/notificationEvents.ts";
import {
  DEFAULT_FLOW_SIZE,
  normalizeFlowMix,
  normalizeScheduleDays,
  normalizeScheduleTime,
  normalizeTextList,
  normalizeYearRange,
} from "../../lib/flows.ts";
import { isRecord } from "../../lib/isRecord.ts";
import {
  artistMbidsFromTag,
  tagValues,
  trackArtistCreditFromTags,
  VARIOUS_ARTISTS_MBID,
} from "../../lib/artistCredit.ts";
import { yearFirstReleaseDate } from "../../lib/releaseDate.ts";
import { summarizeBeats } from "../services/audioProfiles/profile.ts";
import { dedupePlaylistTracks } from "../services/playlists/playlistTracks.ts";
import type {
  LibraryAlbumsRow,
  LibraryFileOperationItemsRow,
  LibraryMediaFilesRow,
  LibraryTracksRow,
  SettingsRow,
  UsersRow,
} from "../db/rows.ts";

type Migration = (db: Database.Database) => void;
export type NamedMigration = { name: string; run: Migration };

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
  if (
    !db
      .prepare(
        "SELECT 1 FROM pragma_table_info('download_jobs') WHERE name = 'denied_remote_sources'",
      )
      .get()
  ) {
    return;
  }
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

const readTrimmedString = (record: Record<string, unknown>, key: string) =>
  typeof record[key] === "string" ? record[key].trim() : "";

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
  const webhooks = Array.isArray(rest.webhooks) ? rest.webhooks : [];
  if (isRecord(gotify)) {
    const url = readTrimmedString(gotify, "url");
    const token = readTrimmedString(gotify, "token");
    if (url && token) {
      webhooks.push({
        url: `${url.replace(/\/+$/, "")}/message`,
        headers: [{ key: "X-Gotify-Key", value: token }],
        body: '{"title":"$title","message":"$message","priority":5}',
        events: NOTIFICATION_EVENTS.filter((event) => gotify[event] === true),
      });
    }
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

function restoredTrackArtistCredit(row: Pick<LibraryTracksRow, "artist_name" | "metadata_json">) {
  const metadata: unknown = JSON.parse(row.metadata_json ?? "null");
  if (!isRecord(metadata) || !isRecord(metadata.tags)) return null;
  const current = String(row.artist_name ?? "").trim();
  const tagged = String(metadata.tags.artist ?? metadata.tags.albumartist ?? "").trim();
  if (current && current.toLocaleLowerCase() !== tagged.toLocaleLowerCase()) return null;
  const credit = trackArtistCreditFromTags(metadata.tags.artist, metadata.tags.artists);
  return credit && credit !== current ? credit : null;
}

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
    const credit = restoredTrackArtistCredit(row);
    if (!credit) continue;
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
    const [firstMbid] = artistMbidsFromTag(parsed);
    if (firstMbid) update.run(firstMbid, JSON.stringify(artistMbidsFromTag(parsed)), row.id);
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

const storePlaylistsInTables: Migration = (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS flows (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      owner_user_id INTEGER,
      enabled INTEGER NOT NULL DEFAULT 0,
      auto_download INTEGER NOT NULL DEFAULT 1,
      record_history INTEGER NOT NULL DEFAULT 1,
      show_in_library INTEGER NOT NULL DEFAULT 0,
      schedule_days_json TEXT NOT NULL DEFAULT '[]',
      schedule_time TEXT NOT NULL DEFAULT '04:00',
      deep_dive INTEGER NOT NULL DEFAULT 0,
      recent_listening INTEGER NOT NULL DEFAULT 0,
      year_from INTEGER,
      year_to INTEGER,
      next_run_at INTEGER,
      last_run_at INTEGER,
      size INTEGER NOT NULL DEFAULT 25,
      mix_json TEXT NOT NULL,
      tags_json TEXT NOT NULL DEFAULT '[]',
      exclude_tags_json TEXT NOT NULL DEFAULT '[]',
      related_artists_json TEXT NOT NULL DEFAULT '[]',
      discover_preset_id TEXT,
      description TEXT,
      lidarr_feed_token TEXT,
      created_at INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_flows_owner ON flows (owner_user_id);
    CREATE INDEX IF NOT EXISTS idx_flows_due ON flows (enabled, next_run_at) WHERE enabled = 1 AND next_run_at IS NOT NULL;

    CREATE TABLE IF NOT EXISTS playlists (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      owner_user_id INTEGER,
      source_name TEXT,
      source_flow_id TEXT,
      discover_preset_id TEXT,
      description TEXT,
      import_source_json TEXT,
      record_history INTEGER NOT NULL DEFAULT 1,
      show_track_availability INTEGER NOT NULL DEFAULT 0,
      imported_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_playlists_owner ON playlists (owner_user_id);

    CREATE TABLE IF NOT EXISTS playlist_members (
      playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,
      PRIMARY KEY (playlist_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_playlist_members_user ON playlist_members (user_id);

    CREATE TABLE IF NOT EXISTS playlist_tracks (
      membership_id TEXT NOT NULL,
      playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      library_track_id INTEGER REFERENCES library_tracks(id) ON DELETE SET NULL,
      library_album_id INTEGER REFERENCES library_albums(id) ON DELETE SET NULL,
      canonical_job_id TEXT,
      artist_name TEXT NOT NULL,
      track_name TEXT NOT NULL,
      album_name TEXT,
      artist_mbid TEXT,
      album_mbid TEXT,
      track_mbid TEXT,
      release_mbid TEXT,
      release_year TEXT,
      duration_ms INTEGER,
      track_number INTEGER,
      disc_number INTEGER,
      artist_aliases_json TEXT NOT NULL DEFAULT '[]',
      reason TEXT,
      added_by_user_id INTEGER,
      PRIMARY KEY (playlist_id, membership_id)
    );
    CREATE INDEX IF NOT EXISTS idx_playlist_tracks_playlist_position
      ON playlist_tracks (playlist_id, position);
    CREATE INDEX IF NOT EXISTS idx_playlist_tracks_canonical_job
      ON playlist_tracks (canonical_job_id) WHERE canonical_job_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_playlist_tracks_library_track
      ON playlist_tracks (library_track_id) WHERE library_track_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS playlists_revision (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      revision INTEGER NOT NULL DEFAULT 0
    );
    INSERT OR IGNORE INTO playlists_revision (id, revision) VALUES (1, 0);
  `);

  const readSetting = db.prepare<[string], Pick<SettingsRow, "value">>(
    "SELECT value FROM settings WHERE key = ?",
  );
  const parseArray = (key: string): Record<string, unknown>[] => {
    const raw = readSetting.get(key)?.value;
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter(isRecord) : [];
    } catch {
      return [];
    }
  };
  const positiveInt = (value: unknown) => {
    if (value == null) return null;
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  };
  const finiteInt = (value: unknown) =>
    value != null && Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : null;

  const insertFlow = db.prepare(`
    INSERT OR REPLACE INTO flows (
      id, name, owner_user_id, enabled, auto_download, record_history, show_in_library,
      schedule_days_json, schedule_time, deep_dive, recent_listening, year_from, year_to,
      next_run_at, last_run_at, size, mix_json, tags_json, exclude_tags_json,
      related_artists_json, discover_preset_id, description, lidarr_feed_token,
      created_at, position
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?
    )
  `);
  const trimOrNull = (value: unknown) => String(value || "").trim() || null;
  const trimOrDefault = (value: unknown, fallback: string) => trimOrNull(value) ?? fallback;
  const storedFlows = parseArray("flows");
  storedFlows.forEach((flow, position) => {
    const rawSize = Number(flow.size);
    const size = Number.isFinite(rawSize) ? Math.max(Math.round(rawSize), 1) : DEFAULT_FLOW_SIZE;
    const mix = normalizeFlowMix(isRecord(flow.mix) ? flow.mix : null);
    const { yearFrom, yearTo } = normalizeYearRange(flow.yearFrom, flow.yearTo);
    insertFlow.run(
      trimOrDefault(flow.id, randomUUID()),
      trimOrDefault(flow.name, "Flow"),
      positiveInt(flow.ownerUserId),
      Number(flow.enabled === true),
      Number(flow.autoDownload !== false),
      Number(flow.recordHistory !== false),
      Number(flow.showInLibrary === true),
      JSON.stringify(normalizeScheduleDays(flow.scheduleDays)),
      normalizeScheduleTime(flow.scheduleTime),
      Number(flow.deepDive === true),
      Number(flow.recentListening === true),
      yearFrom,
      yearTo,
      finiteInt(flow.nextRunAt),
      finiteInt(flow.lastRunAt),
      size,
      JSON.stringify(mix),
      JSON.stringify(normalizeTextList(flow.tags)),
      JSON.stringify(normalizeTextList(flow.excludeTags)),
      JSON.stringify(normalizeTextList(flow.relatedArtists)),
      trimOrNull(flow.discoverPresetId),
      trimOrNull(flow.description),
      trimOrNull(flow.lidarrFeedToken),
      finiteInt(flow.createdAt) ?? Date.now(),
      position,
    );
  });

  const insertPlaylist = db.prepare(`
    INSERT OR REPLACE INTO playlists (
      id, name, owner_user_id, source_name, source_flow_id, discover_preset_id,
      description, import_source_json, record_history, show_track_availability,
      imported_at, created_at, updated_at, position
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertMember = db.prepare(
    "INSERT OR IGNORE INTO playlist_members (playlist_id, user_id) VALUES (?, ?)",
  );
  const insertTrack = db.prepare(`
    INSERT OR REPLACE INTO playlist_tracks (
      membership_id, playlist_id, position, library_track_id, library_album_id,
      canonical_job_id, artist_name, track_name, album_name, artist_mbid, album_mbid,
      track_mbid, release_mbid, release_year, duration_ms, track_number, disc_number,
      artist_aliases_json, reason, added_by_user_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const libraryMediaByJob = db.prepare<[string], { track_id: number; album_id: number | null }>(`
    SELECT media.track_id, media.album_id
    FROM download_jobs AS job
    JOIN library_media_files AS media ON media.path = job.final_path AND media.available = 1
    WHERE job.id = ? AND job.final_path IS NOT NULL
    ORDER BY (media.source != 'flow') DESC, (media.source = 'aurral') DESC, media.id
    LIMIT 1
  `);
  const hasTrackStmt = db.prepare<[number], { 1: number }>(
    "SELECT 1 FROM library_tracks WHERE id = ?",
  );
  const hasAlbumStmt = db.prepare<[number], { 1: number }>(
    "SELECT 1 FROM library_albums WHERE id = ?",
  );

  const resolveTrackLibraryLink = (track: ReturnType<typeof dedupePlaylistTracks>[number]) => {
    const existingTrackId =
      track.libraryTrackId && hasTrackStmt.get(track.libraryTrackId) ? track.libraryTrackId : null;
    const existingAlbumId =
      track.libraryAlbumId && hasAlbumStmt.get(track.libraryAlbumId) ? track.libraryAlbumId : null;
    if (existingTrackId != null || !track.canonicalJobId) {
      return { libraryTrackId: existingTrackId, libraryAlbumId: existingAlbumId };
    }
    const linked = libraryMediaByJob.get(track.canonicalJobId);
    return linked
      ? { libraryTrackId: linked.track_id, libraryAlbumId: linked.album_id }
      : { libraryTrackId: null, libraryAlbumId: existingAlbumId };
  };

  const migratePlaylistMembers = (id: string, ownerUserId: number | null, rawMembers: unknown) => {
    if (!Array.isArray(rawMembers)) return;
    for (const rawMemberId of rawMembers) {
      const memberId = positiveInt(rawMemberId);
      if (memberId != null && memberId !== ownerUserId) insertMember.run(id, memberId);
    }
  };

  const storedPlaylists = parseArray("staticPlaylists");
  const usedMembershipIds = new Set<string>();
  storedPlaylists.forEach((playlist, position) => {
    const id = trimOrDefault(playlist.id, randomUUID());
    const ownerUserId = positiveInt(playlist.ownerUserId);
    const createdAt = finiteInt(playlist.createdAt) ?? Date.now();
    const importSourceJson = isRecord(playlist.importSource)
      ? JSON.stringify(playlist.importSource)
      : null;
    insertPlaylist.run(
      id,
      trimOrDefault(playlist.name, "Playlist"),
      ownerUserId,
      trimOrNull(playlist.sourceName),
      trimOrNull(playlist.sourceFlowId),
      trimOrNull(playlist.discoverPresetId),
      trimOrNull(playlist.description),
      importSourceJson,
      Number(playlist.recordHistory !== false),
      Number(playlist.showTrackAvailability === true),
      finiteInt(playlist.importedAt) ?? Date.now(),
      createdAt,
      finiteInt(playlist.updatedAt) ?? createdAt,
      position,
    );
    migratePlaylistMembers(id, ownerUserId, playlist.memberUserIds);
    const rawTracks = Array.isArray(playlist.tracks) ? playlist.tracks.filter(isRecord) : [];
    dedupePlaylistTracks(rawTracks).forEach((track, trackPosition) => {
      const membershipId =
        track.membershipId && !usedMembershipIds.has(track.membershipId)
          ? track.membershipId
          : randomUUID();
      usedMembershipIds.add(membershipId);
      const { libraryTrackId, libraryAlbumId } = resolveTrackLibraryLink(track);
      insertTrack.run(
        membershipId,
        id,
        trackPosition,
        libraryTrackId,
        libraryAlbumId,
        track.canonicalJobId ?? null,
        track.artistName,
        track.trackName,
        track.albumName,
        track.artistMbid,
        track.albumMbid,
        track.trackMbid,
        track.releaseMbid ?? null,
        track.releaseYear,
        track.durationMs,
        track.trackNumber ?? null,
        track.discNumber ?? null,
        JSON.stringify(track.artistAliases),
        track.reason,
        track.addedByUserId ?? null,
      );
    });
  });

  if (storedFlows.length > 0 || storedPlaylists.length > 0) {
    db.exec("UPDATE playlists_revision SET revision = revision + 1 WHERE id = 1");
  }
  db.exec("DELETE FROM settings WHERE key IN ('flows', 'staticPlaylists')");
};

function migrateActiveDownloadAttempts(db: Database.Database) {
  const attemptRows = db
    .prepare<[], Pick<SettingsRow, "key" | "value">>(
      "SELECT key, value FROM settings WHERE key LIKE 'activeDownloadAttempt:%'",
    )
    .all();
  const setAttempt = db.prepare<[string | null, string]>(
    "UPDATE download_jobs SET active_attempt_id = ? WHERE id = ?",
  );
  for (const row of attemptRows) {
    const jobId = String(row.key || "").slice("activeDownloadAttempt:".length);
    if (!jobId) continue;
    try {
      const parsed: unknown = JSON.parse(row.value);
      if (typeof parsed === "string" && parsed.trim()) setAttempt.run(parsed.trim(), jobId);
    } catch {}
  }
  db.exec("DELETE FROM settings WHERE key LIKE 'activeDownloadAttempt:%'");
}

function parseDeniedEntries(raw: string): [string, string][] {
  let entries: unknown;
  try {
    entries = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(entries)) return [];
  const pairs: [string, string][] = [];
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const source = String(entry[0] || "")
      .trim()
      .toLowerCase();
    const key = String(entry[1] || "").trim();
    if (source && key) pairs.push([source, key]);
  }
  return pairs;
}

function migrateDeniedRemoteSources(db: Database.Database) {
  const deniedRows = db
    .prepare<
      [],
      {
        artist_name: string;
        track_name: string;
        track_mbid: string | null;
        album_mbid: string | null;
        denied_remote_sources: string;
      }
    >(
      `SELECT artist_name, track_name, track_mbid, album_mbid, denied_remote_sources
       FROM download_jobs
       WHERE denied_remote_sources IS NOT NULL AND denied_remote_sources != '' AND denied_remote_sources != '[]'`,
    )
    .all();
  const insertRejected = db.prepare<[string, string, string, number]>(
    `INSERT OR IGNORE INTO rejected_download_sources (target_key, source, candidate_key, created_at)
     VALUES (?, ?, ?, ?)`,
  );
  const now = Date.now();
  const lowerTrim = (value: unknown) =>
    String(value || "")
      .trim()
      .toLowerCase();
  for (const row of deniedRows) {
    const pairs = parseDeniedEntries(row.denied_remote_sources);
    if (pairs.length === 0) continue;
    const trackMbid = lowerTrim(row.track_mbid);
    const albumMbid = lowerTrim(row.album_mbid);
    const trackKey = trackMbid
      ? `recording:${trackMbid}`
      : `track:${lowerTrim(row.artist_name)}\0${lowerTrim(row.track_name)}`;
    for (const [source, key] of pairs) {
      const targetKey = key.startsWith("album:") && albumMbid ? `album:${albumMbid}` : trackKey;
      insertRejected.run(targetKey, source, key, now);
    }
  }
  db.exec("ALTER TABLE download_jobs DROP COLUMN denied_remote_sources");
}

const simplifyDownloadJobState: Migration = (db) => {
  const hasColumn = db.prepare<[string], { 1: number }>(
    "SELECT 1 FROM pragma_table_info('download_jobs') WHERE name = ?",
  );
  if (!hasColumn.get("active_attempt_id")) {
    db.exec("ALTER TABLE download_jobs ADD COLUMN active_attempt_id TEXT");
  }
  if (!hasColumn.get("cancelled_at")) {
    db.exec("ALTER TABLE download_jobs ADD COLUMN cancelled_at INTEGER");
  }

  db.exec(`
    DROP TRIGGER IF EXISTS download_attempt_delete;
    DROP TRIGGER IF EXISTS download_attempt_complete;

    CREATE TABLE IF NOT EXISTS rejected_download_sources (
      target_key TEXT NOT NULL,
      source TEXT NOT NULL,
      candidate_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (target_key, source, candidate_key)
    );
  `);

  migrateActiveDownloadAttempts(db);

  if (
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'download_job_cancellations'",
      )
      .get()
  ) {
    db.exec(`
      UPDATE download_jobs
      SET cancelled_at = (
        SELECT cancelled_at FROM download_job_cancellations
        WHERE download_job_cancellations.job_id = download_jobs.id
      )
      WHERE id IN (SELECT job_id FROM download_job_cancellations);
      DROP TABLE download_job_cancellations;
    `);
  }

  if (hasColumn.get("denied_remote_sources")) migrateDeniedRemoteSources(db);
};

// Scans stored a WMA file's cover in the tags of its artist, album, and track,
// megabytes of JSON per row that every Library query parsing tags reads.
const dropStoredCovers: Migration = (db) => {
  for (const table of ["library_artists", "library_albums", "library_tracks"] as const) {
    db.exec(`
      UPDATE ${table} SET metadata_json = json_remove(metadata_json, '$.tags.picture')
      WHERE instr(metadata_json, '"picture"') > 0
        AND CASE WHEN json_valid(metadata_json) THEN json_type(metadata_json, '$.tags.picture') END IS NOT NULL
    `);
  }
};

const addJobClaimGeneration: Migration = (db) => {
  const hasColumn = db
    .prepare<[string]>("SELECT 1 FROM pragma_table_info('jobs') WHERE name = ?")
    .get("claim_generation");
  if (!hasColumn) {
    db.exec("ALTER TABLE jobs ADD COLUMN claim_generation INTEGER NOT NULL DEFAULT 0");
  }
};

const indexLibraryUpdatedAt: Migration = (db) => {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_library_artists_updated_at ON library_artists (updated_at);
    CREATE INDEX IF NOT EXISTS idx_library_albums_updated_at ON library_albums (updated_at);
    CREATE INDEX IF NOT EXISTS idx_library_tracks_updated_at ON library_tracks (updated_at);
    CREATE INDEX IF NOT EXISTS idx_library_media_files_updated_at ON library_media_files (updated_at);
  `);
};

// Files a full rescan read again and found unchanged, so one cut short
// resumes past them. Kept apart from library_media_files, whose writes bump
// the Library and friend-export revisions.
const storeLibraryScanReads: Migration = (db) =>
  db.exec(`
    CREATE TABLE IF NOT EXISTS library_scan_reads (
      media_file_id INTEGER PRIMARY KEY,
      scan_id INTEGER NOT NULL
    );
  `);

const favoriteOnboardingPicks: Migration = (db) => {
  if (
    !db.prepare("SELECT 1 FROM pragma_table_info('subsonic_stars') WHERE name='catalog_json'").get()
  ) {
    db.exec("ALTER TABLE subsonic_stars ADD COLUMN catalog_json TEXT");
  }
  const rows = db
    .prepare<[], { id: number; key: string; value: string }>(`
    SELECT users.id, settings.key, settings.value FROM users
    JOIN settings ON settings.key = 'discoveryFeedback:' || users.id
    WHERE json_valid(settings.value)
  `)
    .all();
  const insert = db.prepare(`INSERT OR IGNORE INTO subsonic_stars
    (user_id,entity_kind,entity_key,created_at,catalog_json) VALUES (?,'artist',?,?,?)`);
  const update = db.prepare("UPDATE settings SET value=? WHERE key=?");
  for (const row of rows) {
    const feedback: unknown = JSON.parse(row.value);
    if (!Array.isArray(feedback)) continue;
    const remaining = feedback.filter((entry: unknown) => {
      if (
        !isRecord(entry) ||
        entry.sourceContext !== "onboarding" ||
        entry.action !== "more_like_this" ||
        typeof entry.artistId !== "string" ||
        typeof entry.artistName !== "string"
      )
        return true;
      const item = { kind: "artist", id: entry.artistId.toLowerCase(), name: entry.artistName };
      insert.run(
        row.id,
        "mbid:" + item.id,
        Date.parse(String(entry.createdAt)) || Date.now(),
        JSON.stringify(item),
      );
      return false;
    });
    if (remaining.length !== feedback.length) update.run(JSON.stringify(remaining), row.key);
  }
};

const retireNewsAndInbox: Migration = (db) =>
  db.exec(`
    UPDATE settings SET value = json_remove(value, '$.news')
    WHERE key = 'integrations' AND json_valid(value) AND json_type(value, '$.news') IS NOT NULL;
    DELETE FROM settings WHERE key IN ('inbox', 'news:refreshState') OR key GLOB 'inboxRefresh:*';
    DELETE FROM job_schedules WHERE kind IN ('news-refresh', 'inbox-refresh');
    DELETE FROM job_locks WHERE name GLOB 'inbox-refresh:*';
    DELETE FROM jobs WHERE kind IN ('news-refresh', 'inbox-refresh');
    DROP TABLE IF EXISTS news_articles;
    DROP TABLE IF EXISTS inbox_items;
  `);

// The download worker lists a queue's active jobs every two seconds while it
// is busy. Without this index, each list reads every finished job still kept.
const indexActiveJobs: Migration = (db) =>
  db.exec(`
    CREATE INDEX IF NOT EXISTS jobs_active_by_queue ON jobs (queue, id)
      WHERE state IN ('pending', 'running');
  `);

const markAlbumsWithChangedFiles: Migration = (db) => {
  const fileAlbums = (row: "OLD" | "NEW") => `
    SELECT DISTINCT link.album_id FROM library_album_tracks AS link
    WHERE link.track_id = ${row}.track_id AND (${row}.album_id IS NULL OR link.album_id = ${row}.album_id)`;
  const linkAlbum = (row: "OLD" | "NEW") =>
    row === "NEW"
      ? "SELECT NEW.album_id"
      : "SELECT OLD.album_id WHERE EXISTS (SELECT 1 FROM library_albums WHERE id = OLD.album_id)";
  const mark = (albums: string) => `
    DELETE FROM library_albums_changed WHERE album_id IN (${albums});
    INSERT INTO library_albums_changed (album_id) ${albums};`;
  db.exec(`
    CREATE TABLE IF NOT EXISTS library_albums_changed (
      version INTEGER PRIMARY KEY AUTOINCREMENT,
      album_id INTEGER NOT NULL UNIQUE,
      FOREIGN KEY (album_id) REFERENCES library_albums(id) ON DELETE CASCADE
    );
    INSERT OR IGNORE INTO library_albums_changed (album_id) SELECT id FROM library_albums;

    CREATE TRIGGER IF NOT EXISTS library_albums_changed_media_insert
      AFTER INSERT ON library_media_files BEGIN${mark(fileAlbums("NEW"))}
      END;
    CREATE TRIGGER IF NOT EXISTS library_albums_changed_media_update
      AFTER UPDATE OF path, mtime_ms, track_id, album_id ON library_media_files
      WHEN OLD.path IS NOT NEW.path OR OLD.mtime_ms IS NOT NEW.mtime_ms
        OR OLD.track_id IS NOT NEW.track_id OR OLD.album_id IS NOT NEW.album_id BEGIN${mark(fileAlbums("OLD"))}${mark(fileAlbums("NEW"))}
      END;
    CREATE TRIGGER IF NOT EXISTS library_albums_changed_media_delete
      AFTER DELETE ON library_media_files BEGIN${mark(fileAlbums("OLD"))}
      END;

    CREATE TRIGGER IF NOT EXISTS library_albums_changed_link_insert
      AFTER INSERT ON library_album_tracks BEGIN${mark(linkAlbum("NEW"))}
      END;
    CREATE TRIGGER IF NOT EXISTS library_albums_changed_link_update
      AFTER UPDATE OF album_id, track_id ON library_album_tracks BEGIN${mark(linkAlbum("NEW"))}${mark(linkAlbum("OLD"))}
      END;
    CREATE TRIGGER IF NOT EXISTS library_albums_changed_link_delete
      AFTER DELETE ON library_album_tracks BEGIN${mark(linkAlbum("OLD"))}
      END;
  `);
};

const retireTicketmasterSettings: Migration = (db) =>
  db.exec(`
    UPDATE settings SET value = json_remove(value, '$.ticketmaster')
    WHERE key = 'integrations' AND json_valid(value) AND json_type(value, '$.ticketmaster') IS NOT NULL;
    DELETE FROM settings WHERE key GLOB 'user:*:nearbyLocation';
  `);

const cacheSmartRepeatPlans: Migration = (db) =>
  db.exec(`
    CREATE TABLE IF NOT EXISTS smart_repeat_plans (
      path TEXT PRIMARY KEY NOT NULL,
      size INTEGER NOT NULL,
      mtime_ms REAL NOT NULL,
      plan TEXT NOT NULL
    );
  `);

const resetSmartRepeatPlansForBeatGraph: Migration = (db) =>
  db.exec(`DELETE FROM smart_repeat_plans`);

const indexSmartShuffle: Migration = (db) =>
  db.exec(`
    CREATE TABLE IF NOT EXISTS shuffle_songs (
      file_id INTEGER PRIMARY KEY REFERENCES library_media_files(id) ON DELETE CASCADE,
      sample INTEGER NOT NULL DEFAULT (random() & 0x7fffffff),
      bpm REAL,
      beats BLOB
    );
    CREATE INDEX IF NOT EXISTS shuffle_tempo ON shuffle_songs(bpm);
    CREATE INDEX IF NOT EXISTS shuffle_sample ON shuffle_songs(sample, bpm) WHERE bpm > 0;
    INSERT OR IGNORE INTO shuffle_songs(file_id)
      SELECT id FROM library_media_files WHERE available=1 AND source IN ('aurral','readonly','flow');
    CREATE TRIGGER IF NOT EXISTS queue_shuffle AFTER INSERT ON library_media_files
    WHEN NEW.available=1 AND NEW.source IN ('aurral','readonly','flow')
    BEGIN
      INSERT INTO shuffle_songs(file_id) VALUES (NEW.id);
    END;
    CREATE TABLE IF NOT EXISTS shuffle_links (
      source INTEGER NOT NULL REFERENCES shuffle_songs(file_id) ON DELETE CASCADE,
      target INTEGER NOT NULL REFERENCES shuffle_songs(file_id) ON DELETE CASCADE,
      exit REAL NOT NULL,
      enter REAL NOT NULL,
      overlap REAL NOT NULL,
      score REAL NOT NULL,
      PRIMARY KEY(source, target, exit, enter)
    );
    CREATE INDEX IF NOT EXISTS shuffle_target ON shuffle_links(target);
    CREATE INDEX IF NOT EXISTS shuffle_best ON shuffle_links(source, score DESC);
    CREATE TRIGGER IF NOT EXISTS invalidate_shuffle AFTER UPDATE OF path, size, mtime_ms, track_id, available, source
    ON library_media_files WHEN NEW.path IS NOT OLD.path OR NEW.size IS NOT OLD.size
      OR NEW.mtime_ms IS NOT OLD.mtime_ms OR NEW.track_id IS NOT OLD.track_id
      OR NEW.available IS NOT OLD.available OR NEW.source IS NOT OLD.source
    BEGIN
      DELETE FROM shuffle_songs WHERE file_id = OLD.id;
      INSERT INTO shuffle_songs(file_id)
        SELECT NEW.id WHERE NEW.available=1 AND NEW.source IN ('aurral','readonly','flow');
    END;
  `);

const indexQueueReferences: Migration = (db) =>
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_playlist_tracks_membership ON playlist_tracks(membership_id);
    CREATE INDEX IF NOT EXISTS idx_library_tracks_recording ON library_tracks(mbid COLLATE NOCASE);
  `);

const repairMovedLibraryFiles: Migration = (db) => {
  type Move = Pick<LibraryFileOperationItemsRow, "source_path"> &
    Pick<LibraryMediaFilesRow, "track_id" | "album_id"> & { target_path: string };
  const moves = db
    .prepare<[], Move>(`
    WITH moves AS (
      SELECT item.source_path, item.target_path, item.updated_at
      FROM library_file_operations AS op
      CROSS JOIN library_file_operation_items AS item ON item.operation_id = op.id
      WHERE op.kind = 'ingest' AND op.status = 'complete'
        AND json_extract(CASE WHEN json_valid(op.options_json) THEN op.options_json END, '$.mode') = 'move'
        AND item.target_path IS NOT NULL AND item.source_path <> item.target_path
        AND (item.status = 'done' OR (item.status = 'duplicate' AND CASE WHEN json_valid(item.details_json)
          THEN json_extract(item.details_json, '$.action') = 'remove-duplicate'
            OR json_extract(item.details_json, '$.sourceRemoved') = 1 END))
      GROUP BY item.source_path HAVING count(*) = 1
    )
    SELECT moves.source_path, moves.target_path, old.track_id, old.album_id
    FROM moves CROSS JOIN library_media_files AS old ON old.source = 'aurral' AND old.path = moves.source_path
    WHERE old.created_at <= moves.updated_at AND (old.available = 0 OR old.updated_at <= moves.updated_at)
      AND NOT EXISTS (
        SELECT 1 FROM download_jobs AS job INDEXED BY idx_download_jobs_final_path
        WHERE job.final_path = moves.source_path AND job.status = 'done'
          AND (job.owner_type IS NOT 'library' OR coalesce(job.completed_at, job.created_at) > moves.updated_at)
      )
    ORDER BY moves.updated_at DESC
  `)
    .all();
  const target = db.prepare<[string, number, number | null]>(`
    SELECT 1 FROM library_media_files
    WHERE source = 'aurral' AND path = ? AND track_id = ? AND album_id IS ? AND available = 1
  `);
  const relink = db.prepare<[string, string]>(`
    UPDATE download_jobs INDEXED BY idx_download_jobs_final_path SET final_path = ?
    WHERE final_path = ? AND status = 'done' AND owner_type = 'library'
  `);
  const forget = db.prepare<[string]>(
    "DELETE FROM library_media_files WHERE source = 'aurral' AND path = ?",
  );
  // Work backwards so a second Move carries earlier playlist links to the final file.
  const destinations = new Map<string, string>();
  for (const move of moves) {
    const kept = destinations.get(move.target_path) ?? move.target_path;
    if (kept === move.source_path || !target.get(kept, move.track_id, move.album_id)) continue;
    relink.run(kept, move.source_path);
    forget.run(move.source_path);
    destinations.set(move.source_path, kept);
  }
};

const indexSoundGroups: Migration = (db) =>
  db.exec(`
    CREATE TABLE IF NOT EXISTS sound_profiles (
      file_id INTEGER PRIMARY KEY REFERENCES shuffle_songs(file_id) ON DELETE CASCADE,
      features BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sound_groups (
      id TEXT PRIMARY KEY NOT NULL,
      title TEXT,
      members TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sound_index (
      id INTEGER PRIMARY KEY CHECK(id=1),
      changes INTEGER NOT NULL,
      indexed INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO sound_index SELECT 1, count(*), 0 FROM shuffle_songs WHERE bpm>0;
    CREATE TRIGGER IF NOT EXISTS sound_analyzed AFTER UPDATE OF bpm ON shuffle_songs WHEN NEW.bpm>0
    BEGIN
      UPDATE sound_index SET changes=changes+1
      WHERE changes>0 OR indexed<10000 OR NOT EXISTS (
        SELECT 1 FROM shuffle_songs INDEXED BY shuffle_sample
        WHERE bpm>0 AND sample<NEW.sample LIMIT 1 OFFSET 9999
      );
    END;
    CREATE TRIGGER IF NOT EXISTS sound_removed AFTER DELETE ON shuffle_songs WHEN OLD.bpm>0
    BEGIN
      UPDATE sound_index SET changes=changes+1
      WHERE changes>0 OR indexed<10000 OR NOT EXISTS (
        SELECT 1 FROM shuffle_songs INDEXED BY shuffle_sample
        WHERE bpm>0 AND sample<OLD.sample LIMIT 1 OFFSET 9999
      );
    END;
  `);

function migratePermissions(previous: unknown) {
  const old = isRecord(previous) ? previous : {};
  return {
    ...old,
    accessPlaylists: old.accessPlaylists === true,
    accessFlows: old.accessPlaylists === true,
    editArtistMetadata: old.addArtist === undefined || old.addArtist === true,
    editAlbumMetadata: old.addAlbum === undefined || old.addAlbum === true,
    shareFiles: true,
  };
}

const separateUserPermissions: Migration = (db) => {
  const users = db
    .prepare<[], Pick<UsersRow, "id" | "permissions">>(
      "SELECT id, CASE WHEN json_valid(permissions) THEN permissions END AS permissions FROM users",
    )
    .all();
  const update = db.prepare<[string, number]>("UPDATE users SET permissions=? WHERE id=?");
  for (const user of users) {
    const old: unknown = user.permissions ? JSON.parse(user.permissions) : {};
    update.run(JSON.stringify(migratePermissions(old)), user.id);
  }
  const row = db
    .prepare<[], Pick<SettingsRow, "value">>(
      "SELECT value FROM settings WHERE key='security' AND json_valid(value)",
    )
    .get();
  if (!row?.value) return;
  const security: unknown = JSON.parse(row.value);
  if (!isRecord(security) || !isRecord(security.defaultPermissions)) return;
  security.defaultPermissions = migratePermissions(security.defaultPermissions);
  db.prepare("UPDATE settings SET value=? WHERE key='security'").run(JSON.stringify(security));
};

const storeAudioProfiles: Migration = (db) => {
  db.function("audio_profile", (beats: unknown) =>
    Buffer.isBuffer(beats) ? summarizeBeats(beats) : null,
  );
  db.exec(`
    DROP TRIGGER queue_shuffle;
    DROP TRIGGER invalidate_shuffle;
    DROP TABLE sound_profiles;
    DROP TABLE shuffle_links;
    CREATE TABLE IF NOT EXISTS audio_profiles (
      file_id INTEGER PRIMARY KEY REFERENCES library_media_files(id) ON DELETE CASCADE,
      bpm REAL,
      features BLOB,
      sample INTEGER NOT NULL DEFAULT (random() & 0x7fffffff)
    );
    INSERT OR IGNORE INTO audio_profiles(file_id, sample, bpm, features)
      SELECT file_id, sample, bpm, CASE WHEN bpm>0 THEN audio_profile(beats) END FROM shuffle_songs;
    DROP TABLE shuffle_songs;
    CREATE INDEX IF NOT EXISTS audio_sample ON audio_profiles(sample, bpm) WHERE bpm>0;
    CREATE TRIGGER IF NOT EXISTS sound_analyzed AFTER UPDATE OF bpm ON audio_profiles WHEN NEW.bpm>0
    BEGIN
      UPDATE sound_index SET changes=changes+1
      WHERE changes>0 OR indexed<10000 OR NOT EXISTS (
        SELECT 1 FROM audio_profiles INDEXED BY audio_sample
        WHERE bpm>0 AND sample<NEW.sample LIMIT 1 OFFSET 9999
      );
    END;
    CREATE TRIGGER IF NOT EXISTS sound_removed AFTER DELETE ON audio_profiles WHEN OLD.bpm>0
    BEGIN
      UPDATE sound_index SET changes=changes+1
      WHERE changes>0 OR indexed<10000 OR NOT EXISTS (
        SELECT 1 FROM audio_profiles INDEXED BY audio_sample
        WHERE bpm>0 AND sample<OLD.sample LIMIT 1 OFFSET 9999
      );
    END;
    CREATE INDEX IF NOT EXISTS audio_pending ON audio_profiles(file_id) WHERE bpm IS NULL;
    CREATE TRIGGER IF NOT EXISTS queue_audio_profile AFTER INSERT ON library_media_files
    WHEN NEW.available=1 AND NEW.source IN ('aurral','readonly','flow')
    BEGIN
      INSERT INTO audio_profiles(file_id) VALUES (NEW.id);
    END;
    CREATE TRIGGER IF NOT EXISTS invalidate_audio_profile
    AFTER UPDATE OF path, size, mtime_ms, track_id, available, source ON library_media_files
    WHEN NEW.path IS NOT OLD.path OR NEW.size IS NOT OLD.size
      OR NEW.mtime_ms IS NOT OLD.mtime_ms OR NEW.track_id IS NOT OLD.track_id
      OR NEW.available IS NOT OLD.available OR NEW.source IS NOT OLD.source
    BEGIN
      DELETE FROM audio_profiles WHERE file_id = OLD.id;
      INSERT INTO audio_profiles(file_id)
        SELECT NEW.id WHERE NEW.available=1 AND NEW.source IN ('aurral','readonly','flow');
    END;
    UPDATE jobs SET queue='audio-analysis', kind='audio-analysis' WHERE queue='smart-shuffle';
  `);
};

const smartOrganizePlaylists: Migration = (db) => {
  if (
    db.prepare("SELECT 1 FROM pragma_table_info('playlists') WHERE name = 'smart_organize'").get()
  )
    return;
  db.exec(`
    ALTER TABLE playlists ADD COLUMN smart_organize INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE playlist_tracks ADD COLUMN smart_pending INTEGER NOT NULL DEFAULT 0;
    CREATE INDEX playlist_tracks_pending_audio ON playlist_tracks(library_track_id, playlist_id)
      WHERE smart_pending = 1;
  `);
};

const indexSmartPlaylists: Migration = (db) => {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_play_events_song_history
      ON play_events(user_id, artist COLLATE NOCASE, title COLLATE NOCASE, played_at DESC);
    DROP INDEX IF EXISTS idx_play_events_user_artist;
  `);
  if (
    db
      .prepare(
        "SELECT 1 FROM pragma_table_info('metadata_response_cache') WHERE name='fields_json'",
      )
      .get()
  )
    return;
  db.function("catalog_fields", (key: unknown, response: unknown) => {
    if (typeof key !== "string" || !Buffer.isBuffer(response)) return null;
    try {
      return catalogFields(key, JSON.parse(gunzipSync(response).toString("utf8")));
    } catch {
      return null;
    }
  });
  db.exec(`
    ALTER TABLE metadata_response_cache ADD COLUMN fields_json TEXT;
    UPDATE metadata_response_cache SET fields_json=catalog_fields(cache_key,response)
    WHERE stale_until >= unixepoch()*1000 AND (cache_key GLOB '*/v1/artist/*' OR cache_key GLOB '*/v1/album/*');
  `);
};

const trackMissedUpgrades: Migration = (db) => {
  const hasColumn = db
    .prepare<[string]>("SELECT 1 FROM pragma_table_info('download_jobs') WHERE name = ?")
    .get("quality_upgrade_misses");
  if (!hasColumn) {
    db.exec(
      "ALTER TABLE download_jobs ADD COLUMN quality_upgrade_misses INTEGER NOT NULL DEFAULT 0",
    );
  }
};

const separateTasteFromHistory: Migration = (db) => {
  const hasColumn = db
    .prepare("SELECT 1 FROM pragma_table_info('play_events') WHERE name = 'include_in_taste'")
    .get();
  if (!hasColumn)
    db.exec("ALTER TABLE play_events ADD COLUMN include_in_taste INTEGER NOT NULL DEFAULT 1");
  db.exec(`
    CREATE TABLE IF NOT EXISTS taste_exclusions (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      item_key TEXT NOT NULL,
      PRIMARY KEY (user_id, item_key)
    ) WITHOUT ROWID;
    CREATE VIEW IF NOT EXISTS taste_plays AS SELECT * FROM play_events WHERE include_in_taste = 1;
  `);
};

const rememberExcludedScrobbles: Migration = (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS excluded_scrobbles (
      event_id INTEGER NOT NULL REFERENCES play_events(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      account TEXT NOT NULL,
      PRIMARY KEY (event_id, provider)
    ) WITHOUT ROWID;
  `);
};

const rememberEditorialImpressions: Migration = (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS editorial_impressions (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      playlist_id TEXT NOT NULL,
      last_shown_at INTEGER NOT NULL DEFAULT 0,
      shown_count INTEGER NOT NULL DEFAULT 0,
      last_opened_at INTEGER NOT NULL DEFAULT 0,
      last_played_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, playlist_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_editorial_impressions_user_shown
      ON editorial_impressions(user_id, last_shown_at);
  `);
};

const addPluginUserTables: Migration = (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS plugin_user_settings (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      plugin_id TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
      settings TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, plugin_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS plugin_user_preferences (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      plugin_id TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
      pinned INTEGER NOT NULL DEFAULT 0,
      hidden_placements TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, plugin_id)
    ) WITHOUT ROWID;
  `);
};

const storeLibraryCatalogGenres: Migration = (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS library_catalog_genres (
      entity_kind TEXT NOT NULL CHECK (entity_kind IN ('artist', 'album')),
      mbid TEXT NOT NULL,
      genres_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'empty', 'not_found')),
      policy_version INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (entity_kind, mbid)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_library_albums_release_group_mbid_lower
      ON library_albums (lower(release_group_mbid))
      WHERE release_group_mbid IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_library_artists_mbid_lower
      ON library_artists (lower(mbid))
      WHERE mbid IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_library_tracks_artist_mbid
      ON library_tracks (lower(artist_mbid))
      WHERE artist_mbid IS NOT NULL;
  `);
};

const recordPlaylistTrackAddedAt: Migration = (db) => {
  if (
    !db.prepare("SELECT 1 FROM pragma_table_info('playlist_tracks') WHERE name = 'added_at'").get()
  )
    db.exec("ALTER TABLE playlist_tracks ADD COLUMN added_at INTEGER");
};

const scheduleSupporterPrompt: Migration = (db) => {
  if (
    db.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name = 'supporter_prompt_at'").get()
  )
    return;
  db.exec("ALTER TABLE users ADD COLUMN supporter_prompt_at INTEGER");
  db.prepare("UPDATE users SET supporter_prompt_at = ?").run(Date.now() + 14 * 86_400_000);
};

const scopeTrackMonitoringToAlbum: Migration = (db) => {
  if (
    db
      .prepare("SELECT 1 FROM pragma_table_info('library_album_tracks') WHERE name = 'monitored'")
      .get()
  ) {
    return;
  }
  db.exec(`
    ALTER TABLE library_album_tracks ADD COLUMN monitored INTEGER NOT NULL DEFAULT 1;
    UPDATE library_album_tracks
    SET monitored = COALESCE(
      (SELECT monitored FROM library_tracks WHERE library_tracks.id = library_album_tracks.track_id),
      1
    );
  `);
};

const indexSubsonicPlayAndTrackCounts: Migration = (db) => {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_play_events_user_track_id
      ON play_events (user_id, track_id);
    CREATE INDEX IF NOT EXISTS idx_play_events_user_track_mbid
      ON play_events (user_id, track_mbid)
      WHERE track_mbid IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_library_media_files_available_track
      ON library_media_files (track_id, album_id)
      WHERE available = 1;
  `);
};

const scopePluginDevKeys: Migration = (db) => {
  if (db.prepare("SELECT 1 FROM pragma_table_info('plugin_dev_keys') WHERE name = 'scope'").get()) {
    return;
  }
  db.exec("ALTER TABLE plugin_dev_keys ADD COLUMN scope TEXT NOT NULL DEFAULT 'plugins'");
};

const indexLibraryTrackPerformers: Migration = (db) => {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_library_tracks_artist_name
      ON library_tracks (artist_name COLLATE NOCASE)
      WHERE artist_name IS NOT NULL;
    CREATE TABLE IF NOT EXISTS library_track_artists (
      artist_mbid TEXT NOT NULL,
      track_id INTEGER NOT NULL,
      PRIMARY KEY (artist_mbid, track_id),
      FOREIGN KEY (track_id) REFERENCES library_tracks(id) ON DELETE CASCADE
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_library_track_artists_track_id
      ON library_track_artists (track_id);
    INSERT OR IGNORE INTO library_track_artists (artist_mbid, track_id)
    SELECT lower(trim(entry.value)), track.id
    FROM library_tracks AS track
    JOIN json_each(
      CASE
        WHEN track.artist_mbids_json IS NOT NULL AND json_valid(track.artist_mbids_json)
          THEN track.artist_mbids_json
        WHEN track.artist_mbid IS NOT NULL
          THEN json_array(track.artist_mbid)
        ELSE '[]'
      END
    ) AS entry
    WHERE entry.value IS NOT NULL AND trim(entry.value) <> '';
    CREATE TRIGGER IF NOT EXISTS library_track_artists_after_insert
      AFTER INSERT ON library_tracks
      WHEN NEW.artist_mbid IS NOT NULL OR NEW.artist_mbids_json IS NOT NULL
      BEGIN
        INSERT OR IGNORE INTO library_track_artists (artist_mbid, track_id)
        SELECT lower(trim(entry.value)), NEW.id
        FROM json_each(
          CASE
            WHEN NEW.artist_mbids_json IS NOT NULL AND json_valid(NEW.artist_mbids_json)
              THEN NEW.artist_mbids_json
            WHEN NEW.artist_mbid IS NOT NULL
              THEN json_array(NEW.artist_mbid)
            ELSE '[]'
          END
        ) AS entry
        WHERE entry.value IS NOT NULL AND trim(entry.value) <> '';
      END;
    CREATE TRIGGER IF NOT EXISTS library_track_artists_after_update
      AFTER UPDATE OF artist_mbid, artist_mbids_json ON library_tracks
      BEGIN
        DELETE FROM library_track_artists WHERE track_id = OLD.id;
        INSERT OR IGNORE INTO library_track_artists (artist_mbid, track_id)
        SELECT lower(trim(entry.value)), NEW.id
        FROM json_each(
          CASE
            WHEN NEW.artist_mbids_json IS NOT NULL AND json_valid(NEW.artist_mbids_json)
              THEN NEW.artist_mbids_json
            WHEN NEW.artist_mbid IS NOT NULL
              THEN json_array(NEW.artist_mbid)
            ELSE '[]'
          END
        ) AS entry
        WHERE entry.value IS NOT NULL AND trim(entry.value) <> '';
      END;
    CREATE TRIGGER IF NOT EXISTS library_track_artists_after_delete
      AFTER DELETE ON library_tracks
      BEGIN
        DELETE FROM library_track_artists WHERE track_id = OLD.id;
      END;
  `);
};

const unwatchUnrequestedAlbumMissingTracks: Migration = (db) => {
  db.exec(`
    UPDATE library_albums
    SET metadata_json = json_remove(metadata_json, '$.trackListComplete')
    WHERE json_valid(metadata_json)
      AND json_type(metadata_json, '$.trackListComplete') IS NOT NULL
      AND COALESCE(json_extract(metadata_json, '$.trackListComplete'), 0) = 1
      AND json_extract(metadata_json, '$.librarySource') IS NULL
      AND COALESCE(json_extract(metadata_json, '$.monitored'), 0) != 1
      AND NOT EXISTS (
        SELECT 1 FROM library_management AS management
        WHERE management.entity_kind = 'album'
          AND management.entity_id = library_albums.id
          AND management.monitor_mode IS NOT NULL
      );

    UPDATE library_album_tracks
    SET monitored = 0
    WHERE monitored = 1
      AND album_id IN (
        SELECT album.id
        FROM library_albums AS album
        WHERE NOT (
          EXISTS (
            SELECT 1 FROM library_management AS monitor
            WHERE monitor.entity_kind = 'album'
              AND monitor.entity_id = album.id
              AND COALESCE(monitor.monitor_mode, '') <> 'unmonitored'
          )
          AND CASE WHEN json_valid(album.metadata_json)
            THEN COALESCE(json_extract(album.metadata_json, '$.monitored') = 1, 0)
            ELSE 0 END
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM library_media_files AS media
        WHERE media.track_id = library_album_tracks.track_id
          AND (media.album_id = library_album_tracks.album_id OR media.album_id IS NULL)
          AND media.available = 1
      )
      AND NOT EXISTS (
        SELECT 1 FROM download_jobs AS job
        JOIN library_tracks AS track ON track.id = library_album_tracks.track_id
        JOIN library_albums AS album ON album.id = library_album_tracks.album_id
        WHERE job.owner_type = 'library'
          AND job.status IN ('pending', 'downloading', 'failed', 'blocked')
          AND (job.cause = 'request' OR (job.cause = 'missing' AND job.request_group_id IS NULL))
          AND (
            (job.track_mbid IS NOT NULL AND lower(track.mbid) = lower(job.track_mbid))
            OR (job.track_mbid IS NULL AND lower(job.track_name) = lower(track.title))
          )
          AND (
            job.album_mbid IS NULL
            OR lower(job.album_mbid) IN (
              lower(COALESCE(album.release_group_mbid, '')),
              lower(COALESCE(album.mbid, ''))
            )
          )
      );

    DELETE FROM download_jobs
    WHERE owner_type = 'library'
      AND status = 'pending'
      AND cause = 'missing'
      AND request_group_id IS NOT NULL
      AND album_mbid IS NOT NULL
      AND download_client_id IS NULL
      AND staging_path IS NULL
      AND final_path IS NULL
      AND held_for_review IS NULL
      AND EXISTS (
        SELECT 1 FROM library_albums AS album
        WHERE lower(download_jobs.album_mbid) IN (
            lower(COALESCE(album.release_group_mbid, '')),
            lower(COALESCE(album.mbid, ''))
          )
          AND NOT (
            EXISTS (
              SELECT 1 FROM library_management AS monitor
              WHERE monitor.entity_kind = 'album'
                AND monitor.entity_id = album.id
                AND COALESCE(monitor.monitor_mode, '') <> 'unmonitored'
            )
            AND CASE WHEN json_valid(album.metadata_json)
              THEN COALESCE(json_extract(album.metadata_json, '$.monitored') = 1, 0)
              ELSE 0 END
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM library_album_tracks AS watched_link
        JOIN library_tracks AS track ON track.id = watched_link.track_id
        JOIN library_albums AS album ON album.id = watched_link.album_id
        WHERE watched_link.monitored = 1
          AND lower(download_jobs.album_mbid) IN (
            lower(COALESCE(album.release_group_mbid, '')),
            lower(COALESCE(album.mbid, ''))
          )
          AND (
            (download_jobs.track_mbid IS NOT NULL AND lower(track.mbid) = lower(download_jobs.track_mbid))
            OR (download_jobs.track_mbid IS NULL AND lower(download_jobs.track_name) = lower(track.title))
          )
      );

    UPDATE download_jobs
    SET request_group_id = NULL
    WHERE owner_type = 'library'
      AND request_kind = 'track'
      AND cause = 'request'
      AND request_group_id IS NOT NULL
      AND album_mbid IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM library_albums AS album
        WHERE lower(download_jobs.album_mbid) IN (
            lower(COALESCE(album.release_group_mbid, '')),
            lower(COALESCE(album.mbid, ''))
          )
          AND (
            CASE WHEN json_valid(album.metadata_json)
              THEN json_extract(album.metadata_json, '$.librarySource') IS NOT NULL
                OR COALESCE(json_extract(album.metadata_json, '$.trackListComplete'), 0) = 1
              ELSE 0 END
            OR EXISTS (
              SELECT 1 FROM library_management AS owner
              WHERE owner.entity_kind = 'album'
                AND owner.entity_id = album.id
                AND owner.monitor_mode IS NOT NULL
            )
          )
      );
  `);
};

const separateExplicitRejections: Migration = (db) => {
  const hasColumn = db
    .prepare("SELECT 1 FROM pragma_table_info('rejected_download_sources') WHERE name = 'explicit'")
    .get();
  if (!hasColumn)
    db.exec("ALTER TABLE rejected_download_sources ADD COLUMN explicit INTEGER NOT NULL DEFAULT 0");
};

const markSongsSavedToAlbums: Migration = (db) => {
  const hasColumn = db
    .prepare("SELECT 1 FROM pragma_table_info('library_album_tracks') WHERE name = 'saved'")
    .get();
  if (!hasColumn)
    db.exec("ALTER TABLE library_album_tracks ADD COLUMN saved INTEGER NOT NULL DEFAULT 0");
};

const indexAlbumGrabHistory: Migration = (db) =>
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_history_grabs ON aurral_history(id) WHERE kind = 'album_grab'",
  );

const rememberAnnouncedAlbums: Migration = (db) => {
  const hasColumn = db
    .prepare("SELECT 1 FROM pragma_table_info('download_jobs') WHERE name = 'album_announced'")
    .get();
  if (!hasColumn)
    db.exec("ALTER TABLE download_jobs ADD COLUMN album_announced INTEGER NOT NULL DEFAULT 0");
};

// Album metadata used to hold a second copy of who asked for an album and whether it is
// monitored. The copy stays in place, so Aurral 3.5 still reads its albums after a rollback.
const keepAlbumOwnershipInManagement: Migration = (db) => {
  const now = Date.now();
  db.prepare(`
    WITH copy AS (
      SELECT album.id, owner.entity_id IS NOT NULL AS managed, owner.monitor_mode AS mode,
        COALESCE(json_extract(album.metadata_json, '$.monitored') = 1, 0) AS monitored,
        json_extract(album.metadata_json, '$.librarySource') IS NOT NULL
          OR COALESCE(json_extract(album.metadata_json, '$.trackListComplete'), 0) = 1 AS owned
      FROM library_albums AS album
      LEFT JOIN library_management AS owner
        ON owner.entity_kind = 'album' AND owner.entity_id = album.id
      WHERE json_valid(album.metadata_json)
    )
    INSERT INTO library_management (entity_kind, entity_id, monitor_mode, created_at, updated_at)
    SELECT 'album', id, CASE WHEN managed AND monitored THEN 'monitored' ELSE 'none' END, :now, :now
    FROM copy
    WHERE CASE
      WHEN managed AND monitored THEN COALESCE(mode, 'none') = 'none'
      WHEN mode IS NULL THEN owned
      ELSE mode NOT IN ('none', 'unmonitored')
    END
    ON CONFLICT (entity_kind, entity_id) DO UPDATE SET monitor_mode = excluded.monitor_mode
  `).run({ now });
};

// The old names for LIBRARY_FOLDER are no longer read, so an install that still set one keeps
// its folder in Settings.
const keepLibraryFolderFromOldNames: Migration = (db) => {
  if (process.env.LIBRARY_FOLDER?.trim()) return;
  const folder = [
    process.env.PLAYLIST_FOLDER,
    process.env.WEEKLY_FLOW_FOLDER,
    process.env.DOWNLOAD_FOLDER,
  ].find((value) => value?.trim());
  if (!folder) return;
  db.prepare(
    `INSERT INTO settings (key, value) VALUES ('downloadFolderPath', ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE trim(settings.value) = ''`,
  ).run(path.resolve(folder.trim()));
};

const forgetFinishedUpgrades: Migration = (db) =>
  db.exec(`
    UPDATE settings SET value = json_remove(value, '$.navidrome', '$.plex', '$.jellyfin')
      WHERE key = 'integrations' AND json_valid(value) AND json_type(value) = 'object';
    DELETE FROM settings WHERE key IN (
      'lidarrConversion', 'playbackServerCleanup', 'navidromePlaylistPointers',
      'plexPlaylistPointers', 'jellyfinPlaylistPointers', 'plexConnections', 'playbackRetainedFiles'
    );
    DELETE FROM user_identities WHERE provider_type = 'plex';
    DELETE FROM jobs WHERE kind = 'playback-server-cleanup' AND state = 'pending';
  `);

const indexLibraryDownloadTargets: Migration = (db) =>
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_download_jobs_library_album_mbid
      ON download_jobs(lower(trim(album_mbid)))
      WHERE owner_type = 'library' AND album_mbid IS NOT NULL AND status IN ('pending', 'downloading');
    CREATE INDEX IF NOT EXISTS idx_download_jobs_library_artist_mbid
      ON download_jobs(lower(trim(artist_mbid)))
      WHERE owner_type = 'library' AND artist_mbid IS NOT NULL AND status IN ('pending', 'downloading');
    CREATE INDEX IF NOT EXISTS idx_download_jobs_library_track_mbid
      ON download_jobs(lower(trim(track_mbid)))
      WHERE owner_type = 'library' AND track_mbid IS NOT NULL AND upgrade_for_job_id IS NULL
        AND status IN ('pending', 'downloading', 'blocked', 'failed');
    CREATE INDEX IF NOT EXISTS idx_download_jobs_library_state_name
      ON download_jobs(lower(trim(coalesce(track_name, ''))))
      WHERE owner_type = 'library' AND upgrade_for_job_id IS NULL
        AND status IN ('pending', 'downloading', 'blocked', 'failed');
    CREATE INDEX IF NOT EXISTS idx_download_jobs_library_state_unicode_name
      ON download_jobs(id)
      WHERE owner_type = 'library' AND upgrade_for_job_id IS NULL
        AND status IN ('pending', 'downloading', 'blocked', 'failed')
        AND (track_name GLOB '*[^ -~]*' OR length(track_name) <> length(CAST(track_name AS BLOB)));
  `);

const storeLibraryReadRollups: Migration = (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS library_album_stats (
      album_id INTEGER PRIMARY KEY,
      artist_id INTEGER NOT NULL,
      release_date TEXT,
      managed INTEGER NOT NULL DEFAULT 0,
      track_count INTEGER NOT NULL DEFAULT 0,
      available_track_count INTEGER NOT NULL DEFAULT 0,
      available INTEGER NOT NULL DEFAULT 0,
      has_missing INTEGER NOT NULL DEFAULT 0,
      duration_sec INTEGER NOT NULL DEFAULT 0,
      size_on_disk INTEGER NOT NULL DEFAULT 0,
      sources TEXT,
      latest_media_created_at INTEGER NOT NULL DEFAULT 0,
      latest_available_media_created_at INTEGER NOT NULL DEFAULT 0,
      catalog_genres TEXT,
      file_genres TEXT,
      FOREIGN KEY (album_id) REFERENCES library_albums(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_library_album_stats_artist
      ON library_album_stats (artist_id, available);

    CREATE TABLE IF NOT EXISTS library_artist_stats (
      artist_id INTEGER PRIMARY KEY,
      album_count INTEGER NOT NULL DEFAULT 0,
      tracked_album_count INTEGER NOT NULL DEFAULT 0,
      available_album_count INTEGER NOT NULL DEFAULT 0,
      track_count INTEGER NOT NULL DEFAULT 0,
      visible_track_count INTEGER NOT NULL DEFAULT 0,
      available_track_count INTEGER NOT NULL DEFAULT 0,
      size_on_disk INTEGER NOT NULL DEFAULT 0,
      visible_size_on_disk INTEGER NOT NULL DEFAULT 0,
      all_size_on_disk INTEGER NOT NULL DEFAULT 0,
      sources TEXT,
      visible_sources TEXT,
      available_sources TEXT,
      friend_library_ids TEXT,
      available INTEGER NOT NULL DEFAULT 0,
      library_visible INTEGER NOT NULL DEFAULT 0,
      has_unconditional_missing_album INTEGER NOT NULL DEFAULT 0,
      min_managed_missing_release_day TEXT,
      latest_media_created_at INTEGER NOT NULL DEFAULT 0,
      latest_available_media_created_at INTEGER NOT NULL DEFAULT 0,
      latest_release_date TEXT,
      catalog_genres TEXT,
      file_genres TEXT,
      canonical_key TEXT,
      FOREIGN KEY (artist_id) REFERENCES library_artists(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS library_rollup_dirty (
      kind TEXT NOT NULL,
      entity_id INTEGER NOT NULL,
      PRIMARY KEY (kind, entity_id)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS play_track_title_stats (
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL COLLATE NOCASE,
      artist TEXT NOT NULL COLLATE NOCASE,
      play_count INTEGER NOT NULL DEFAULT 0,
      last_played_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, title, artist)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_play_track_title_stats_recent
      ON play_track_title_stats (user_id, last_played_at DESC);
  `);
};

const storePlaylistSourceVideoIds: Migration = (db) => {
  const hasColumn = db.prepare<[string, string]>(
    "SELECT 1 FROM pragma_table_info(?) WHERE name = ?",
  );
  for (const [table, column] of [
    ["playlist_tracks", "source_video_id"],
    ["download_jobs", "source_video_id"],
  ] as const) {
    if (!hasColumn.get(table, column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
    }
  }
};

const storeYoutubeMatches: Migration = (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS youtube_matches (
      track_key TEXT PRIMARY KEY,
      result TEXT NOT NULL,
      matched_at INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_youtube_matches_matched_at ON youtube_matches (matched_at);
  `);
};

const rememberUnwatchedDownloads: Migration = (db) => {
  const hasColumn = db
    .prepare("SELECT 1 FROM pragma_table_info('download_jobs') WHERE name = 'unwatched'")
    .get();
  if (!hasColumn)
    db.exec("ALTER TABLE download_jobs ADD COLUMN unwatched INTEGER NOT NULL DEFAULT 0");
};

// IDs are rowids. The last row for a listener can be an import with an older play date.
const indexLatestTastePlay: Migration = (db) =>
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_latest_taste_play ON play_events(user_id) WHERE include_in_taste = 1",
  );

// A database remembers the migrations it ran by these names. Renaming one runs it again on every
// install. The keys are the names because the build shortens function names.
export const migrations: NamedMigration[] = Object.entries({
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
  storePlaylistsInTables,
  simplifyDownloadJobState,
  dropStoredCovers,
  addJobClaimGeneration,
  indexLibraryUpdatedAt,
  storeLibraryScanReads,
  favoriteOnboardingPicks,
  retireNewsAndInbox,
  indexActiveJobs,
  markAlbumsWithChangedFiles,
  retireTicketmasterSettings,
  cacheSmartRepeatPlans,
  resetSmartRepeatPlansForBeatGraph,
  indexSmartShuffle,
  indexQueueReferences,
  repairMovedLibraryFiles,
  indexSoundGroups,
  separateUserPermissions,
  storeAudioProfiles,
  smartOrganizePlaylists,
  indexSmartPlaylists,
  trackMissedUpgrades,
  separateTasteFromHistory,
  rememberExcludedScrobbles,
  rememberEditorialImpressions,
  addPluginUserTables,
  storeLibraryCatalogGenres,
  recordPlaylistTrackAddedAt,
  scheduleSupporterPrompt,
  scopeTrackMonitoringToAlbum,
  indexSubsonicPlayAndTrackCounts,
  scopePluginDevKeys,
  indexLibraryTrackPerformers,
  unwatchUnrequestedAlbumMissingTracks,
  separateExplicitRejections,
  markSongsSavedToAlbums,
  indexAlbumGrabHistory,
  rememberAnnouncedAlbums,
  keepAlbumOwnershipInManagement,
  keepLibraryFolderFromOldNames,
  forgetFinishedUpgrades,
  indexLibraryDownloadTargets,
  storeLibraryReadRollups,
  storePlaylistSourceVideoIds,
  storeYoutubeMatches,
  rememberUnwatchedDownloads,
  indexLatestTastePlay,
}).map(([name, run]) => ({ name, run }));

const userVersion = (db: Database.Database) => Number(db.pragma("user_version", { simple: true }));

function appliedMigrations(db: Database.Database, steps: readonly NamedMigration[]) {
  const recorded = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'applied_migrations'")
    .get();
  // Up to 3.5.2, Aurral only counted migrations.
  if (!recorded) return steps.slice(0, userVersion(db)).map((step) => step.name);
  return db.prepare<[], string>("SELECT name FROM applied_migrations").pluck().all();
}

export function migrationStatus(
  db: Database.Database,
  steps: readonly NamedMigration[] = migrations,
) {
  const applied = appliedMigrations(db, steps);
  const known = new Set(steps.map((step) => step.name));
  const done = new Set(applied);
  return {
    applied,
    pending: steps.filter((step) => !done.has(step.name)),
    unknown: applied.filter((name) => !known.has(name)),
  };
}

export function migrate(db: Database.Database, steps: readonly NamedMigration[] = migrations) {
  db.transaction(() => {
    const { applied, pending } = migrationStatus(db, steps);
    db.exec("CREATE TABLE IF NOT EXISTS applied_migrations (name TEXT PRIMARY KEY) WITHOUT ROWID");
    const record = db.prepare("INSERT OR IGNORE INTO applied_migrations (name) VALUES (?)");
    for (const name of applied) record.run(name);
    for (const step of pending) {
      step.run(db);
      record.run(step.name);
    }
    // Versions up to 3.5.2 and the upgrade gate read this count.
    if (userVersion(db) < steps.length) db.pragma(`user_version = ${steps.length}`);
  }).immediate();
}
