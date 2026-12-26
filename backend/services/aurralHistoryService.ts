import { asAppError } from "../../lib/errors.ts";
import crypto from "crypto";
import { db } from "../config/db-sqlite.ts";
import { dbOps } from "../db/helpers/index.ts";
import { resolveBlockedJobReleaseTitle, resolveBlockedJobSourceFilename } from "./downloadUtils.ts";
import { flowPlaylistConfig } from "./playlists/flowPlaylistConfig.ts";
import type {
  AurralHistoryEntry,
  AurralHistoryMetadata,
  TrackUpgrade,
} from "../db/helpers/history.ts";
import type { RequestUser } from "../middleware/requestUser.ts";
import type { DownloadJob, JobFields } from "./downloadJobs/downloadTracker.ts";
import { isOwnKey } from "../../lib/ownKey.ts";
import { logger } from "./logger.ts";
import { albumPath } from "../../lib/albumPath.ts";

type HistoryRequester = { userId: number; username?: string };
export type RequesterUser = Pick<RequestUser, "id" | "username" | "role">;

type HistoryMetadata = AurralHistoryMetadata;

type HistoryEntryInput = Partial<Omit<AurralHistoryEntry, "id" | "metadata">> & {
  referenceId?: string | number | null;
  metadata?: HistoryMetadata | null;
};

export type HistoryJob = Pick<DownloadJob, "id"> &
  JobFields<
    | "trackName"
    | "artistName"
    | "artistMbid"
    | "albumName"
    | "albumMbid"
    | "finalPath"
    | "startedByPlaylist"
    | "cause"
    | "playlistId"
    | "playlistType"
    | "requestGroupId"
    | "downloadSource"
    | "downloadClient"
    | "remoteFilename"
    | "stagingPath"
    | "releaseTitle"
    | "status"
    | "error"
    | "createdAt"
    | "startedAt"
  >;

export const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export const resolvePlaylistName = (playlistId: string | null | undefined) => {
  const id = String(playlistId || "").trim();
  if (!id) return "Playlist";
  const shared = flowPlaylistConfig.getStaticPlaylist(id);
  if (shared?.name) return shared.name;
  const flow = flowPlaylistConfig.getFlow(id);
  if (flow?.name) return flow.name;
  return id;
};

export const buildPlaylistHref = (playlistId: string | null | undefined) => {
  const id = String(playlistId || "").trim();
  if (!id) return "/playlists";
  return `/playlists?selected=${encodeURIComponent(id)}`;
};

const libraryAlbumByPathStmt = db.prepare<
  [string],
  { id: number; release_group_mbid: string | null; mbid: string | null }
>(`
  SELECT album.id, album.release_group_mbid, album.mbid
  FROM library_media_files AS media
  JOIN library_albums AS album ON album.id = media.album_id
  WHERE media.path = ? AND media.available = 1
  ORDER BY (media.source != 'flow') DESC, media.id
  LIMIT 1
`);

export const getLibraryAlbumHrefsByPath = (paths: string[]) => {
  const unique = [...new Set(paths.map((p) => p.trim()).filter(Boolean))];
  const hrefs = new Map<string, string>();
  if (unique.length === 0) return hrefs;
  const placeholders = unique.map(() => "?").join(", ");
  const rows = db
    .prepare<
      string[],
      { path: string; id: number; release_group_mbid: string | null; mbid: string | null }
    >(
      `
        SELECT media.path, album.id, album.release_group_mbid, album.mbid
        FROM library_media_files AS media
        JOIN library_albums AS album ON album.id = media.album_id
        WHERE media.path IN (${placeholders}) AND media.available = 1
        ORDER BY (media.source != 'flow') DESC, media.id
      `,
    )
    .all(...unique);
  for (const row of rows) {
    if (hrefs.has(row.path)) continue;
    const ref = row.release_group_mbid || row.mbid || String(row.id);
    hrefs.set(row.path, albumPath(ref));
  }
  return hrefs;
};

const resolveLibraryAlbumHrefByPath = (finalPath: string | null | undefined) => {
  if (!finalPath) return null;
  const album = libraryAlbumByPathStmt.get(finalPath);
  if (!album) return null;
  const ref = album.release_group_mbid || album.mbid || String(album.id);
  return albumPath(ref);
};

type TrackJobHrefInput = Pick<
  HistoryJob,
  | "playlistId"
  | "playlistType"
  | "albumMbid"
  | "artistMbid"
  | "finalPath"
  | "startedByPlaylist"
  | "cause"
>;

const resolveLibraryTrackJobHref = (job: TrackJobHrefInput) => {
  if (job.albumMbid) return albumPath(job.albumMbid);
  const pathHref = resolveLibraryAlbumHrefByPath(job.finalPath);
  if (pathHref) return pathHref;
  const artistHref = buildArtistHref(job.artistMbid);
  if (artistHref) return artistHref;
  const sourcePlaylistId = job.startedByPlaylist || job.cause?.playlistId;
  return sourcePlaylistId ? buildPlaylistHref(sourcePlaylistId) : null;
};

export const buildTrackJobHref = (job: TrackJobHrefInput | null | undefined) => {
  if (!job) return buildPlaylistHref(null);
  const playlistId = job.playlistId || job.playlistType;
  if (playlistId !== "library") return buildPlaylistHref(playlistId);
  return resolveLibraryTrackJobHref(job);
};

const buildArtistHref = (artistMbid: string | null | undefined) => {
  const mbid = String(artistMbid || "").trim();
  if (!mbid || mbid === "null" || mbid === "undefined") return null;
  return `/artist/${mbid}`;
};

export const reportRecordFailure = (error: unknown) => {
  logger.warn("history", "Could not record activity", {
    reason: asAppError(error)?.message || String(error),
  });
  return null;
};

const recorder =
  <Args extends unknown[], Result>(record: (...args: Args) => Result) =>
  (...args: Args) => {
    try {
      return record(...args);
    } catch (error) {
      return reportRecordFailure(error);
    }
  };

const createId = () => `aurral-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;

export const stableId = (kind: string, referenceId: string | number | null | undefined) =>
  `aurral-${kind}-${String(referenceId || "").trim()}`;

export const resolveTrackDownloadHistorySource = (
  downloadSource: unknown,
  downloadClient: unknown,
) => {
  const normalized = String(downloadSource || "")
    .trim()
    .toLowerCase();
  if (normalized === "usenet") {
    const client = String(downloadClient || "")
      .trim()
      .toLowerCase();
    return client === "sabnzbd" || client === "tidarr" ? client : "nzbget";
  }
  if (normalized === "tidarr") return "tidarr";
  if (normalized === "ytdlp") return "ytdlp";
  if (normalized === "deemix") return "deemix";
  if (normalized === "slskd") return "slskd";
  if (normalized === "qbittorrent") return "qbittorrent";
  if (normalized === "share") return "share";
  return "unknown";
};

const CLIENT_LABELS = {
  sabnzbd: "SABnzbd",
  nzbget: "NZBGet",
  tidarr: "Tidarr",
  slskd: "slskd",
  ytdlp: "yt-dlp",
  deemix: "deemix",
  qbittorrent: "qBittorrent",
  share: "Aurral share",
};
const resolveDownloadClientLabel = (downloadSource: unknown, downloadClient: unknown) => {
  const source = resolveTrackDownloadHistorySource(downloadSource, downloadClient);
  return isOwnKey(CLIENT_LABELS, source) ? CLIENT_LABELS[source] : null;
};

export const downloadClientSuffix = (job: HistoryJob | null | undefined) => {
  const label = resolveDownloadClientLabel(job?.downloadSource, job?.downloadClient);
  return label ? ` via ${label}` : "";
};

const serializeHistoryMetadata = (value: unknown) => {
  if (!value || typeof value !== "object") return null;
  return JSON.stringify(value, (_key, nested: unknown) =>
    nested && typeof nested === "object" && !Array.isArray(nested)
      ? Object.fromEntries(Object.entries(nested).sort(([a], [b]) => a.localeCompare(b)))
      : nested,
  );
};

type HistoryFields = Pick<
  AurralHistoryEntry,
  "kind" | "title" | "subtitle" | "status" | "statusLabel" | "href" | "metadata"
>;

const hasHistoryRecordChanged = (
  existing: HistoryFields | null | undefined,
  next: HistoryFields,
) => {
  if (!existing) return true;
  return (
    existing.kind !== next.kind ||
    existing.title !== next.title ||
    existing.subtitle !== next.subtitle ||
    existing.status !== next.status ||
    existing.statusLabel !== next.statusLabel ||
    existing.href !== next.href ||
    serializeHistoryMetadata(existing.metadata) !== serializeHistoryMetadata(next.metadata)
  );
};

export const appendAurralHistory = (entry: HistoryEntryInput = {}) => {
  const title = String(entry.title || "").trim();
  if (!title) return null;
  const kind = String(entry.kind || "activity").trim();
  const record = {
    id: createId(),
    kind,
    title,
    subtitle: entry.subtitle ? String(entry.subtitle).trim() : null,
    status: String(entry.status || "completed").trim(),
    statusLabel: entry.statusLabel ? String(entry.statusLabel).trim() : null,
    href: entry.href ? String(entry.href).trim() : null,
    metadata: entry.metadata && typeof entry.metadata === "object" ? entry.metadata : null,
    createdAt: Number(entry.createdAt) || Date.now(),
  };
  dbOps.insertAurralHistory(record);
  dbOps.pruneAurralHistory({ maxAgeMs: MAX_AGE_MS });
  return record;
};

const optionalTrimmed = (value: unknown) => (value ? String(value).trim() : null);

const mergeHistoryMetadata = (
  existing: AurralHistoryEntry | null | undefined,
  incoming: HistoryMetadata | null | undefined,
): HistoryMetadata | null => {
  if (existing?.metadata?.albumGrabId) {
    return { ...existing.metadata, ...incoming };
  }
  if (incoming && typeof incoming === "object") return incoming;
  return null;
};

const buildUpsertRecord = (
  id: string,
  kind: string,
  title: string,
  entry: HistoryEntryInput,
  existing: AurralHistoryEntry | null | undefined,
) => ({
  id,
  kind,
  title,
  subtitle: optionalTrimmed(entry.subtitle),
  status: String(entry.status || "completed").trim(),
  statusLabel: optionalTrimmed(entry.statusLabel),
  href: optionalTrimmed(entry.href) ?? existing?.href ?? null,
  metadata: mergeHistoryMetadata(existing, entry.metadata),
});

export const upsertAurralHistory = (entry: HistoryEntryInput = {}) => {
  const title = String(entry.title || "").trim();
  if (!title) return null;
  const referenceId = optionalTrimmed(entry.referenceId);
  const kind = String(entry.kind || "activity").trim();
  const id = referenceId ? stableId(kind, referenceId) : createId();
  const existing = dbOps.getAurralHistoryById(id);
  const nextRecord = buildUpsertRecord(id, kind, title, entry, existing);
  if (existing && !hasHistoryRecordChanged(existing, nextRecord)) return existing;
  const record = { ...nextRecord, createdAt: Number(entry.createdAt) || Date.now() };
  dbOps.insertAurralHistory(record);
  dbOps.pruneAurralHistory({ maxAgeMs: MAX_AGE_MS });
  return record;
};

export const recordDiscoveryRefreshStarted = recorder(() =>
  upsertAurralHistory({
    referenceId: "discovery",
    kind: "discovery_refresh",
    title: "Refreshing discovery",
    subtitle: "Gathering recommendations from your library and listening history",
    status: "processing",
    statusLabel: "Refreshing",
    href: "/",
  }),
);

export const recordDiscoveryUpdated = recorder(
  ({
    recommendationCount = 0,
    genreCount = 0,
  }: { recommendationCount?: number; genreCount?: number } = {}) => {
    const parts = [];
    if (recommendationCount > 0) {
      parts.push(`${recommendationCount} recommendation${recommendationCount === 1 ? "" : "s"}`);
    }
    if (genreCount > 0) {
      parts.push(`${genreCount} genre${genreCount === 1 ? "" : "s"}`);
    }
    return upsertAurralHistory({
      referenceId: "discovery",
      kind: "discovery_refresh",
      title: "Discovery updated",
      subtitle: parts.length > 0 ? parts.join(", ") : "Recommendations refreshed",
      status: "completed",
      statusLabel: "Updated",
      href: "/",
      metadata: { recommendationCount, genreCount },
    });
  },
);

export const recordDiscoveryRefreshFailed = recorder(
  (message: string = "Discovery refresh failed") =>
    upsertAurralHistory({
      referenceId: "discovery",
      kind: "discovery_refresh",
      title: "Discovery refresh failed",
      subtitle: String(message || "").trim() || null,
      status: "failed",
      statusLabel: "Failed",
      href: "/",
    }),
);

const requesterFromUser = (user: RequesterUser | null | undefined): HistoryRequester | null => {
  if (user?.id == null) return null;
  const username = String(user.username || "").trim();
  return { userId: user.id, ...(username && { username }) };
};

export const requesterFromMetadata = (
  metadata: HistoryMetadata | null | undefined,
): HistoryRequester | null => {
  if (metadata?.userId == null) return null;
  const username = String(metadata.username || "").trim();
  return {
    userId: metadata.userId,
    ...(username && { username }),
  };
};

const queueAlbumNotification = (
  notifyName: "notifyRequestMade" | "notifyRequestAvailable" | "notifyAlbumAdded",
  {
    albumName,
    artistName,
    albumPath = null,
    requester,
  }: {
    albumName: string;
    artistName: string;
    albumPath?: string | null;
    requester: HistoryRequester | null;
  },
) => {
  import("./notificationService.ts")
    .then((notifications) =>
      notifications[notifyName]({
        albumName,
        artistName,
        albumPath,
        user: requester ? { id: requester.userId, username: requester.username } : null,
      }),
    )
    .catch((err) => {
      console.warn(`[AurralHistory] ${notifyName} failed:`, asAppError(err)?.message || err);
    });
};

type AlbumRef = {
  albumId?: string | number | null;
  albumName?: string | null;
  artistName?: string | null;
  artistMbid?: string | null;
};

const resolveAlbumRequestIdentity = (input: AlbumRef & { referenceId?: string | null }) => {
  const name = String(input.albumName || "").trim() || "Album";
  const artist = String(input.artistName || "").trim();
  const ref = String(input.referenceId || input.albumId || input.artistMbid || name).trim();
  return { name, artist, ref };
};

export const recordAlbumRequested = recorder(
  (
    input: AlbumRef & {
      requestGroupId?: string | null;
      user?: RequesterUser | null;
    } = {},
  ) => {
    const { name, artist, ref } = resolveAlbumRequestIdentity(input);
    if (!ref) return null;
    const existing = dbOps.getAurralHistoryById(stableId("album_requested", ref));
    const requester = requesterFromUser(input.user) || requesterFromMetadata(existing?.metadata);
    const entry = upsertAurralHistory({
      referenceId: ref,
      kind: "album_requested",
      title: `Requested ${name}`,
      subtitle: artist || null,
      status: "completed",
      statusLabel: "Requested",
      href: buildArtistHref(input.artistMbid),
      metadata: {
        albumId: input.albumId,
        albumName: name,
        artistName: artist,
        artistMbid: input.artistMbid,
        managedBy: "aurral",
        ...(input.albumId != null && { canonicalAlbumId: String(input.albumId) }),
        ...(input.requestGroupId && { requestGroupId: input.requestGroupId }),
        ...requester,
      },
    });
    queueAlbumNotification("notifyRequestMade", {
      albumName: name,
      artistName: artist,
      requester,
    });
    return entry;
  },
);

export const recordMissingTrackSearch = recorder(
  ({
    albumId,
    albumName,
    artistName,
    artistMbid,
    queuedTrackCount = 0,
  }: AlbumRef & { queuedTrackCount?: number | null } = {}) => {
    const count = Number(queuedTrackCount) || 0;
    if (count <= 0) return null;
    const name = String(albumName || "").trim() || "Album";
    const artist = String(artistName || "").trim();
    const searchedAt = Date.now();
    return upsertAurralHistory({
      referenceId: String(albumId),
      kind: "missing_track_search",
      title: `Searching again for ${count === 1 ? "1 missing track" : `${count} missing tracks`} on ${name}`,
      subtitle: artist || null,
      status: "completed",
      statusLabel: "Queued",
      href: buildArtistHref(artistMbid),
      metadata: {
        albumId,
        albumName: name,
        artistName: artist,
        artistMbid,
        queuedTrackCount: count,
        searchedAt,
      },
      createdAt: searchedAt,
    });
  },
);

export const recordAlbumSearchCompleted = recorder(
  (
    input: AlbumRef & {
      albumPath?: string | null;
      user?: RequesterUser | null;
      referenceId?: string | null;
    } = {},
  ) => {
    const { name, artist, ref } = resolveAlbumRequestIdentity(input);
    if (!ref) return null;
    const existing = dbOps.getAurralHistoryById(stableId("album_requested", ref));
    const requester = requesterFromUser(input.user) || requesterFromMetadata(existing?.metadata);
    const alreadyAvailable = existing?.statusLabel === "Downloaded";
    const entry = upsertAurralHistory({
      referenceId: ref,
      kind: "album_requested",
      title: `Downloaded ${name}`,
      subtitle: artist || null,
      status: "completed",
      statusLabel: "Downloaded",
      href: buildArtistHref(input.artistMbid),
      metadata: {
        ...existing?.metadata,
        albumId: input.albumId,
        albumName: name,
        artistName: artist,
        artistMbid: input.artistMbid,
        ...requester,
      },
    });
    if (!alreadyAvailable) {
      queueAlbumNotification("notifyRequestAvailable", {
        albumName: name,
        artistName: artist,
        albumPath: input.albumPath ?? null,
        requester,
      });
    }
    return entry;
  },
);

// A track found again later finishes its album's downloads a second time, so
// a hidden entry marks the album as announced.
export const recordAlbumAdded = recorder(
  ({
    requestGroupId,
    albumName,
    artistName,
    albumPath,
    requester,
  }: {
    requestGroupId: string;
    albumName: string;
    artistName: string;
    albumPath: string;
    requester: HistoryRequester | null;
  }) => {
    if (dbOps.getAurralHistoryById(stableId("album_added", requestGroupId))) return;
    upsertAurralHistory({
      referenceId: requestGroupId,
      kind: "album_added",
      title: `Added ${albumName}`,
      subtitle: artistName || null,
      status: "completed",
      statusLabel: "Added",
    });
    queueAlbumNotification("notifyAlbumAdded", { albumName, artistName, albumPath, requester });
  },
);

export const albumRequestReferenceId = (entry: AurralHistoryEntry) => {
  const prefix = "aurral-album_requested-";
  if (typeof entry.id === "string" && entry.id.startsWith(prefix)) {
    return entry.id.slice(prefix.length);
  }
  return String(entry.metadata?.albumId || entry.metadata?.artistMbid || "").trim();
};

export const recordFlowGenerationStarted = recorder(
  ({ flowId }: { flowId?: string | null } = {}) => {
    const id = String(flowId || "").trim();
    if (!id) return null;
    const flowName = resolvePlaylistName(id);
    return upsertAurralHistory({
      referenceId: id,
      kind: "flow_generating",
      title: `Generating playlist for ${flowName}`,
      subtitle: "Building tracklist from discovery sources",
      status: "processing",
      statusLabel: "Generating",
      href: buildPlaylistHref(id),
      metadata: { flowId: id },
    });
  },
);

export const recordFlowTracksGenerated = recorder(
  ({
    flowId,
    tracksQueued = 0,
    tracksFound = 0,
  }: { flowId?: string | null; tracksQueued?: number; tracksFound?: number } = {}) => {
    const id = String(flowId || "").trim();
    const count = tracksQueued || tracksFound;
    if (!id || count <= 0) return null;
    const flowName = resolvePlaylistName(id);
    const tracks = count === 1 ? "1 track" : `${count} tracks`;
    return upsertAurralHistory({
      referenceId: id,
      kind: "flow_generating",
      title: `Generated playlist for ${flowName}`,
      subtitle: tracksQueued > 0 ? `${tracks} queued for download` : `${tracks} found`,
      status: "completed",
      statusLabel: "Generated",
      href: buildPlaylistHref(id),
      metadata: { flowId: id, tracksQueued },
    });
  },
);

export const recordPlaylistTracksAdded = recorder(
  ({
    playlistId,
    tracksQueued = 0,
    tracksReused = 0,
  }: { playlistId?: string | null; tracksQueued?: number; tracksReused?: number } = {}) => {
    const total = tracksQueued + tracksReused;
    if (total <= 0) return null;
    const playlistName = resolvePlaylistName(playlistId);
    const title =
      total === 1 ? `Added 1 track to ${playlistName}` : `Added ${total} tracks to ${playlistName}`;
    const subtitleParts = [];
    if (tracksReused > 0) {
      subtitleParts.push(`${tracksReused} from library`);
    }
    if (tracksQueued > 0) {
      subtitleParts.push(`${tracksQueued} queued for download`);
    }
    return appendAurralHistory({
      kind: "playlist_tracks_added",
      title,
      subtitle: subtitleParts.join(" · ") || playlistName,
      status: "completed",
      statusLabel: "Added",
      href: buildPlaylistHref(playlistId),
      metadata: { playlistId, tracksQueued, tracksReused },
    });
  },
);

export const recordTrackReused = recorder(
  ({
    track = {},
    playlistId,
    sourceType = "library",
  }: {
    track?: {
      trackName?: string | null;
      title?: string | null;
      artistName?: string | null;
      artist?: string | null;
    };
    playlistId?: string | null;
    sourceType?: string;
  } = {}) => {
    const playlistName = resolvePlaylistName(playlistId);
    const trackName = String(track.trackName || track.title || "Track").trim();
    const artistName = String(track.artistName || track.artist || "Artist").trim();
    const fromLabel = sourceType === "aurral" ? "from Aurral library" : "from library";
    return appendAurralHistory({
      kind: "track_reused_aurral",
      title: `Reused ${trackName}`,
      subtitle: `${artistName} · ${playlistName} · ${fromLabel}`,
      status: "completed",
      statusLabel: "From library",
      href: buildPlaylistHref(playlistId),
      metadata: {
        playlistId,
        sourceType,
        artistName,
        trackName,
      },
    });
  },
);

type TrackJobActivityInput = {
  jobId?: string | null;
  trackName?: string | null;
  artistName?: string | null;
  albumName?: string | null;
  albumMbid?: string | null;
  requestGroupId?: string | null;
  playlistId?: string | null;
  downloadSource?: string | null;
  downloadClient?: string | null;
  status?: string;
  statusLabel?: string;
  title?: string | null;
  subtitle?: string | null;
  sourceFilename?: string | null;
  releaseTitle?: string | null;
  user?: RequesterUser | null;
  href?: string | null;
  upgrade?: TrackUpgrade | null;
};

function buildTrackJobOptionalMetadata(
  input: TrackJobActivityInput,
  previousMetadata: HistoryMetadata | null | undefined,
): Partial<HistoryMetadata> {
  const prev = previousMetadata ?? {};
  const album = optionalTrimmed(input.albumName);
  const filename = optionalTrimmed(input.sourceFilename);
  const release = optionalTrimmed(input.releaseTitle);
  const groupId = input.requestGroupId || prev.requestGroupId || null;
  const trackUpgrade = input.upgrade || prev.upgrade || null;
  return {
    ...(album && { albumName: album }),
    ...(input.albumMbid && { albumMbid: input.albumMbid }),
    ...(groupId && { requestGroupId: groupId }),
    ...(filename && { sourceFilename: filename }),
    ...(release && { releaseTitle: release }),
    ...(trackUpgrade && { upgrade: trackUpgrade }),
  };
}

function buildTrackJobActivityMetadata(
  id: string,
  track: string,
  artist: string,
  input: TrackJobActivityInput,
  previous: AurralHistoryEntry | null | undefined,
): HistoryMetadata {
  const previousMetadata = previous?.metadata;
  const requester = requesterFromMetadata(previousMetadata) || requesterFromUser(input.user);
  return {
    jobId: id,
    trackName: track,
    artistName: artist,
    playlistId: input.playlistId,
    downloadSource: input.downloadSource || null,
    downloadClient: input.downloadClient || null,
    ...requester,
    ...buildTrackJobOptionalMetadata(input, previousMetadata),
  };
}

function buildTrackJobDefaultTitle(track: string, input: TrackJobActivityInput) {
  const clientLabel = resolveDownloadClientLabel(input.downloadSource, input.downloadClient);
  return `Searching ${clientLabel ? `${clientLabel} ` : ""}for ${track}`;
}

export const recordTrackJobActivity = recorder((input: TrackJobActivityInput = {}) => {
  const id = String(input.jobId || "").trim();
  if (!id) return null;
  const playlistName = resolvePlaylistName(input.playlistId);
  const track = String(input.trackName || "Track").trim();
  const artist = String(input.artistName || "Artist").trim();
  const previous = dbOps.getAurralHistoryById(stableId("track_download", id));
  return upsertAurralHistory({
    referenceId: id,
    kind: "track_download",
    title: input.title || buildTrackJobDefaultTitle(track, input),
    subtitle: input.subtitle || `${artist} · ${playlistName}`,
    status: input.status ?? "processing",
    statusLabel: input.statusLabel ?? "Searching",
    href:
      input.href ||
      buildTrackJobHref({ playlistType: input.playlistId, albumMbid: input.albumMbid ?? null }),
    metadata: buildTrackJobActivityMetadata(id, track, artist, input, previous),
  });
});

const trackJobFields = (job: HistoryJob | null | undefined) => ({
  jobId: job?.id,
  trackName: job?.trackName,
  artistName: job?.artistName,
  albumName: job?.albumName,
  albumMbid: job?.albumMbid,
  requestGroupId: job?.requestGroupId,
  playlistId: job?.playlistId || job?.playlistType,
  downloadSource: job?.downloadSource,
  downloadClient: job?.downloadClient,
  href: buildTrackJobHref(job),
});

const recordTrackJob = (job: HistoryJob | null | undefined, patch: TrackJobActivityInput) =>
  recordTrackJobActivity({ ...trackJobFields(job), ...patch });

export const recordTrackJobSearching = recorder((job: HistoryJob | null | undefined) =>
  recordTrackJob(job, {
    status: "processing",
    statusLabel: "Searching",
  }),
);

export const getTrackJobRequesterId = (jobId: string) =>
  requesterFromMetadata(dbOps.getAurralHistoryById(stableId("track_download", jobId))?.metadata)
    ?.userId ?? null;

const backfillTrackJobRequester = (existing: AurralHistoryEntry, user: RequesterUser | null) => {
  if (user?.id == null || existing.metadata?.userId != null) return;
  dbOps.insertAurralHistory({
    ...existing,
    metadata: { ...existing.metadata, ...requesterFromUser(user) },
  });
};

export const recordTrackJobQueued = recorder(
  (
    job: HistoryJob | null | undefined,
    user: RequesterUser | null = null,
    upgrade: TrackUpgrade | null = null,
  ) => {
    const jobId = String(job?.id || "").trim();
    if (!jobId) return null;
    const existing = dbOps.getAurralHistoryById(stableId("track_download", jobId));
    if (existing) {
      backfillTrackJobRequester(existing, user);
      return null;
    }
    return recordTrackJob(job, {
      user,
      upgrade,
      status: "pending",
      statusLabel: "Queued",
      title: `Queued ${job?.trackName || "track"}`,
    });
  },
);

export const recordTrackJobRequeued = recorder((job: HistoryJob | null | undefined) =>
  recordTrackJob(job, {
    status: "pending",
    statusLabel: "Queued",
    title: `Queued ${job?.trackName || "track"}`,
  }),
);

export const recordTrackJobDownloading = recorder((job: HistoryJob | null | undefined) =>
  recordTrackJob(job, {
    status: "processing",
    statusLabel: "Downloading",
    title: `Downloading ${job?.trackName || "track"}${downloadClientSuffix(job)}`,
  }),
);

export const recordTrackJobWaiting = recorder(
  (job: HistoryJob | null | undefined, reason: string) =>
    recordTrackJob(job, {
      status: "processing",
      statusLabel: "Waiting",
      title: `Waiting to download ${job?.trackName || "track"}${downloadClientSuffix(job)}`,
      subtitle: reason,
    }),
);

export const recordTrackJobMoving = recorder((job: HistoryJob | null | undefined) =>
  recordTrackJob(job, {
    status: "processing",
    statusLabel: "Moving",
    title: `Moving ${job?.trackName || "track"} into playlist library`,
  }),
);

export const recordTrackJobCompleted = recorder(
  (job: HistoryJob | null | undefined, statusLabel: string = "Downloaded") =>
    recordTrackJob(job, {
      status: "completed",
      statusLabel,
      title: `${statusLabel === "Reused" ? "Reused" : "Downloaded"} ${job?.trackName || "track"}`,
      subtitle: `${job?.artistName || "Artist"} · ${resolvePlaylistName(job?.playlistId || job?.playlistType)}`,
    }),
);

export const recordTrackJobFailed = recorder(
  (job: HistoryJob | null | undefined, message: string = "Download failed") =>
    recordTrackJob(job, {
      status: "failed",
      statusLabel: "Failed",
      title: `Failed to download ${job?.trackName || "track"}`,
      subtitle: String(message || "").trim() || `${job?.artistName || "Artist"}`,
    }),
);

export const recordTrackJobCancelled = recorder((job: HistoryJob | null | undefined) =>
  recordTrackJob(job, {
    status: "cancelled",
    statusLabel: "Cancelled",
    title: `Cancelled ${job?.trackName || "track"}`,
  }),
);

export const recordTrackJobBlocked = recorder(
  (job: HistoryJob, message: string = "Blocked for review") =>
    recordTrackJob(job, {
      status: "blocked",
      statusLabel: "Review",
      title: `Review needed for ${job.trackName || "track"}`,
      subtitle: String(message || "").trim() || `${job.artistName || "Artist"}`,
      sourceFilename: resolveBlockedJobSourceFilename(job),
      releaseTitle: resolveBlockedJobReleaseTitle(job),
    }),
);
