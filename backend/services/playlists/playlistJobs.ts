import { db } from "../../config/db-sqlite.ts";
import { downloadTracker, type DownloadJob } from "../downloadJobs/downloadTracker.ts";
import { classifyLibraryFileQuality } from "../qualityProfile.ts";
import { flowPlaylistConfig } from "./flowPlaylistConfig.ts";
import {
  orderJobsByPlaylistTracks,
  type PlaylistTrack,
  type PlaylistTrackInput,
} from "./playlistTracks.ts";
import type { LibraryMediaFilesRow, PlaylistTracksRow } from "../../db/rows.ts";

type HydratedMediaRow = Pick<
  LibraryMediaFilesRow,
  | "id"
  | "track_id"
  | "album_id"
  | "source"
  | "path"
  | "format"
  | "size"
  | "duration_ms"
  | "quality_json"
  | "created_at"
> & {
  title: string;
  track_artist: string | null;
  track_mbid: string | null;
  track_artist_mbid: string | null;
  album_title: string | null;
  album_mbid: string | null;
  album_release_group_mbid: string | null;
  album_release_date: string | null;
  album_artist: string | null;
  album_artist_mbid: string | null;
  track_number: number | null;
  disc_number: number | null;
};

const availableMediaSql = `
  SELECT media.id, media.track_id, media.album_id, media.duration_ms
  FROM json_each(?) AS wanted
  JOIN library_media_files AS media
    ON media.track_id = wanted.value AND media.available = 1 AND media.source NOT IN ('flow', 'friend')
`;
const availableMediaStmt = db.prepare<[string], MediaDurationRow>(availableMediaSql);
const mediaDurationByTrackIdsStmt = db.prepare<[string], MediaDurationRow>(
  availableMediaSql + " ORDER BY (media.source = 'aurral') DESC, media.path",
);

const hydratedMediaByTrackIdsStmt = db.prepare<[string], HydratedMediaRow>(`
  SELECT media.id, media.track_id, media.album_id, media.source, media.path, media.format,
         media.size, media.duration_ms, media.quality_json, media.created_at,
         track.title, track.artist_name AS track_artist, track.mbid AS track_mbid,
         track.artist_mbid AS track_artist_mbid,
         album.title AS album_title, album.mbid AS album_mbid,
         album.release_group_mbid AS album_release_group_mbid,
         album.release_date AS album_release_date,
         artist.name AS album_artist, artist.mbid AS album_artist_mbid,
         link.track_number, link.disc_number
  FROM json_each(?) AS wanted
  JOIN library_media_files AS media
    ON media.track_id = wanted.value AND media.available = 1 AND media.source NOT IN ('flow', 'friend')
  JOIN library_tracks AS track ON track.id = media.track_id
  LEFT JOIN library_albums AS album ON album.id = media.album_id
  LEFT JOIN library_artists AS artist ON artist.id = album.artist_id
  LEFT JOIN library_album_tracks AS link
    ON link.track_id = media.track_id AND link.album_id = media.album_id
  ORDER BY (media.source = 'aurral') DESC, media.path
`);

const stringOrNull = (value: unknown) => (typeof value === "string" ? value : null);

function synthesizedQualityFields(media: HydratedMediaRow) {
  const quality = classifyLibraryFileQuality({
    path: media.path,
    quality_json: media.quality_json,
  });
  return {
    qualityTier: quality.tier ?? null,
    qualityFormat: quality.format ?? media.format ?? null,
    qualityBitrateKbps: quality.bitrateKbps ?? null,
    qualitySampleRate: quality.sampleRate ?? null,
    qualityBitDepth: quality.bitDepth ?? null,
    qualityCheckedAt: media.created_at,
  };
}

const firstNonEmpty = (...values: (string | null | undefined)[]) => {
  for (const value of values) {
    if (value) return value;
  }
  return null;
};

function synthesizedMetadataFields(
  track: PlaylistTrackInput & { artistName: string; trackName: string },
  media: HydratedMediaRow,
) {
  const artistName =
    String(firstNonEmpty(track.artistName, media.track_artist, media.album_artist) || "").trim() ||
    track.artistName;
  const trackName =
    String(firstNonEmpty(track.trackName, media.title) || "").trim() || track.trackName;
  return {
    id: stringOrNull(track.membershipId) || `lib:${media.track_id}`,
    artistName,
    trackName,
    albumName: String(media.album_title || "").trim() || null,
    reason: stringOrNull(track.reason),
    artistMbid: firstNonEmpty(
      media.track_artist_mbid,
      media.album_artist_mbid,
      stringOrNull(track.artistMbid),
    ),
    albumMbid: firstNonEmpty(media.album_release_group_mbid, media.album_mbid),
    trackMbid: firstNonEmpty(media.track_mbid, stringOrNull(track.trackMbid)),
    releaseYear: media.album_release_date?.slice(0, 4) || null,
    durationMs:
      media.duration_ms ?? (typeof track.durationMs === "number" ? track.durationMs : null),
    sourceVideoId: stringOrNull(track.sourceVideoId),
  };
}

function synthesizeLibraryTrackJob(
  track: PlaylistTrackInput & { artistName: string; trackName: string },
  media: HydratedMediaRow,
): DownloadJob {
  const artistAliases = Array.isArray(track.artistAliases)
    ? track.artistAliases.filter((alias): alias is string => typeof alias === "string")
    : [];
  return {
    ...synthesizedMetadataFields(track, media),
    releaseMbid: null,
    trackNumber: media.track_number ?? null,
    discNumber: media.disc_number ?? null,
    albumTrackCount: null,
    albumTrackTitles: [],
    artistAliases,
    playlistId: "library",
    playlistType: "library",
    playlistGeneration: 0,
    status: "done",
    stagingPath: null,
    finalPath: media.path,
    externalPath: media.source === "readonly" ? media.path : null,
    error: null,
    startedAt: null,
    completedAt: media.created_at,
    createdAt: media.created_at,
    downloadSource: null,
    downloadClient: null,
    downloadClientId: null,
    releaseGuid: null,
    releaseTitle: null,
    indexerId: null,
    indexerName: null,
    slskdSearchId: null,
    slskdBatchId: null,
    remoteUsername: null,
    remoteFilename: null,
    deniedRemoteSources: [],
    ...synthesizedQualityFields(media),
    qualityUpgradeCheckedAt: null,
    upgradeForJobId: null,
    manualReplacementSearch: false,
    albumGrabAttempted: false,
    requestKind: "track",
    quickSearchedSources: [],
    heldForReview: null,
    albumGrabFailures: 0,
    requestGroupId: null,
    reusedLibraryFile: true,
    startedByPlaylist: null,
    cause: null,
    retryCycle: false,
  };
}

function hydrateLibraryTracks(tracks: readonly PlaylistTrackInput[]) {
  const needed = tracks.filter(
    (track): track is PlaylistTrack & { libraryTrackId: number } =>
      !track.canonicalJobId && typeof track.libraryTrackId === "number" && track.libraryTrackId > 0,
  );
  const byTrackId = new Map<number, HydratedMediaRow[]>();
  if (needed.length === 0) return byTrackId;
  const ids = [...new Set(needed.map((track) => track.libraryTrackId))];
  for (const row of hydratedMediaByTrackIdsStmt.all(JSON.stringify(ids))) {
    const list = byTrackId.get(row.track_id);
    if (list) list.push(row);
    else byTrackId.set(row.track_id, [row]);
  }
  return byTrackId;
}

function pickMedia<Row extends MediaDurationRow>(
  byTrackId: Map<number, Row[]>,
  track: PlaylistTrackInput,
) {
  if (typeof track.libraryTrackId !== "number") return null;
  const rows = byTrackId.get(track.libraryTrackId);
  const first = rows?.[0];
  if (!first) return null;
  if (track.matchedFileId) return rows.find((row) => row.id === track.matchedFileId) ?? null;
  if (typeof track.libraryAlbumId === "number") {
    const exact = rows.find((row) => row.album_id === track.libraryAlbumId);
    if (exact) return exact;
  }
  return first;
}

function resolveStaticEntries(tracks: readonly PlaylistTrackInput[], dedupeJobIds: boolean) {
  const jobIds = [
    ...new Set(tracks.map((track) => String(track.canonicalJobId || "")).filter(Boolean)),
  ];
  const jobs = jobIds.length ? downloadTracker.getJobs(jobIds) : new Map<string, DownloadJob>();
  const mediaByTrackId = hydrateLibraryTracks(tracks);
  const seenJobIds = dedupeJobIds ? new Set<string>() : null;
  return tracks.flatMap((track, trackIndex) => {
    const canonicalJobId = String(track.canonicalJobId || "");
    if (canonicalJobId) {
      if (seenJobIds?.has(canonicalJobId)) return [];
      seenJobIds?.add(canonicalJobId);
      const job = jobs.get(canonicalJobId);
      return job ? [{ job, trackIndex }] : [];
    }
    const media = pickMedia(mediaByTrackId, track);
    if (media && typeof track.artistName === "string" && typeof track.trackName === "string") {
      return [
        {
          job: synthesizeLibraryTrackJob(
            { ...track, artistName: track.artistName, trackName: track.trackName },
            media,
          ),
          trackIndex,
        },
      ];
    }
    return [];
  });
}

export function staticPlaylistJobs(playlist: { tracks?: PlaylistTrackInput[] } | null | undefined) {
  return resolveStaticEntries(playlist?.tracks ?? [], true).map(({ job }) => job);
}

function collectStaticTrackIds(playlists: readonly { tracks?: PlaylistTrackInput[] }[]) {
  const jobIds = new Set<string>();
  const trackIds = new Set<number>();
  for (const playlist of playlists) {
    for (const track of playlist.tracks ?? []) {
      const canonicalJobId = String(track.canonicalJobId || "");
      if (canonicalJobId) jobIds.add(canonicalJobId);
      else if (typeof track.libraryTrackId === "number" && track.libraryTrackId > 0) {
        trackIds.add(track.libraryTrackId);
      }
    }
  }
  return { jobIds: [...jobIds], trackIds: [...trackIds] };
}

const isNamedLibraryTrack = (
  track: PlaylistTrackInput,
): track is PlaylistTrackInput & { artistName: string; trackName: string } =>
  typeof track.artistName === "string" && typeof track.trackName === "string";

function availableMedia(trackIds: number[], statement: typeof availableMediaStmt) {
  const mediaByTrackId = new Map<number, MediaDurationRow[]>();
  if (trackIds.length) {
    for (const row of statement.all(JSON.stringify(trackIds))) {
      const list = mediaByTrackId.get(row.track_id);
      if (list) list.push(row);
      else mediaByTrackId.set(row.track_id, [row]);
    }
  }
  return mediaByTrackId;
}

function countStatusesForPlaylist(
  tracks: readonly PlaylistTrackInput[],
  statuses: Map<string, string>,
  mediaByTrackId: Map<number, MediaDurationRow[]>,
) {
  const counts: Record<string, number> = {};
  const seenJobIds = new Set<string>();
  for (const track of tracks) {
    const canonicalJobId = String(track.canonicalJobId || "");
    if (canonicalJobId) {
      if (seenJobIds.has(canonicalJobId)) continue;
      seenJobIds.add(canonicalJobId);
      const status = statuses.get(canonicalJobId);
      if (status) counts[status] = (counts[status] ?? 0) + 1;
    } else if (pickMedia(mediaByTrackId, track) && isNamedLibraryTrack(track)) {
      counts.done = (counts.done ?? 0) + 1;
    }
  }
  return counts;
}

export function staticPlaylistStatusCounts(
  playlists: readonly { id: string; tracks?: PlaylistTrackInput[] }[],
) {
  const countsById = new Map<string, Record<string, number>>();
  if (!playlists.length) return countsById;
  const { jobIds, trackIds } = collectStaticTrackIds(playlists);
  const statuses = downloadTracker.getJobStatusesByIds(jobIds);
  const mediaByTrackId = availableMedia(trackIds, availableMediaStmt);
  for (const playlist of playlists) {
    countsById.set(
      playlist.id,
      countStatusesForPlaylist(playlist.tracks ?? [], statuses, mediaByTrackId),
    );
  }
  return countsById;
}

type MediaDurationRow = Pick<LibraryMediaFilesRow, "id" | "track_id" | "album_id" | "duration_ms">;

function summarizeTracksForPlaylist(
  tracks: readonly PlaylistTrackInput[],
  durations: Map<string, number | null>,
  mediaByTrackId: Map<number, MediaDurationRow[]>,
) {
  const entries: { id: string; durationMs: number | null }[] = [];
  for (const track of tracks) {
    const canonicalJobId = String(track.canonicalJobId || "");
    if (canonicalJobId) {
      if (durations.has(canonicalJobId)) {
        entries.push({ id: canonicalJobId, durationMs: durations.get(canonicalJobId) ?? null });
      }
      continue;
    }
    const media = pickMedia(mediaByTrackId, track);
    if (media && isNamedLibraryTrack(track)) {
      entries.push({
        id: stringOrNull(track.membershipId) || `lib:${media.track_id}`,
        durationMs:
          media.duration_ms ?? (typeof track.durationMs === "number" ? track.durationMs : null),
      });
    }
  }
  return entries;
}

export function staticPlaylistTrackSummaries(
  playlists: readonly { id: string; tracks?: PlaylistTrackInput[] }[],
) {
  const summariesById = new Map<string, { id: string; durationMs: number | null }[]>();
  if (!playlists.length) return summariesById;
  const { jobIds, trackIds } = collectStaticTrackIds(playlists);
  const durations = downloadTracker.getJobDurationsByIds(jobIds);
  const mediaByTrackId = availableMedia(trackIds, mediaDurationByTrackIdsStmt);
  for (const playlist of playlists) {
    summariesById.set(
      playlist.id,
      summarizeTracksForPlaylist(playlist.tracks ?? [], durations, mediaByTrackId),
    );
  }
  return summariesById;
}

// Keep unavailable file matches visible to queue resolution so it cannot
// silently replace them with a different cut sharing the same recording ID.
const directStreams = db.prepare<
  [string],
  Pick<PlaylistTracksRow, "membership_id" | "playlist_id" | "matched_file_id"> &
    Pick<LibraryMediaFilesRow, "track_id" | "album_id"> & { path: string | null }
>(`
  SELECT pt.membership_id, pt.playlist_id, pt.matched_file_id, media.path,
         pt.library_track_id AS track_id, media.album_id
  FROM playlist_tracks AS pt
  LEFT JOIN library_media_files AS media
    ON media.track_id = pt.library_track_id AND media.available = 1 AND media.source NOT IN ('flow', 'friend')
    AND (pt.matched_file_id IS NULL OR media.id = pt.matched_file_id)
  WHERE pt.membership_id IN (SELECT value FROM json_each(?))
    AND pt.canonical_job_id IS NULL
    AND pt.library_track_id IS NOT NULL
    AND (media.id IS NOT NULL OR pt.matched_file_id IS NOT NULL)
  ORDER BY
    (pt.library_album_id IS NOT NULL AND media.album_id = pt.library_album_id) DESC,
    (media.source = 'aurral') DESC,
    media.path
`);

export function directLibraryPlaylistTracks(membershipIds: string[]) {
  const byMembership = new Map<string, ReturnType<typeof directStreams.all>[number]>();
  if (!membershipIds.length) return byMembership;
  for (const row of directStreams.all(JSON.stringify(membershipIds))) {
    if (!byMembership.has(row.membership_id)) byMembership.set(row.membership_id, row);
  }
  return byMembership;
}

export function resolveDirectLibraryPlaylistTrack(membershipId: string) {
  const row = directLibraryPlaylistTracks([membershipId]).get(membershipId);
  return row?.path ? { playlistId: row.playlist_id, finalPath: row.path } : null;
}

export function playlistJobEntries(
  playlist: { id: string; tracks?: PlaylistTrackInput[] } | null | undefined,
) {
  if (!playlist) return [];
  if (flowPlaylistConfig.getFlow(playlist.id)) {
    return orderJobsByPlaylistTracks(downloadTracker.getByPlaylistType(playlist.id), null).map(
      (job) => ({ job, trackIndex: -1 }),
    );
  }
  return resolveStaticEntries(playlist.tracks ?? [], false);
}
