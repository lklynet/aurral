import { isOwnOrShared } from "../../../lib/playlistOwnership.ts";
import { organizeTracks } from "./smartOrganize.ts";
import * as v from "valibot";
import { smartRecipeSchema } from "../../../lib/smartPlaylist.ts";
import { randomBytes, randomUUID } from "crypto";
import { db } from "../../config/db-sqlite.ts";
import { emitPluginEvent } from "../plugins/pluginEvents.ts";
import { getDiscoverPlaylistPreset } from "../../config/discoverPlaylistPresets.ts";
import {
  isImportProvider,
  playlistSourceKey,
  type NativeImportProvider,
} from "../../../lib/importProviders.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import { deletePlaylistArtworkState } from "../playlistArtworkState.ts";
import {
  DEFAULT_FLOW_SIZE,
  DEFAULT_SCHEDULE_TIME,
  normalizeFlowMix,
  normalizeScheduleDays,
  normalizeScheduleTime,
  normalizeTextList,
  normalizeYearBound,
  normalizeYearRange,
  type FlowSource,
} from "../../../lib/flows.ts";
import {
  buildCoreTrackIdentity,
  buildPlaylistTrackIdentity,
  dedupePlaylistTracks,
  filterMissingPlaylistTracks,
  tracksShareMembership,
  type PlaylistTrack,
  type PlaylistTrackInput,
  type SourceAddedAt,
} from "./playlistTracks.ts";
import { hasPermission } from "../../../lib/permissions.ts";
import type { RequestUser } from "../../middleware/requestUser.ts";
import type {
  FlowsRow,
  PlaylistsRevisionRow,
  PlaylistsRow,
  PlaylistTracksRow,
} from "../../db/rows.ts";

type AccessUser =
  | (Pick<RequestUser, "id"> & Partial<Pick<RequestUser, "role" | "permissions">>)
  | null
  | undefined;
type OwnedEntity = { ownerUserId?: number | null };
type SharedEntity = OwnedEntity & { memberUserIds?: readonly number[] };

type FlowMixInput = Partial<Record<FlowSource, unknown>>;

interface StoredFlow {
  id?: string;
  name?: unknown;
  ownerUserId?: unknown;
  enabled?: unknown;
  autoDownload?: unknown;
  recordHistory?: unknown;
  showInLibrary?: unknown;
  scheduleDays?: unknown;
  scheduleTime?: unknown;
  deepDive?: unknown;
  recentListening?: unknown;
  yearFrom?: unknown;
  yearTo?: unknown;
  nextRunAt?: unknown;
  lastRunAt?: unknown;
  size?: unknown;
  mix?: FlowMixInput | null;
  tags?: unknown;
  excludeTags?: unknown;
  relatedArtists?: unknown;
  discoverPresetId?: unknown;
  description?: unknown;
  lidarrFeedToken?: unknown;
  createdAt?: unknown;
}

type CreateFlowInput = StoredFlow & { name: string };

interface FlowUpdates {
  name?: string;
  size?: unknown;
  mix?: unknown;
  tags?: unknown;
  excludeTags?: unknown;
  relatedArtists?: unknown;
  scheduleDays?: unknown;
  scheduleTime?: unknown;
  deepDive?: unknown;
  recentListening?: unknown;
  recordHistory?: unknown;
  showInLibrary?: unknown;
  autoDownload?: unknown;
  yearFrom?: unknown;
  yearTo?: unknown;
}

interface StoredImportSource {
  recipe?: unknown;
  syncDescription?: unknown;
  artworkUrl?: unknown;
  provider?: unknown;
  externalId?: unknown;
  externalUsername?: unknown;
  externalName?: unknown;
  syncEnabled?: unknown;
  syncIntervalHours?: unknown;
  keepRemovedTracks?: unknown;
  lastSyncAt?: unknown;
  lastSyncFailedAt?: unknown;
  lastSyncError?: unknown;
  lastSyncTrackCount?: unknown;
}

interface StoredStaticPlaylist {
  id?: string;
  name?: unknown;
  ownerUserId?: unknown;
  memberUserIds?: unknown;
  sourceName?: unknown;
  sourceFlowId?: unknown;
  discoverPresetId?: unknown;
  description?: unknown;
  importSource?: StoredImportSource | null;
  recordHistory?: unknown;
  showTrackAvailability?: unknown;
  smartOrganize?: boolean;
  importedAt?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  tracks?: PlaylistTrackInput[];
}

export interface StaticPlaylistUpdates {
  sourceDescription?: string | null;
  name?: string;
  ownerUserId?: number | null;
  memberUserIds?: number[];
  sourceName?: string | null;
  sourceFlowId?: string | null;
  discoverPresetId?: string | null;
  description?: string | null;
  recordHistory?: unknown;
  showTrackAvailability?: unknown;
  importSource?: StoredImportSource | null;
  tracks?: PlaylistTrackInput[];
  actorUserId?: number | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

let cachedFlows: FlowConfig[] | null = null;
let cachedStaticPlaylists: StaticPlaylist[] | null = null;
let flowsCachedAt = 0;
let staticPlaylistsCachedAt = 0;
const childCacheExpired = (cachedAt: number) =>
  !!process.env.AURRAL_BACKGROUND_WORKER_GROUP && Date.now() - cachedAt >= 2000;

export function invalidateFlowPlaylistConfigCache() {
  cachedFlows = null;
  cachedStaticPlaylists = null;
  flowsCachedAt = 0;
  staticPlaylistsCachedAt = 0;
}

const parseJson = (text: string | null | undefined): unknown => {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const clampSize = (value: unknown) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_FLOW_SIZE;
  return Math.max(Math.round(n), 1);
};

const normalizeOwnerUserId = (value: unknown) => {
  if (value == null) return null;
  const userId = Number(value);
  return Number.isSafeInteger(userId) && userId > 0 ? userId : null;
};

const normalizeMemberUserIds = (value: unknown, ownerUserId: number | null) =>
  Array.isArray(value)
    ? [...new Set(value.map(normalizeOwnerUserId))].filter(
        (userId): userId is number => userId != null && userId !== ownerUserId,
      )
    : [];

const finiteNumberOrNull = (value: unknown) => {
  if (value == null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const positiveTimestampOrNull = (value: unknown) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

const trimmedOrNull = (value: unknown) => String(value || "").trim() || null;

const resolveSingleYearBoundUpdate = (
  yearFrom: number | null,
  yearTo: number | null,
  hasYearFromUpdate: boolean,
) => {
  if (yearFrom != null && yearTo != null && yearFrom > yearTo) {
    return hasYearFromUpdate ? { yearFrom, yearTo: null } : { yearFrom: null, yearTo };
  }
  return { yearFrom, yearTo };
};

const resolveYearRangeUpdate = (
  current: { yearFrom?: unknown; yearTo?: unknown } | null | undefined,
  updates: { yearFrom?: unknown; yearTo?: unknown } = {},
) => {
  const hasYearFromUpdate = Object.prototype.hasOwnProperty.call(updates, "yearFrom");
  const hasYearToUpdate = Object.prototype.hasOwnProperty.call(updates, "yearTo");
  if (hasYearFromUpdate && hasYearToUpdate) {
    return normalizeYearRange(updates.yearFrom, updates.yearTo);
  }
  const yearFrom = normalizeYearBound(hasYearFromUpdate ? updates.yearFrom : current?.yearFrom);
  const yearTo = normalizeYearBound(hasYearToUpdate ? updates.yearTo : current?.yearTo);
  if (!hasYearFromUpdate && !hasYearToUpdate) return { yearFrom, yearTo };
  return resolveSingleYearBoundUpdate(yearFrom, yearTo, hasYearFromUpdate);
};

const getDefaultScheduleDay = (timeMs = Date.now()) => new Date(timeMs).getDay();

const buildScheduledTime = (baseTimeMs: number, scheduleTime: unknown) => {
  const [hoursText, minutesText] = normalizeScheduleTime(scheduleTime).split(":");
  const candidate = new Date(baseTimeMs);
  candidate.setHours(Number(hoursText), Number(minutesText), 0, 0);
  return candidate.getTime();
};

const computeNextRunAt = (
  scheduleDays: unknown,
  scheduleTime: unknown = DEFAULT_SCHEDULE_TIME,
  fromTimeMs = Date.now(),
) => {
  const normalized = normalizeScheduleDays(scheduleDays);
  if (normalized.length === 0) {
    return buildScheduledTime(fromTimeMs + 7 * DAY_MS, scheduleTime);
  }
  for (let offset = 0; offset <= 7; offset += 1) {
    const candidateBase = fromTimeMs + offset * DAY_MS;
    const candidateTime = buildScheduledTime(candidateBase, scheduleTime);
    const candidateDay = new Date(candidateTime).getDay();
    if (normalized.includes(candidateDay) && candidateTime > fromTimeMs) {
      return candidateTime;
    }
  }
  return buildScheduledTime(fromTimeMs + 7 * DAY_MS, scheduleTime);
};

const resolvePresetDescription = (discoverPresetId: unknown) => {
  const id = String(discoverPresetId || "").trim();
  if (!id) return null;
  return getDiscoverPlaylistPreset(id)?.description || null;
};

const normalizeFlow = (flow: StoredFlow) => {
  const name = trimmedOrNull(flow.name) || "Flow";
  const { yearFrom, yearTo } = normalizeYearRange(flow.yearFrom, flow.yearTo);
  return {
    id: flow.id || randomUUID(),
    name,
    ownerUserId: normalizeOwnerUserId(flow.ownerUserId),
    enabled: flow.enabled === true,
    autoDownload: flow.autoDownload !== false,
    recordHistory: flow.recordHistory !== false,
    showInLibrary: flow.showInLibrary === true,
    scheduleDays: normalizeScheduleDays(flow.scheduleDays),
    scheduleTime: normalizeScheduleTime(flow.scheduleTime),
    deepDive: flow.deepDive === true,
    recentListening: flow.recentListening === true,
    yearFrom,
    yearTo,
    nextRunAt: finiteNumberOrNull(flow.nextRunAt),
    lastRunAt: finiteNumberOrNull(flow.lastRunAt),
    size: clampSize(flow.size),
    mix: normalizeFlowMix(flow.mix),
    tags: normalizeTextList(flow.tags),
    excludeTags: normalizeTextList(flow.excludeTags),
    relatedArtists: normalizeTextList(flow.relatedArtists),
    discoverPresetId: trimmedOrNull(flow.discoverPresetId),
    description: trimmedOrNull(flow.description) || resolvePresetDescription(flow.discoverPresetId),
    lidarrFeedToken: trimmedOrNull(flow.lidarrFeedToken),
    createdAt: finiteNumberOrNull(flow.createdAt) ?? Date.now(),
  };
};

function normalizeArtworkUrl(value: unknown, provider: string, externalId: string | null) {
  if (typeof value !== "string") return null;
  if (/^https?:\/\//i.test(value)) return value;
  const id = /^\/api\/discover\/playlists\/discovery\/([a-z0-9-]+)\/cover\?v=[a-f0-9]{20}$/.exec(
    value,
  )?.[1];
  return provider === "aurral-discovery" && id === externalId ? value : null;
}

export function isSyncedStaticPlaylist(
  playlist: Pick<StaticPlaylist, "importSource"> | null | undefined,
) {
  return playlist?.importSource?.syncEnabled === true;
}

function sourceRecipe(provider: string, recipe: unknown) {
  return provider === "smart" && v.is(smartRecipeSchema, recipe) ? recipe : undefined;
}

export function normalizeImportSource(value: StoredImportSource | null | undefined) {
  if (!value || typeof value !== "object") return null;
  const provider = String(value.provider || "").trim();
  const recipe = sourceRecipe(provider, value.recipe);
  if (!recipe && !isImportProvider(provider)) return null;
  const externalUsername = trimmedOrNull(value.externalUsername);
  const externalId = trimmedOrNull(value.externalId);
  const syncIntervalHours = Number(value.syncIntervalHours);
  const hasSync =
    value.syncEnabled !== false && Number.isFinite(syncIntervalHours) && syncIntervalHours > 0;
  return {
    provider,
    ...(recipe && { recipe }),
    externalId,
    ...(externalUsername && { externalUsername }),
    externalName: trimmedOrNull(value.externalName),
    ...(typeof value.syncDescription === "boolean" && { syncDescription: value.syncDescription }),
    artworkUrl: normalizeArtworkUrl(value.artworkUrl, provider, externalId),
    syncEnabled: hasSync,
    syncIntervalHours: hasSync ? Math.min(Math.max(Math.round(syncIntervalHours), 1), 168) : 0,
    keepRemovedTracks: value.keepRemovedTracks !== false,
    lastSyncAt: positiveTimestampOrNull(value.lastSyncAt),
    lastSyncFailedAt: positiveTimestampOrNull(value.lastSyncFailedAt),
    lastSyncError: trimmedOrNull(value.lastSyncError),
    lastSyncTrackCount: finiteNumberOrNull(value.lastSyncTrackCount),
  };
}

const assignUniqueMembershipIds = (rawTracks: PlaylistTrackInput[] | undefined) => {
  const membershipIds = new Set<string>();
  return dedupePlaylistTracks(rawTracks).map((track) => {
    const membershipId =
      track.membershipId && !membershipIds.has(track.membershipId)
        ? track.membershipId
        : randomUUID();
    membershipIds.add(membershipId);
    return { ...track, membershipId };
  });
};

const normalizeStaticPlaylist = (playlist: StoredStaticPlaylist | null | undefined) => {
  const source = playlist ?? {};
  const tracks = assignUniqueMembershipIds(source.tracks);
  const importSource = normalizeImportSource(source.importSource);
  const ownerUserId = normalizeOwnerUserId(source.ownerUserId);
  const memberUserIds = normalizeMemberUserIds(source.memberUserIds, ownerUserId);
  const createdAt = finiteNumberOrNull(source.createdAt) ?? Date.now();
  return {
    id: source.id || randomUUID(),
    name: trimmedOrNull(source.name) || "Playlist",
    ownerUserId,
    ...(memberUserIds.length > 0 && { memberUserIds }),
    sourceName: trimmedOrNull(source.sourceName),
    sourceFlowId: trimmedOrNull(source.sourceFlowId),
    discoverPresetId: trimmedOrNull(source.discoverPresetId),
    description: trimmedOrNull(source.description),
    importSource,
    smartOrganize: source.smartOrganize === true && !importSource?.syncEnabled,
    recordHistory: source.recordHistory !== false,
    showTrackAvailability: source.showTrackAvailability === true,
    importedAt: finiteNumberOrNull(source.importedAt) ?? Date.now(),
    createdAt,
    updatedAt: finiteNumberOrNull(source.updatedAt) ?? createdAt,
    tracks,
    trackCount: tracks.length,
  };
};

export type FlowConfig = ReturnType<typeof normalizeFlow>;
export type StaticPlaylist = ReturnType<typeof normalizeStaticPlaylist>;

const isSameEdit = (left: StaticPlaylist, right: StaticPlaylist) =>
  left.smartOrganize === right.smartOrganize &&
  left.name === right.name &&
  left.description === right.description &&
  left.tracks.length === right.tracks.length &&
  left.tracks.every(
    (track, index) => buildCoreTrackIdentity(track) === buildCoreTrackIdentity(right.tracks[index]),
  );

const stampEdit = (current: StaticPlaylist, next: StaticPlaylist) =>
  isSameEdit(current, next) ? next : { ...next, updatedAt: Date.now() };

const bumpRevisionStmt = db.prepare(
  "UPDATE playlists_revision SET revision = revision + 1 WHERE id = 1",
);
const readRevisionStmt = db.prepare<[], Pick<PlaylistsRevisionRow, "revision">>(
  "SELECT revision FROM playlists_revision WHERE id = 1",
);

const selectFlowsStmt = db.prepare<[], FlowsRow>(
  "SELECT * FROM flows ORDER BY position, created_at, id",
);
const selectFlowByIdStmt = db.prepare<[string], FlowsRow>("SELECT * FROM flows WHERE id = ?");
const selectDueFlowsStmt = db.prepare<[number], FlowsRow>(
  "SELECT * FROM flows WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY position, created_at, id",
);
const nextFlowPositionStmt = db.prepare<[], { next_pos: number }>(
  "SELECT coalesce(max(position), -1) + 1 AS next_pos FROM flows",
);
const upsertFlowStmt = db.prepare(`
  INSERT INTO flows (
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
  ON CONFLICT(id) DO UPDATE SET
    name = excluded.name,
    owner_user_id = excluded.owner_user_id,
    enabled = excluded.enabled,
    auto_download = excluded.auto_download,
    record_history = excluded.record_history,
    show_in_library = excluded.show_in_library,
    schedule_days_json = excluded.schedule_days_json,
    schedule_time = excluded.schedule_time,
    deep_dive = excluded.deep_dive,
    recent_listening = excluded.recent_listening,
    year_from = excluded.year_from,
    year_to = excluded.year_to,
    next_run_at = excluded.next_run_at,
    last_run_at = excluded.last_run_at,
    size = excluded.size,
    mix_json = excluded.mix_json,
    tags_json = excluded.tags_json,
    exclude_tags_json = excluded.exclude_tags_json,
    related_artists_json = excluded.related_artists_json,
    discover_preset_id = excluded.discover_preset_id,
    description = excluded.description,
    lidarr_feed_token = excluded.lidarr_feed_token,
    created_at = excluded.created_at
`);
const deleteFlowStmt = db.prepare<[string]>("DELETE FROM flows WHERE id = ?");
const deleteAllFlowsStmt = db.prepare("DELETE FROM flows");

type PlaylistWithMembersRow = PlaylistsRow & { members_json: string | null };

const selectPlaylistsStmt = db.prepare<[], PlaylistWithMembersRow>(`
  SELECT p.*,
    (SELECT json_group_array(m.user_id) FROM playlist_members AS m WHERE m.playlist_id = p.id) AS members_json
  FROM playlists AS p
  ORDER BY p.position, p.created_at, p.id
`);
const selectPlaylistByIdStmt = db.prepare<[string], PlaylistWithMembersRow>(`
  SELECT p.*,
    (SELECT json_group_array(m.user_id) FROM playlist_members AS m WHERE m.playlist_id = p.id) AS members_json
  FROM playlists AS p
  WHERE p.id = ?
`);
const selectAllTracksStmt = db.prepare<[], PlaylistTracksRow>(
  "SELECT * FROM playlist_tracks ORDER BY playlist_id, position",
);
const selectTracksByPlaylistStmt = db.prepare<[string], PlaylistTracksRow>(
  "SELECT * FROM playlist_tracks WHERE playlist_id = ? ORDER BY position",
);
const nextPlaylistPositionStmt = db.prepare<[], { next_pos: number }>(
  "SELECT coalesce(max(position), -1) + 1 AS next_pos FROM playlists",
);
const upsertPlaylistStmt = db.prepare(`
  INSERT INTO playlists (
    id, name, owner_user_id, source_name, source_flow_id, discover_preset_id,
    description, import_source_json, record_history, show_track_availability,
    imported_at, created_at, updated_at, position, smart_organize
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    name = excluded.name,
    owner_user_id = excluded.owner_user_id,
    source_name = excluded.source_name,
    source_flow_id = excluded.source_flow_id,
    discover_preset_id = excluded.discover_preset_id,
    description = excluded.description,
    import_source_json = excluded.import_source_json,
    record_history = excluded.record_history,
    show_track_availability = excluded.show_track_availability,
    smart_organize = excluded.smart_organize,
    imported_at = excluded.imported_at,
    created_at = excluded.created_at,
    updated_at = excluded.updated_at
`);
const deleteMembersForPlaylistStmt = db.prepare<[string]>(
  "DELETE FROM playlist_members WHERE playlist_id = ?",
);
const insertMembersBatchStmt = db.prepare<[string, string]>(`
  INSERT OR IGNORE INTO playlist_members (playlist_id, user_id)
  SELECT ?, CAST(value AS INTEGER) FROM json_each(?)
`);
const deleteTracksForPlaylistStmt = db.prepare<[string]>(
  "DELETE FROM playlist_tracks WHERE playlist_id = ?",
);
const insertTracksBatchStmt = db.prepare<[string, string]>(`
  INSERT INTO playlist_tracks (
    membership_id, playlist_id, position, library_track_id, library_album_id,
    canonical_job_id, artist_name, track_name, album_name, artist_mbid, album_mbid,
    track_mbid, release_mbid, release_year, duration_ms, track_number, disc_number,
    artist_aliases_json, reason, added_by_user_id, smart_pending, added_at,
    source_video_id, matched_file_id
  )
  SELECT
    json_extract(value, '$.membershipId'),
    ?,
    json_extract(value, '$.position'),
    json_extract(value, '$.libraryTrackId'),
    json_extract(value, '$.libraryAlbumId'),
    json_extract(value, '$.canonicalJobId'),
    json_extract(value, '$.artistName'),
    json_extract(value, '$.trackName'),
    json_extract(value, '$.albumName'),
    json_extract(value, '$.artistMbid'),
    json_extract(value, '$.albumMbid'),
    json_extract(value, '$.trackMbid'),
    json_extract(value, '$.releaseMbid'),
    json_extract(value, '$.releaseYear'),
    json_extract(value, '$.durationMs'),
    json_extract(value, '$.trackNumber'),
    json_extract(value, '$.discNumber'),
    json_extract(value, '$.artistAliasesJson'),
    json_extract(value, '$.reason'),
    json_extract(value, '$.addedByUserId'),
    json_extract(value, '$.smartPending'),
    json_extract(value, '$.addedAt'),
    json_extract(value, '$.sourceVideoId'),
    json_extract(value, '$.matchedFileId')
  FROM json_each(?)
`);
const deletePlaylistStmt = db.prepare<[string]>("DELETE FROM playlists WHERE id = ?");
const deleteAllPlaylistsStmt = db.prepare("DELETE FROM playlists");

const hasLibraryTrackStmt = db.prepare<[number], { 1: number }>(
  "SELECT 1 FROM library_tracks WHERE id = ?",
);
const hasLibraryAlbumStmt = db.prepare<[number], { 1: number }>(
  "SELECT 1 FROM library_albums WHERE id = ?",
);
const existingLibraryTracksStmt = db.prepare<[string], { id: number }>(
  "SELECT id FROM library_tracks WHERE id IN (SELECT value FROM json_each(?))",
);
const existingLibraryAlbumsStmt = db.prepare<[string], { id: number }>(
  "SELECT id FROM library_albums WHERE id IN (SELECT value FROM json_each(?))",
);
const libraryMediaByJobsStmt = db.prepare<
  [string],
  { job_id: string; track_id: number; album_id: number | null }
>(`
  SELECT job.id AS job_id, media.track_id, media.album_id
  FROM json_each(?) AS wanted
  JOIN download_jobs AS job ON job.id = wanted.value AND job.final_path IS NOT NULL
  JOIN library_media_files AS media ON media.path = job.final_path AND media.available = 1
  ORDER BY job.id, (media.source != 'flow') DESC, (media.source = 'aurral') DESC, media.id
`);
const linkLibraryTrackForJobStmt = db.prepare<[number, number | null, string]>(`
  UPDATE playlist_tracks
  SET library_track_id = ?, library_album_id = coalesce(?, library_album_id)
  WHERE canonical_job_id = ?
`);
const replaceLibraryTrackForJobStmt = db.prepare<[number, number | null, string]>(`
  UPDATE playlist_tracks
  SET library_track_id = ?, library_album_id = ?
  WHERE canonical_job_id = ?
`);
const reconcileUnlinkedLibraryTracksStmt = db.prepare(`
  UPDATE playlist_tracks
  SET library_track_id = (
        SELECT media.track_id
        FROM download_jobs AS job
        JOIN library_media_files AS media ON media.path = job.final_path AND media.available = 1
        WHERE job.id = playlist_tracks.canonical_job_id AND job.final_path IS NOT NULL
        ORDER BY (media.source != 'flow') DESC, (media.source = 'aurral') DESC, media.id
        LIMIT 1
      ),
      library_album_id = coalesce(
        (
          SELECT media.album_id
          FROM download_jobs AS job
          JOIN library_media_files AS media ON media.path = job.final_path AND media.available = 1
          WHERE job.id = playlist_tracks.canonical_job_id AND job.final_path IS NOT NULL
          ORDER BY (media.source != 'flow') DESC, (media.source = 'aurral') DESC, media.id
          LIMIT 1
        ),
        library_album_id
      )
  WHERE library_track_id IS NULL
    AND canonical_job_id IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM download_jobs AS job
      JOIN library_media_files AS media ON media.path = job.final_path AND media.available = 1
      WHERE job.id = playlist_tracks.canonical_job_id AND job.final_path IS NOT NULL
    )
`);
const mediaFileAtLibraryRowsStmt = db.prepare<[number, number], { 1: number }>(
  `SELECT 1 FROM library_media_files
   WHERE track_id = ? AND album_id = ? AND available = 1 AND source NOT IN ('flow', 'friend')
   LIMIT 1`,
);
const mediaFileAtLibraryTrackStmt = db.prepare<[number], { 1: number }>(
  `SELECT 1 FROM library_media_files
   WHERE track_id = ? AND available = 1 AND source NOT IN ('flow', 'friend')
   LIMIT 1`,
);
const moveRefiledPlaylistTracksStmt = db.prepare<[number, number, number, number]>(`
  UPDATE playlist_tracks
  SET library_track_id = ?, library_album_id = ?
  WHERE library_track_id = ? AND library_album_id = ?
`);
const moveRefiledUnpinnedPlaylistTracksStmt = db.prepare<[number, number]>(`
  UPDATE playlist_tracks
  SET library_track_id = ?
  WHERE library_track_id = ? AND library_album_id IS NULL
`);
const repointPlaylistTrackStmt = db.prepare<[number, number]>(`
  UPDATE playlist_tracks
  SET library_track_id = ?
  WHERE library_track_id = ?
`);
const repointPlaylistAlbumTrackStmt = db.prepare<[number, number, number]>(`
  UPDATE playlist_tracks
  SET library_track_id = ?
  WHERE library_track_id = ? AND library_album_id = ?
`);
const repointPlaylistAlbumStmt = db.prepare<[number, number]>(`
  UPDATE playlist_tracks
  SET library_album_id = ?
  WHERE library_album_id = ?
`);

function rowToFlow(row: FlowsRow): FlowConfig {
  const rawMix = parseJson(row.mix_json);
  return {
    id: row.id || "",
    name: row.name,
    ownerUserId: row.owner_user_id,
    enabled: row.enabled === 1,
    autoDownload: row.auto_download === 1,
    recordHistory: row.record_history === 1,
    showInLibrary: row.show_in_library === 1,
    scheduleDays: normalizeScheduleDays(parseJson(row.schedule_days_json)),
    scheduleTime: normalizeScheduleTime(row.schedule_time),
    deepDive: row.deep_dive === 1,
    recentListening: row.recent_listening === 1,
    yearFrom: row.year_from,
    yearTo: row.year_to,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    size: row.size,
    mix: normalizeFlowMix(isRecord(rawMix) ? rawMix : null),
    tags: normalizeTextList(parseJson(row.tags_json)),
    excludeTags: normalizeTextList(parseJson(row.exclude_tags_json)),
    relatedArtists: normalizeTextList(parseJson(row.related_artists_json)),
    discoverPresetId: row.discover_preset_id,
    description: row.description || resolvePresetDescription(row.discover_preset_id),
    lidarrFeedToken: row.lidarr_feed_token,
    createdAt: row.created_at,
  };
}

function rowOptionalTrackFields(row: PlaylistTracksRow) {
  return {
    ...(row.release_mbid && UUID_REGEX.test(row.release_mbid) && { releaseMbid: row.release_mbid }),
    ...(row.track_number != null && row.track_number > 0 && { trackNumber: row.track_number }),
    ...(row.disc_number != null && row.disc_number > 0 && { discNumber: row.disc_number }),
    ...(row.canonical_job_id && { canonicalJobId: row.canonical_job_id }),
    ...(row.library_track_id != null && { libraryTrackId: row.library_track_id }),
    ...(row.library_album_id != null && { libraryAlbumId: row.library_album_id }),
    ...(row.added_by_user_id != null && { addedByUserId: row.added_by_user_id }),
    ...(row.added_at != null && { addedAt: row.added_at }),
  };
}

function rowToTrack(row: PlaylistTracksRow): PlaylistTrack & { membershipId: string } {
  const parsedAliases = parseJson(row.artist_aliases_json);
  const artistAliases = Array.isArray(parsedAliases)
    ? parsedAliases.map((entry) => String(entry || "").trim()).filter(Boolean)
    : [];
  return {
    artistName: row.artist_name,
    trackName: row.track_name,
    albumName: row.album_name,
    artistMbid: row.artist_mbid,
    albumMbid: row.album_mbid,
    trackMbid: row.track_mbid,
    releaseYear: row.release_year,
    durationMs: row.duration_ms,
    artistAliases,
    reason: row.reason,
    membershipId: row.membership_id || randomUUID(),
    ...(row.source_video_id && { sourceVideoId: row.source_video_id }),
    ...(row.matched_file_id && { matchedFileId: row.matched_file_id }),
    ...rowOptionalTrackFields(row),
  };
}

export function parseImportSource(json: string | null) {
  const raw = parseJson(json);
  return isRecord(raw) ? normalizeImportSource(raw) : null;
}

function playlistDetails(row: PlaylistWithMembersRow) {
  const parsedMembers = parseJson(row.members_json);
  const memberUserIds = Array.isArray(parsedMembers)
    ? parsedMembers.filter((id): id is number => typeof id === "number" && Number.isSafeInteger(id))
    : [];
  const importSource = parseImportSource(row.import_source_json);
  return {
    id: row.id || "",
    name: row.name,
    ownerUserId: row.owner_user_id,
    ...(memberUserIds.length > 0 && { memberUserIds }),
    sourceName: row.source_name,
    sourceFlowId: row.source_flow_id,
    discoverPresetId: row.discover_preset_id,
    description: trimmedOrNull(row.description ?? resolvePresetDescription(row.discover_preset_id)),
    importSource,
    recordHistory: row.record_history === 1,
    showTrackAvailability: row.show_track_availability === 1,
    smartOrganize: row.smart_organize === 1,
    importedAt: row.imported_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToStaticPlaylist(
  row: PlaylistWithMembersRow,
  tracks: (PlaylistTrack & { membershipId: string })[],
): StaticPlaylist {
  return {
    ...playlistDetails(row),
    tracks,
    trackCount: tracks.length,
  };
}

function writeFlowRow(flow: FlowConfig, position: number) {
  upsertFlowStmt.run(
    flow.id,
    flow.name,
    flow.ownerUserId,
    flow.enabled ? 1 : 0,
    flow.autoDownload ? 1 : 0,
    flow.recordHistory ? 1 : 0,
    flow.showInLibrary ? 1 : 0,
    JSON.stringify(flow.scheduleDays),
    flow.scheduleTime,
    flow.deepDive ? 1 : 0,
    flow.recentListening ? 1 : 0,
    flow.yearFrom,
    flow.yearTo,
    flow.nextRunAt,
    flow.lastRunAt,
    flow.size,
    JSON.stringify(flow.mix),
    JSON.stringify(flow.tags),
    JSON.stringify(flow.excludeTags),
    JSON.stringify(flow.relatedArtists),
    flow.discoverPresetId,
    flow.description,
    flow.lidarrFeedToken,
    flow.createdAt,
    position,
  );
}

function resolveLibraryLinks(tracks: StaticPlaylist["tracks"]) {
  const explicitTrackIds = [
    ...new Set(
      tracks.map((track) => track.libraryTrackId).filter((id): id is number => id != null),
    ),
  ];
  const explicitAlbumIds = [
    ...new Set(
      tracks.map((track) => track.libraryAlbumId).filter((id): id is number => id != null),
    ),
  ];
  const validTrackIds = explicitTrackIds.length
    ? new Set(existingLibraryTracksStmt.all(JSON.stringify(explicitTrackIds)).map((r) => r.id))
    : new Set<number>();
  const validAlbumIds = explicitAlbumIds.length
    ? new Set(existingLibraryAlbumsStmt.all(JSON.stringify(explicitAlbumIds)).map((r) => r.id))
    : new Set<number>();
  const jobIdsToLookup = [
    ...new Set(
      tracks.flatMap((track) =>
        !(track.libraryTrackId != null && validTrackIds.has(track.libraryTrackId)) &&
        track.canonicalJobId
          ? [track.canonicalJobId]
          : [],
      ),
    ),
  ];
  const mediaByJob = new Map<string, { trackId: number; albumId: number | null }>();
  if (jobIdsToLookup.length) {
    for (const row of libraryMediaByJobsStmt.all(JSON.stringify(jobIdsToLookup))) {
      if (!mediaByJob.has(row.job_id)) {
        mediaByJob.set(row.job_id, { trackId: row.track_id, albumId: row.album_id });
      }
    }
  }
  return tracks.map((track) => {
    let libraryTrackId =
      track.libraryTrackId != null && validTrackIds.has(track.libraryTrackId)
        ? track.libraryTrackId
        : null;
    let libraryAlbumId =
      track.libraryAlbumId != null && validAlbumIds.has(track.libraryAlbumId)
        ? track.libraryAlbumId
        : null;
    if (libraryTrackId == null && track.canonicalJobId) {
      const linked = mediaByJob.get(track.canonicalJobId);
      if (linked) {
        libraryTrackId = linked.trackId;
        libraryAlbumId = linked.albumId;
      }
    }
    const linked = { ...track };
    if (libraryTrackId != null) linked.libraryTrackId = libraryTrackId;
    else delete linked.libraryTrackId;
    if (libraryAlbumId != null) linked.libraryAlbumId = libraryAlbumId;
    else delete linked.libraryAlbumId;
    return linked;
  });
}

function preparePlaylistOrder(playlist: StaticPlaylist, wasEnabled: boolean) {
  const linked = resolveLibraryLinks(playlist.tracks);
  const organized = playlist.smartOrganize ? organizeTracks(playlist.id, linked, wasEnabled) : null;
  const savedTracks = organized?.tracks ?? linked;
  const updatedAt = savedTracks.some((track, i) => track !== linked[i])
    ? Date.now()
    : playlist.updatedAt;
  return { savedTracks, updatedAt, pending: organized?.pending };
}

function writeStaticPlaylistRow(playlist: StaticPlaylist, position: number, wasEnabled = false) {
  const { savedTracks, updatedAt, pending } = preparePlaylistOrder(playlist, wasEnabled);
  upsertPlaylistStmt.run(
    playlist.id,
    playlist.name,
    playlist.ownerUserId,
    playlist.sourceName,
    playlist.sourceFlowId,
    playlist.discoverPresetId,
    playlist.description ?? (playlist.discoverPresetId ? "" : null),
    playlist.importSource ? JSON.stringify(playlist.importSource) : null,
    playlist.recordHistory ? 1 : 0,
    playlist.showTrackAvailability ? 1 : 0,
    playlist.importedAt,
    playlist.createdAt,
    updatedAt,
    position,
    Number(playlist.smartOrganize),
  );
  deleteMembersForPlaylistStmt.run(playlist.id);
  if (playlist.memberUserIds?.length) {
    insertMembersBatchStmt.run(playlist.id, JSON.stringify(playlist.memberUserIds));
  }
  deleteTracksForPlaylistStmt.run(playlist.id);
  if (savedTracks.length) {
    const batch = savedTracks.map((track, trackPosition) => {
      return {
        membershipId: track.membershipId,
        smartPending: Number(pending?.has(track.membershipId) ?? false),
        position: trackPosition,
        libraryTrackId: track.libraryTrackId ?? null,
        libraryAlbumId: track.libraryAlbumId ?? null,
        canonicalJobId: track.canonicalJobId ?? null,
        artistName: track.artistName,
        trackName: track.trackName,
        albumName: track.albumName,
        artistMbid: track.artistMbid,
        albumMbid: track.albumMbid,
        trackMbid: track.trackMbid,
        releaseMbid: track.releaseMbid ?? null,
        releaseYear: track.releaseYear,
        durationMs: track.durationMs,
        trackNumber: track.trackNumber ?? null,
        discNumber: track.discNumber ?? null,
        artistAliasesJson: JSON.stringify(track.artistAliases),
        reason: track.reason,
        addedByUserId: track.addedByUserId ?? null,
        addedAt: track.addedAt ?? null,
        sourceVideoId: track.sourceVideoId ?? null,
        matchedFileId: track.matchedFileId,
      };
    });
    insertTracksBatchStmt.run(playlist.id, JSON.stringify(batch));
  }
  return { ...playlist, updatedAt, tracks: savedTracks, trackCount: savedTracks.length };
}

const saveFlowTx = db.transaction((flow: FlowConfig) => {
  const existing = selectFlowByIdStmt.get(flow.id);
  const position = existing ? existing.position : (nextFlowPositionStmt.get()?.next_pos ?? 0);
  writeFlowRow(flow, position);
  bumpRevisionStmt.run();
  invalidateFlowPlaylistConfigCache();
});

const replaceFlowsTx = db.transaction((rawFlows: readonly StoredFlow[]) => {
  deleteAllFlowsStmt.run();
  rawFlows.map(normalizeFlow).forEach((flow, position) => writeFlowRow(flow, position));
  bumpRevisionStmt.run();
  invalidateFlowPlaylistConfigCache();
});

const saveStaticPlaylistTx = db.transaction((playlist: StaticPlaylist) => {
  const existing = selectPlaylistByIdStmt.get(playlist.id);
  const position = existing ? existing.position : (nextPlaylistPositionStmt.get()?.next_pos ?? 0);
  const saved = writeStaticPlaylistRow(playlist, position, existing?.smart_organize === 1);
  bumpRevisionStmt.run();
  if (cachedStaticPlaylists) {
    const idx = cachedStaticPlaylists.findIndex((entry) => entry.id === saved.id);
    cachedStaticPlaylists =
      idx >= 0
        ? cachedStaticPlaylists.map((entry, i) => (i === idx ? saved : entry))
        : [...cachedStaticPlaylists, saved];
    staticPlaylistsCachedAt = Date.now();
  }
  return saved;
});

const replaceStaticPlaylistsTx = db.transaction((rawPlaylists: readonly StoredStaticPlaylist[]) => {
  deleteAllPlaylistsStmt.run();
  rawPlaylists
    .map(normalizeStaticPlaylist)
    .forEach((playlist, position) => writeStaticPlaylistRow(playlist, position));
  bumpRevisionStmt.run();
  invalidateFlowPlaylistConfigCache();
});

const canUserAccessOwnerScopedEntity = (user: AccessUser, ownerUserId: number | null) => {
  if (user?.role === "admin") return true;
  if (!user || ownerUserId == null) return false;
  return Number(user.id) === Number(ownerUserId);
};

const addedBy = (playlist: StaticPlaylist, actorUserId: number | null | undefined) =>
  actorUserId != null && actorUserId !== playlist.ownerUserId ? actorUserId : null;

// Only the store sets addedAt, and it never reads one from its input.
const addedAtFor = (
  previous: { addedAt?: number } | undefined,
  sourceAddedAt: SourceAddedAt | undefined,
  now: number,
) => {
  if (previous?.addedAt) return previous.addedAt;
  if (typeof sourceAddedAt === "number") return sourceAddedAt;
  if (sourceAddedAt === "unknown" || previous) return undefined;
  return now;
};

const stampAddedAt = <T extends { addedAt?: number; sourceAddedAt?: SourceAddedAt }>(
  previous: { addedAt?: number } | undefined,
  { addedAt: _, sourceAddedAt, ...track }: T,
  now: number,
) => {
  const addedAt = addedAtFor(previous, sourceAddedAt, now);
  return { ...track, ...(addedAt && { addedAt }) };
};

const isOwnedByUser = (entity: OwnedEntity | null | undefined, userId: number | null) =>
  Number(entity?.ownerUserId) === Number(userId);

const pickBoolean = (value: unknown, fallback: boolean) =>
  typeof value === "boolean" ? value : fallback;

function mergeFlowPatch(current: FlowConfig, patch: FlowUpdates) {
  return {
    name: patch.name ?? current.name,
    size: patch.size ?? current.size,
    mix: patch.mix ?? current.mix,
    tags: patch.tags ?? current.tags,
    excludeTags: patch.excludeTags ?? current.excludeTags,
    relatedArtists: patch.relatedArtists ?? current.relatedArtists,
    scheduleDays: patch.scheduleDays ?? current.scheduleDays,
    scheduleTime: patch.scheduleTime ?? current.scheduleTime,
    deepDive: pickBoolean(patch.deepDive, current.deepDive),
    recentListening: pickBoolean(patch.recentListening, current.recentListening),
    recordHistory: pickBoolean(patch.recordHistory, current.recordHistory),
    showInLibrary: pickBoolean(patch.showInLibrary, current.showInLibrary),
    autoDownload: pickBoolean(patch.autoDownload, current.autoDownload),
  };
}

function flowScheduleChanged(
  currentDays: number[],
  currentTime: string,
  nextDays: number[],
  nextTime: string,
) {
  return (
    currentDays.length !== nextDays.length ||
    currentDays.some((day, idx) => day !== nextDays[idx]) ||
    currentTime !== nextTime
  );
}

function mergePlaylistDescription(current: StaticPlaylist, patch: StaticPlaylistUpdates) {
  const source = patch.importSource === undefined ? current.importSource : patch.importSource;
  const syncDescription =
    patch.description === undefined &&
    (current.importSource?.syncDescription ?? !current.description);
  let description = current.description;
  if (patch.description !== undefined) description = patch.description;
  else if (syncDescription && patch.sourceDescription !== undefined)
    description = patch.sourceDescription;
  return { description, importSource: source && { ...source, syncDescription } };
}

function mergeStaticPlaylistPatch(current: StaticPlaylist, patch: StaticPlaylistUpdates) {
  return {
    ...mergePlaylistDescription(current, patch),
    name: patch.name ?? current.name,
    ownerUserId: patch.ownerUserId !== undefined ? patch.ownerUserId : current.ownerUserId,
    memberUserIds: patch.memberUserIds ?? current.memberUserIds,
    sourceName: patch.sourceName ?? current.sourceName,
    recordHistory: pickBoolean(patch.recordHistory, current.recordHistory),
    showTrackAvailability: patch.showTrackAvailability ?? current.showTrackAvailability,
    sourceFlowId: patch.sourceFlowId ?? current.sourceFlowId,
    discoverPresetId: patch.discoverPresetId ?? current.discoverPresetId,
  };
}

// A client saving an unchanged playlist entry doesn't supply the server's file ID.
function matchedFileForUpdate(track: PlaylistTrack, previous?: PlaylistTrack) {
  if (track.matchedFileId || !previous?.matchedFileId) return track.matchedFileId;
  return previous.sourceVideoId === track.sourceVideoId &&
    previous.libraryTrackId === track.libraryTrackId &&
    previous.libraryAlbumId === track.libraryAlbumId &&
    previous.durationMs === track.durationMs
    ? previous.matchedFileId
    : undefined;
}

function mergeStaticPlaylistTracks(
  current: StaticPlaylist,
  incomingTracks: PlaylistTrackInput[],
  actorUserId: number | null | undefined,
) {
  const now = Date.now();
  // Both exact and core matches share this prefix, even when a tag contains the separator.
  const artistAndTitle = (track: PlaylistTrack) =>
    buildPlaylistTrackIdentity(track).split("\u0001", 2).join("\u0001");
  const candidates = Map.groupBy(current.tracks, artistAndTitle);
  return dedupePlaylistTracks(incomingTracks).map((track) => {
    const previous = candidates
      .get(artistAndTitle(track))
      ?.find(
        (entry) =>
          entry.canonicalJobId === track.canonicalJobId && tracksShareMembership(entry, track),
      );
    return stampAddedAt(
      previous,
      {
        ...track,
        matchedFileId: matchedFileForUpdate(track, previous),
        libraryTrackId: track.libraryTrackId ?? previous?.libraryTrackId,
        libraryAlbumId: track.libraryAlbumId ?? previous?.libraryAlbumId,
        membershipId: previous?.membershipId || randomUUID(),
        addedByUserId:
          track.addedByUserId ??
          (previous ? previous.addedByUserId : addedBy(current, actorUserId)),
      },
      now,
    );
  });
}

export const flowPlaylistConfig = {
  getRevision() {
    return readRevisionStmt.get()?.revision ?? 0;
  },

  replaceFlows(flows: unknown) {
    const list = Array.isArray(flows) ? flows.filter(isRecord) : [];
    replaceFlowsTx(list);
  },

  replaceStaticPlaylists(playlists: unknown) {
    const list = Array.isArray(playlists) ? playlists.filter(isRecord) : [];
    replaceStaticPlaylistsTx(list);
  },

  linkLibraryTrackForJob(
    canonicalJobId: string | null | undefined,
    libraryTrackId: number | null | undefined,
    libraryAlbumId: number | null | undefined = null,
  ) {
    const jobId = String(canonicalJobId || "").trim();
    if (!jobId || !libraryTrackId || !hasLibraryTrackStmt.get(libraryTrackId)) return 0;
    const validAlbumId =
      libraryAlbumId && hasLibraryAlbumStmt.get(libraryAlbumId) ? libraryAlbumId : null;
    const result = linkLibraryTrackForJobStmt.run(libraryTrackId, validAlbumId, jobId);
    if (result.changes > 0) {
      bumpRevisionStmt.run();
      invalidateFlowPlaylistConfigCache();
    }
    return result.changes;
  },

  replaceLibraryTrackForJob(
    canonicalJobId: string | null | undefined,
    libraryTrackId: number | null | undefined,
    libraryAlbumId: number | null | undefined = null,
    { invalidateCache = true }: { invalidateCache?: boolean } = {},
  ) {
    const jobId = String(canonicalJobId || "").trim();
    if (!jobId || !libraryTrackId || !hasLibraryTrackStmt.get(libraryTrackId)) return 0;
    const validAlbumId =
      libraryAlbumId && hasLibraryAlbumStmt.get(libraryAlbumId) ? libraryAlbumId : null;
    const result = replaceLibraryTrackForJobStmt.run(libraryTrackId, validAlbumId, jobId);
    if (result.changes > 0) {
      bumpRevisionStmt.run();
      if (invalidateCache) invalidateFlowPlaylistConfigCache();
    }
    return result.changes;
  },

  reconcileUnlinkedLibraryTracks() {
    const result = reconcileUnlinkedLibraryTracksStmt.run();
    if (result.changes > 0) {
      bumpRevisionStmt.run();
      invalidateFlowPlaylistConfigCache();
    }
    return result.changes;
  },

  moveRefiledLibraryFileReferences({
    fromTrackId,
    fromAlbumId,
    toTrackId,
    toAlbumId,
  }: {
    fromTrackId: number;
    fromAlbumId: number | null;
    toTrackId: number;
    toAlbumId: number;
  }) {
    let changes = 0;
    if (
      fromAlbumId != null &&
      (fromTrackId !== toTrackId || fromAlbumId !== toAlbumId) &&
      !mediaFileAtLibraryRowsStmt.get(fromTrackId, fromAlbumId)
    ) {
      changes += moveRefiledPlaylistTracksStmt.run(
        toTrackId,
        toAlbumId,
        fromTrackId,
        fromAlbumId,
      ).changes;
    }
    if (fromTrackId !== toTrackId && !mediaFileAtLibraryTrackStmt.get(fromTrackId)) {
      changes += moveRefiledUnpinnedPlaylistTracksStmt.run(toTrackId, fromTrackId).changes;
    }
    if (changes > 0) {
      bumpRevisionStmt.run();
      invalidateFlowPlaylistConfigCache();
    }
    return changes;
  },

  repointLibraryTrack(fromTrackId: number, toTrackId: number, albumId?: number | null) {
    if (fromTrackId === toTrackId) return 0;
    const result =
      albumId != null
        ? repointPlaylistAlbumTrackStmt.run(toTrackId, fromTrackId, albumId)
        : repointPlaylistTrackStmt.run(toTrackId, fromTrackId);
    if (result.changes > 0) {
      bumpRevisionStmt.run();
      invalidateFlowPlaylistConfigCache();
    }
    return result.changes;
  },

  repointLibraryAlbum(fromAlbumId: number, toAlbumId: number) {
    if (fromAlbumId === toAlbumId) return 0;
    const result = repointPlaylistAlbumStmt.run(toAlbumId, fromAlbumId);
    if (result.changes > 0) {
      bumpRevisionStmt.run();
      invalidateFlowPlaylistConfigCache();
    }
    return result.changes;
  },

  canUserAccessFlow<T extends OwnedEntity>(user: AccessUser, flow: T | null | undefined) {
    if (user?.permissions && !hasPermission(user, "accessFlows")) return false;
    return canUserAccessOwnerScopedEntity(user, flow?.ownerUserId ?? null);
  },

  canUserAccessStaticPlaylist(user: AccessUser, playlist: SharedEntity | null | undefined) {
    if (user?.permissions && !hasPermission(user, "accessPlaylists")) return false;
    if (canUserAccessOwnerScopedEntity(user, playlist?.ownerUserId ?? null)) return true;
    return !!user && !!playlist?.memberUserIds?.includes(Number(user.id));
  },

  canUserManageStaticPlaylist(user: AccessUser, playlist: OwnedEntity | null | undefined) {
    if (user?.permissions && !hasPermission(user, "accessPlaylists")) return false;
    return canUserAccessOwnerScopedEntity(user, playlist?.ownerUserId ?? null);
  },

  getFlows() {
    if (cachedFlows && !childCacheExpired(flowsCachedAt)) {
      return cachedFlows;
    }
    flowsCachedAt = Date.now();
    cachedFlows = selectFlowsStmt.all().map(rowToFlow);
    return cachedFlows;
  },

  getFlowsForUser(user: AccessUser) {
    return this.getFlows().filter((flow) => this.canUserAccessFlow(user, flow));
  },

  getListedFlows(user: AccessUser) {
    return this.getFlowsForUser(user).filter((flow) => isOwnOrShared(user?.id, flow.ownerUserId));
  },

  getFlowsOwnedByUser(userId: number | null) {
    return this.getFlows().filter((flow) => isOwnedByUser(flow, userId));
  },

  getFlow(flowId: string | null | undefined) {
    const id = String(flowId || "").trim();
    if (!id) return null;
    if (cachedFlows && !childCacheExpired(flowsCachedAt)) {
      return cachedFlows.find((flow) => flow.id === id) ?? null;
    }
    const row = selectFlowByIdStmt.get(id);
    return row ? rowToFlow(row) : null;
  },

  getFlowForUser(user: AccessUser, flowId: string) {
    const flow = this.getFlow(flowId);
    return this.canUserAccessFlow(user, flow) ? flow : null;
  },

  ensureLidarrFeedToken(flowId: string) {
    const current = this.getFlow(flowId);
    if (!current) return null;
    if (current.lidarrFeedToken) return current;
    const next = normalizeFlow({
      ...current,
      lidarrFeedToken: randomBytes(24).toString("hex"),
    });
    saveFlowTx(next);
    return next;
  },

  isEnabled(flowId: string) {
    const flow = this.getFlow(flowId);
    return flow?.enabled === true;
  },

  createFlow({
    name,
    mix,
    size,
    deepDive,
    recentListening,
    recordHistory,
    autoDownload,
    yearFrom,
    yearTo,
    tags,
    excludeTags,
    relatedArtists,
    scheduleDays,
    scheduleTime,
    ownerUserId = null,
    discoverPresetId = null,
    description = null,
  }: CreateFlowInput) {
    const normalizedOwnerUserId = normalizeOwnerUserId(ownerUserId);
    const flow = normalizeFlow({
      id: randomUUID(),
      name,
      mix,
      size,
      deepDive,
      recentListening,
      yearFrom,
      yearTo,
      tags,
      excludeTags,
      relatedArtists,
      discoverPresetId,
      description,
      recordHistory,
      autoDownload,
      scheduleDays,
      scheduleTime,
      ownerUserId: normalizedOwnerUserId,
      enabled: false,
      nextRunAt: null,
      lastRunAt: null,
    });
    saveFlowTx(flow);
    emitPluginEvent("playlist.created", {
      playlist: {
        id: flow.id,
        name: flow.name,
        kind: "flow",
        ownerUserId: flow.ownerUserId,
      },
    });
    return flow;
  },

  updateFlow(flowId: string, updates?: FlowUpdates | null) {
    const current = this.getFlow(flowId);
    if (!current) return null;
    const patch = updates ?? {};
    const currentSchedule = normalizeScheduleDays(current.scheduleDays);
    const currentScheduleTime = normalizeScheduleTime(current.scheduleTime);
    const { yearFrom, yearTo } = resolveYearRangeUpdate(current, patch);
    const next = normalizeFlow({
      ...current,
      ...mergeFlowPatch(current, patch),
      yearFrom,
      yearTo,
      enabled: current.enabled,
      nextRunAt: current.nextRunAt,
      lastRunAt: current.lastRunAt,
      createdAt: current.createdAt,
    });
    const nextSchedule = normalizeScheduleDays(next.scheduleDays);
    const nextScheduleTime = normalizeScheduleTime(next.scheduleTime);
    if (
      current.enabled &&
      (flowScheduleChanged(currentSchedule, currentScheduleTime, nextSchedule, nextScheduleTime) ||
        next.nextRunAt == null)
    ) {
      const now = Date.now();
      const effectiveSchedule =
        nextSchedule.length > 0 ? nextSchedule : [getDefaultScheduleDay(now)];
      next.scheduleDays = effectiveSchedule;
      next.nextRunAt = computeNextRunAt(effectiveSchedule, nextScheduleTime, now);
    }
    saveFlowTx(next);
    return next;
  },

  deleteFlow(flowId: string) {
    const id = String(flowId || "").trim();
    if (!id) return false;
    const result = deleteFlowStmt.run(id);
    if (result.changes === 0) return false;
    bumpRevisionStmt.run();
    invalidateFlowPlaylistConfigCache();
    deletePlaylistArtworkState(id);
    return true;
  },

  setEnabled(flowId: string, enabled: boolean) {
    const stored = this.getFlow(flowId);
    if (!stored) return null;
    const flow = { ...stored, enabled: enabled === true };
    if (!flow.enabled) {
      flow.nextRunAt = null;
    }
    saveFlowTx(flow);
    return flow;
  },

  markLastRunAt(flowId: string, lastRunAt = Date.now()) {
    const stored = this.getFlow(flowId);
    if (!stored) return null;
    const flow = { ...stored };
    flow.lastRunAt = Math.max(
      Number.isFinite(lastRunAt) ? lastRunAt : Date.now(),
      (flow.lastRunAt ?? 0) + 1,
    );
    saveFlowTx(flow);
    return flow;
  },

  scheduleNextRun(flowId: string) {
    const stored = this.getFlow(flowId);
    if (!stored) return null;
    const now = Date.now();
    const flow = { ...stored };
    const normalizedSchedule = normalizeScheduleDays(flow.scheduleDays);
    flow.scheduleDays =
      normalizedSchedule.length > 0 ? normalizedSchedule : [getDefaultScheduleDay(now)];
    flow.scheduleTime = normalizeScheduleTime(flow.scheduleTime);
    flow.nextRunAt = computeNextRunAt(flow.scheduleDays, flow.scheduleTime, now);
    saveFlowTx(flow);
    return flow;
  },

  getDueForRefresh() {
    return selectDueFlowsStmt.all(Date.now()).map(rowToFlow);
  },

  getStaticPlaylists() {
    if (cachedStaticPlaylists && !childCacheExpired(staticPlaylistsCachedAt)) {
      return cachedStaticPlaylists;
    }
    staticPlaylistsCachedAt = Date.now();
    const rows = selectPlaylistsStmt.all();
    if (rows.length === 0) {
      cachedStaticPlaylists = [];
      return cachedStaticPlaylists;
    }
    const tracksByPlaylist = new Map<string, (PlaylistTrack & { membershipId: string })[]>();
    for (const track of selectAllTracksStmt.all()) {
      const list = tracksByPlaylist.get(track.playlist_id);
      const mapped = rowToTrack(track);
      if (list) list.push(mapped);
      else tracksByPlaylist.set(track.playlist_id, [mapped]);
    }
    cachedStaticPlaylists = rows.map((row) =>
      rowToStaticPlaylist(row, tracksByPlaylist.get(row.id || "") ?? []),
    );
    return cachedStaticPlaylists;
  },

  getStaticPlaylistIdsUsingJobs(jobIds: Iterable<string>) {
    const ids = [...new Set([...jobIds].map((id) => String(id || "").trim()).filter(Boolean))];
    if (ids.length === 0) return [];
    if (cachedStaticPlaylists && !childCacheExpired(staticPlaylistsCachedAt)) {
      const idSet = new Set(ids);
      return cachedStaticPlaylists
        .filter((playlist) =>
          playlist.tracks.some((track) => idSet.has(track.canonicalJobId ?? "")),
        )
        .map((playlist) => playlist.id);
    }
    const found = new Set<string>();
    const chunkSize = 500;
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = db
        .prepare<string[], { playlist_id: string }>(
          `SELECT DISTINCT playlist_id FROM playlist_tracks WHERE canonical_job_id IN (${placeholders})`,
        )
        .all(...chunk);
      for (const row of rows) found.add(row.playlist_id);
    }
    return [...found];
  },

  getStaticPlaylistsForUser(user: AccessUser) {
    return this.getStaticPlaylists().filter((playlist) =>
      this.canUserAccessStaticPlaylist(user, playlist),
    );
  },

  getListedStaticPlaylists(user: AccessUser) {
    return this.getStaticPlaylistsForUser(user).filter((playlist) =>
      isOwnOrShared(user?.id, playlist.ownerUserId, playlist.memberUserIds),
    );
  },

  getStaticPlaylistsOwnedByUser(userId: number | null) {
    return this.getStaticPlaylists().filter((playlist) => isOwnedByUser(playlist, userId));
  },

  findSyncedPlaylist(userId: number, provider: NativeImportProvider, externalId: string) {
    return this.getStaticPlaylistsOwnedByUser(userId).find(
      ({ importSource }) =>
        importSource?.syncEnabled &&
        importSource.externalId &&
        playlistSourceKey(importSource.provider, importSource.externalId) ===
          playlistSourceKey(provider, externalId),
    );
  },

  getStaticPlaylistDetails(playlistId: string) {
    const row = selectPlaylistByIdStmt.get(playlistId);
    return row ? playlistDetails(row) : null;
  },

  getStaticPlaylist(playlistId: string, fresh = false) {
    const id = String(playlistId || "").trim();
    if (!id) return null;
    if (!fresh && cachedStaticPlaylists && !childCacheExpired(staticPlaylistsCachedAt)) {
      return cachedStaticPlaylists.find((playlist) => playlist.id === id) ?? null;
    }
    const row = selectPlaylistByIdStmt.get(id);
    if (!row) return null;
    const tracks = selectTracksByPlaylistStmt.all(id).map(rowToTrack);
    return rowToStaticPlaylist(row, tracks);
  },

  getStaticPlaylistForUser(user: AccessUser, playlistId: string) {
    const playlist = this.getStaticPlaylist(playlistId);
    return this.canUserAccessStaticPlaylist(user, playlist) ? playlist : null;
  },

  createStaticPlaylist({
    id = null,
    name,
    sourceName,
    sourceFlowId,
    discoverPresetId = null,
    tracks = [],
    ownerUserId = null,
    importSource = null,
    description = null,
    recordHistory = true,
  }: {
    id?: string | null;
    name: unknown;
    sourceName?: unknown;
    sourceFlowId?: unknown;
    discoverPresetId?: unknown;
    tracks?: PlaylistTrackInput[];
    ownerUserId?: unknown;
    importSource?: StoredImportSource | null;
    description?: unknown;
    recordHistory?: boolean;
  }) {
    const normalizedOwnerUserId = normalizeOwnerUserId(ownerUserId);
    const now = Date.now();
    const playlist = normalizeStaticPlaylist({
      id: String(id || "").trim() || randomUUID(),
      name,
      ownerUserId: normalizedOwnerUserId,
      sourceName,
      sourceFlowId,
      discoverPresetId,
      importSource,
      description: trimmedOrNull(description) || resolvePresetDescription(discoverPresetId),
      recordHistory,
      tracks: tracks.map((track) => ({ ...track, addedByUserId: null })),
      importedAt: now,
      createdAt: now,
    });
    const saved = saveStaticPlaylistTx({
      ...playlist,
      tracks: playlist.tracks.map((track) => stampAddedAt(undefined, track, now)),
    });
    emitPluginEvent("playlist.created", {
      playlist: {
        id: saved.id,
        name: saved.name,
        kind: "playlist",
        ownerUserId: saved.ownerUserId,
      },
    });
    return saved;
  },

  appendStaticPlaylistTracks(
    playlistId: string,
    tracks: PlaylistTrackInput[],
    actorUserId: number | null = null,
  ) {
    const current = this.getStaticPlaylist(playlistId);
    if (!current) return null;
    const now = Date.now();
    const appendedTracks = filterMissingPlaylistTracks(current.tracks, tracks).map((track) =>
      stampAddedAt(
        undefined,
        { ...track, membershipId: randomUUID(), addedByUserId: addedBy(current, actorUserId) },
        now,
      ),
    );
    const next = stampEdit(
      current,
      normalizeStaticPlaylist({
        ...current,
        tracks: [...current.tracks, ...appendedTracks],
        importedAt: current.importedAt,
        createdAt: current.createdAt,
      }),
    );
    return saveStaticPlaylistTx(next);
  },

  savePlaylistOrder(current: StaticPlaylist, smartOrganize: boolean, tracks = current.tracks) {
    return saveStaticPlaylistTx(stampEdit(current, { ...current, smartOrganize, tracks }));
  },

  recordUnchangedSync(playlistId: string, now: number) {
    db.prepare(`UPDATE playlists SET import_source_json=json_set(import_source_json,
        '$.lastSyncAt',?,'$.lastSyncFailedAt',NULL,'$.lastSyncError',NULL)
      WHERE id=? AND import_source_json IS NOT NULL`).run(now, playlistId);
    cachedStaticPlaylists = null;
  },

  updateStaticPlaylist(playlistId: string, updates?: StaticPlaylistUpdates) {
    const current = this.getStaticPlaylist(playlistId);
    if (!current) return null;
    const patch = updates ?? {};
    const next = stampEdit(
      current,
      normalizeStaticPlaylist({
        ...current,
        ...mergeStaticPlaylistPatch(current, patch),
        tracks: Array.isArray(patch.tracks)
          ? mergeStaticPlaylistTracks(current, patch.tracks, patch.actorUserId)
          : current.tracks,
        importedAt: current.importedAt,
        createdAt: current.createdAt,
      }),
    );
    return saveStaticPlaylistTx(next);
  },

  deleteStaticPlaylist(playlistId: string) {
    const id = String(playlistId || "").trim();
    if (!id) return false;
    const result = deletePlaylistStmt.run(id);
    if (result.changes === 0) return false;
    bumpRevisionStmt.run();
    invalidateFlowPlaylistConfigCache();
    deletePlaylistArtworkState(id);
    return true;
  },
};
