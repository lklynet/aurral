import { db } from "../config/db-sqlite.ts";
import { dbOps } from "../db/helpers/index.ts";
import type { AurralHistoryEntry } from "../db/helpers/history.ts";
import type { DownloadJob, JobFields } from "./downloadJobs/downloadTracker.ts";
import { isRecord } from "../../lib/isRecord.ts";
import { logger, safeLogDiagnostic } from "./logger.ts";

type AlbumGrabJob = Pick<DownloadJob, "id" | "createdAt"> & { status: string } & JobFields<
    | "playlistType"
    | "requestGroupId"
    | "albumMbid"
    | "albumName"
    | "artistName"
    | "trackMbid"
    | "trackNumber"
    | "discNumber"
    | "trackName"
    | "error"
    | "completedAt"
    | "downloadSource"
    | "downloadClient"
  >;

type AlbumGrabPayload = {
  jobId: string;
  albumGrab?: boolean;
  albumGroupJobIds?: string[] | null;
  phase?: string;
  source?: string | null;
};

type AlbumGrabManifest = {
  id: string;
  requestGroupId: string;
  albumMbid: string;
  memberJobIds: string[];
  requestedAt: string;
  phase: string;
  source: string | null;
  fallbackReason: string | null;
  completedAt?: string | null;
};

type HistoryEntryOf<Metadata> = Omit<AurralHistoryEntry, "metadata"> & {
  id: string;
  metadata: Metadata;
};

const trackHistoryId = (jobId: string) => `aurral-track_download-${jobId}`;

function asAlbumGrabManifest(value: unknown): AlbumGrabManifest | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.id !== "string" ||
    typeof value.requestGroupId !== "string" ||
    typeof value.albumMbid !== "string" ||
    !Array.isArray(value.memberJobIds) ||
    typeof value.requestedAt !== "string" ||
    typeof value.phase !== "string"
  ) {
    return null;
  }
  return {
    id: value.id,
    requestGroupId: value.requestGroupId,
    albumMbid: value.albumMbid,
    memberJobIds: value.memberJobIds.filter((item): item is string => typeof item === "string"),
    requestedAt: value.requestedAt,
    phase: value.phase,
    source: typeof value.source === "string" ? value.source : null,
    fallbackReason: typeof value.fallbackReason === "string" ? value.fallbackReason : null,
    ...((typeof value.completedAt === "string" || value.completedAt === null) && {
      completedAt: value.completedAt,
    }),
  };
}

function getAlbumGrabManifestEntry(id: string): HistoryEntryOf<AlbumGrabManifest> | null {
  const entry = dbOps.getAurralHistoryById(id);
  if (!entry?.id) return null;
  const metadata = asAlbumGrabManifest(entry.metadata);
  return metadata ? { ...entry, id: entry.id, metadata } : null;
}

export function getAlbumGrabActivity(jobId: string) {
  const id = dbOps.getAurralHistoryById(trackHistoryId(jobId))?.metadata?.albumGrabId;
  return typeof id === "string" ? getAlbumGrabManifestEntry(id)?.metadata || null : null;
}

export function recordAlbumGrabQueued(
  payload: AlbumGrabPayload | null | undefined,
  jobs: AlbumGrabJob[],
) {
  if (payload?.albumGrab !== true || !Array.isArray(payload.albumGroupJobIds)) return;
  const leader = jobs.find((job) => job.id === payload.jobId);
  if (!leader || leader.playlistType !== "library" || !leader.requestGroupId || !leader.albumMbid)
    return;
  const members = payload.albumGroupJobIds
    .map((id) => jobs.find((job) => job.id === id))
    .filter(
      (job): job is AlbumGrabJob =>
        job !== undefined &&
        job.playlistType === "library" &&
        job.requestGroupId === leader.requestGroupId &&
        job.albumMbid === leader.albumMbid,
    );
  if (members.length < 2) return;
  try {
    const previous = getAlbumGrabActivity(leader.id);
    const id = previous?.id || `aurral-album_grab-${leader.id}`;
    const requestedAt =
      previous?.requestedAt ||
      new Date(Math.min(...members.map((job) => job.createdAt))).toISOString();
    const manifest = previous || {
      id,
      requestGroupId: leader.requestGroupId,
      albumMbid: leader.albumMbid,
      memberJobIds: members.map((job) => job.id),
      requestedAt,
      phase: "search",
      source: null,
      fallbackReason: null,
    };
    dbOps.insertAurralHistory({
      id,
      kind: "album_grab",
      title: leader.albumName || "Album download",
      status: "processing",
      metadata: manifest,
      createdAt: Date.now(),
    });
    for (const job of members) {
      const existing = dbOps.getAurralHistoryById(trackHistoryId(job.id));
      const position = job.trackMbid
        ? db
            .prepare<
              [
                string | null | undefined,
                string | null | undefined,
                string | null | undefined,
                number,
              ],
              { discNumber: number; trackNumber: number }
            >(`
        SELECT relation.disc_number AS discNumber, relation.track_number AS trackNumber
        FROM library_album_tracks relation
        JOIN library_albums album ON album.id = relation.album_id
        JOIN library_tracks track ON track.id = relation.track_id
        WHERE (album.mbid = ? OR album.release_group_mbid = ?) AND track.mbid = ?
          AND relation.track_number = ?
        ORDER BY relation.disc_number LIMIT 1
      `)
            .get(job.albumMbid, job.albumMbid, job.trackMbid, job.trackNumber || 0)
        : null;
      dbOps.insertAurralHistory({
        ...existing,
        id: trackHistoryId(job.id),
        kind: "track_download",
        title: existing?.title || `Queued ${job.trackName}`,
        status: existing?.status || "pending",
        statusLabel: existing?.statusLabel || "Queued",
        createdAt: existing?.createdAt || job.createdAt,
        metadata: {
          ...existing?.metadata,
          jobId: job.id,
          playlistId: "library",
          trackName: job.trackName,
          artistName: job.artistName,
          albumName: job.albumName,
          discNumber:
            job.discNumber || position?.discNumber || existing?.metadata?.discNumber || null,
          trackNumber: position?.trackNumber || job.trackNumber,
          albumGrabId: id,
          requestedAt,
        },
      });
    }
  } catch (error) {
    logger.warn("history", "Could not record album download activity", {
      reason: safeLogDiagnostic(error),
    });
  }
}

export function recordAlbumTrackState(job: AlbumGrabJob, importedSource: string | null = null) {
  try {
    const existing = dbOps.getAurralHistoryById(trackHistoryId(job.id));
    if (!existing?.metadata?.albumGrabId) return;
    const manifest = getAlbumGrabManifestEntry(existing.metadata.albumGrabId);
    if (!manifest) return;
    const status =
      job.status === "done"
        ? "completed"
        : ["downloading", "cancel_requested"].includes(job.status)
          ? "processing"
          : job.status;
    const previousErrors = [
      ...new Set(
        [...(existing.metadata.previousErrors || []), job.error].filter((error): error is string =>
          Boolean(error),
        ),
      ),
    ].slice(-10);
    const statusLabel = {
      completed: "Downloaded",
      failed: "Failed",
      cancelled: "Cancelled",
      blocked: "Review",
      pending: "Queued",
      processing: "Downloading",
    }[status];
    dbOps.insertAurralHistory({
      ...existing,
      status,
      statusLabel,
      title: `${statusLabel} ${job.trackName}`,
      subtitle: job.error || `${job.artistName} · library`,
      createdAt: Date.now(),
      metadata: {
        ...existing.metadata,
        previousErrors,
        actualDownloadSource:
          importedSource ||
          job.downloadSource ||
          (status === "completed" ? existing.metadata.actualDownloadSource : null) ||
          null,
        completedAt: job.completedAt ? new Date(job.completedAt).toISOString() : null,
        downloadMethod: importedSource
          ? "album"
          : status === "completed"
            ? existing.metadata.downloadMethod || "track"
            : null,
        downloadSource: importedSource || job.downloadSource || null,
        downloadClient: job.downloadClient || null,
      },
    });
    const members = manifest.metadata.memberJobIds.map((id) =>
      dbOps.getAurralHistoryById(trackHistoryId(id)),
    );
    const presentMembers = members.filter((entry): entry is AurralHistoryEntry => Boolean(entry));
    const terminal =
      presentMembers.length === members.length &&
      presentMembers.every((entry) => ["completed", "failed", "cancelled"].includes(entry.status));
    dbOps.insertAurralHistory({
      ...manifest,
      createdAt: Date.now(),
      metadata: {
        ...manifest.metadata,
        completedAt: terminal
          ? new Date(
              Math.max(
                ...presentMembers.map((entry) => {
                  const completedAt =
                    isRecord(entry.metadata) && typeof entry.metadata.completedAt === "string"
                      ? entry.metadata.completedAt
                      : "";
                  return Date.parse(completedAt) || entry.createdAt;
                }),
              ),
            ).toISOString()
          : null,
      },
    });
  } catch (error) {
    logger.warn("history", "Could not record album track outcome", {
      reason: safeLogDiagnostic(error),
    });
  }
}

export function recordAlbumGrabPhase(
  payload: AlbumGrabPayload,
  fallbackReason: string | null = null,
) {
  try {
    const activity = getAlbumGrabActivity(payload?.jobId);
    if (!activity) return;
    const existing = dbOps.getAurralHistoryById(activity.id)!;
    dbOps.insertAurralHistory({
      ...existing,
      createdAt: Date.now(),
      metadata: {
        ...activity,
        phase: fallbackReason ? "tracks" : payload.phase,
        source: payload.source || activity.source,
        fallbackReason: fallbackReason || activity.fallbackReason,
      },
    });
  } catch (error) {
    logger.warn("history", "Could not record album download phase", {
      reason: safeLogDiagnostic(error),
    });
  }
}

// An album request's tracks show as that album while they wait for the
// worker, before their first track starts the album attempt.
export function queuedAlbumGrabs(jobs: AlbumGrabJob[]) {
  const waiting = jobs.flatMap(({ requestGroupId, albumMbid, ...job }) =>
    job.status === "pending" && job.playlistType === "library" && requestGroupId && albumMbid
      ? [{ ...job, requestGroupId, albumMbid }]
      : [],
  );
  const grabs = new Map<string, AlbumGrabManifest>();
  const albums = Map.groupBy(waiting, (job) => `${job.requestGroupId}:${job.albumMbid}`);
  for (const [key, members] of albums) {
    const [first, ...rest] = members;
    if (!first || rest.length === 0) continue;
    const grab: AlbumGrabManifest = {
      id: `aurral-album_queued-${key}`,
      requestGroupId: first.requestGroupId,
      albumMbid: first.albumMbid,
      memberJobIds: members.map((job) => job.id),
      requestedAt: new Date(Math.min(...members.map((job) => job.createdAt))).toISOString(),
      phase: "queued",
      source: null,
      fallbackReason: null,
    };
    for (const job of members) grabs.set(job.id, grab);
  }
  return grabs;
}

export function expandAlbumGrabHistory(
  entries: AurralHistoryEntry[],
  since: number,
  canViewEntry: (entry: AurralHistoryEntry) => boolean,
) {
  const expanded = new Map(
    entries.map((entry): [string | null, AurralHistoryEntry] => [entry.id, entry]),
  );
  const manifests = new Map<string, AlbumGrabManifest>();
  for (const entry of entries) {
    const id =
      entry.kind === "album_grab"
        ? entry.id
        : isRecord(entry.metadata) && typeof entry.metadata.albumGrabId === "string"
          ? entry.metadata.albumGrabId
          : null;
    if (!id || manifests.has(id)) continue;
    const manifest = getAlbumGrabManifestEntry(id)?.metadata;
    if (manifest) manifests.set(id, manifest);
  }
  for (const manifest of manifests.values()) {
    const visibleMemberJobIds: string[] = [];
    for (const jobId of manifest.memberJobIds) {
      const id = trackHistoryId(jobId);
      const entry = expanded.get(id) || dbOps.getAurralHistoryById(id);
      if (entry && !canViewEntry(entry)) continue;
      visibleMemberJobIds.push(jobId);
      if (entry && entry.createdAt >= since) expanded.set(id, entry);
    }
    manifest.memberJobIds = visibleMemberJobIds;
  }
  return { entries: [...expanded.values()], manifests };
}
