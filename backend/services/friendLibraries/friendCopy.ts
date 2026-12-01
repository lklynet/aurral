import fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { resolveAurralDataDir } from "../../config/data-dir.ts";
import { db } from "../../config/db-sqlite.ts";
import { UnsupportedTagFormatError } from "../audioTags.ts";
import { recordTrackJobQueued } from "../aurralHistoryService.ts";
import { resolveDownloadRoot } from "../downloadPaths.ts";
import {
  isPipelinePayloadActive,
  withPipelineCommitLock,
} from "../downloadJobs/downloadCancellation.ts";
import { downloadTracker } from "../downloadJobs/downloadTracker.ts";
import { downloadWorker } from "../downloadJobs/downloadWorker.ts";
import type { PipelinePayload } from "../downloadPipeline.ts";
import {
  buildTrackFileName,
  commitDownloadedFile,
  joinUnderRoot,
  writeAudioMetadata,
} from "../downloadUtils.ts";
import { parseFile } from "../musicMetadata.ts";
import { finalizePipelineJobSuccess } from "../pipelineHelpers.ts";
import {
  deleteFriendLibraryDownload,
  getConnectedFriendLibrary,
  getFriendLibraryDownload,
  parseFriendMediaPath,
  saveFriendLibraryDownload,
} from "./friendLibraryStore.ts";
import { fetchPeer, FriendLibraryError } from "./peerClient.ts";

const FORMATS = new Set([
  "flac",
  "mp3",
  "mp4",
  "m4a",
  "ogg",
  "oga",
  "opus",
  "wav",
  "aac",
  "aiff",
  "aif",
  "wma",
  "webm",
  "ape",
  "wv",
]);

type FriendTrackCandidate = {
  trackId: number;
  albumId: number;
  trackMbid: string | null;
  trackTitle: string;
  artistName: string | null;
  artistMbid: string | null;
  albumTitle: string;
  albumMbid: string | null;
  releaseGroupMbid: string | null;
  discNumber: number;
  trackNumber: number;
  mediaPath: string;
  format: string | null;
  friendHandle: string;
  hasLocalCopy: number;
};

const friendTracksForAlbumStmt = db.prepare<
  [number, string | null, string | null],
  FriendTrackCandidate
>(`
  SELECT
    track.id AS trackId,
    album.id AS albumId,
    track.mbid AS trackMbid,
    track.title AS trackTitle,
    COALESCE(track.artist_name, artist.name) AS artistName,
    artist.mbid AS artistMbid,
    album.title AS albumTitle,
    album.mbid AS albumMbid,
    album.release_group_mbid AS releaseGroupMbid,
    album_track.disc_number AS discNumber,
    album_track.track_number AS trackNumber,
    media.path AS mediaPath,
    media.format AS format,
    friend.handle AS friendHandle,
    EXISTS (
      SELECT 1 FROM library_media_files AS own
      WHERE own.track_id = track.id
        AND (own.album_id = album.id OR own.album_id IS NULL)
        AND own.source IN ('aurral', 'readonly')
        AND own.available = 1
    ) AS hasLocalCopy
  FROM library_album_tracks AS album_track
  JOIN library_albums AS album ON album.id = album_track.album_id
  JOIN library_artists AS artist ON artist.id = album.artist_id
  JOIN library_tracks AS track ON track.id = album_track.track_id
  JOIN library_media_files AS media
    ON media.track_id = track.id
    AND (media.album_id = album.id OR media.album_id IS NULL)
    AND media.source = 'friend'
    AND media.available = 1
  JOIN connected_friend_libraries AS friend ON friend.id = media.friend_library_id
  WHERE album.id = ?
    AND (? IS NULL OR media.friend_library_id = ?)
  ORDER BY album_track.disc_number, album_track.track_number, track.id
`);

function queueFriendCandidate(candidate: FriendTrackCandidate) {
  const parsed = parseFriendMediaPath(candidate.mediaPath);
  if (!parsed) return null;
  const jobId = downloadTracker.addJob(
    {
      trackName: candidate.trackTitle,
      artistName: candidate.artistName || "Unknown Artist",
      albumName: candidate.albumTitle,
      artistMbid: candidate.artistMbid || undefined,
      albumMbid: candidate.releaseGroupMbid || candidate.albumMbid || undefined,
      releaseMbid: candidate.albumMbid || undefined,
      trackMbid: candidate.trackMbid || undefined,
      trackNumber: candidate.trackNumber || undefined,
      discNumber: candidate.discNumber || undefined,
    },
    "library",
    { cause: { kind: "share", playlistId: null } },
  );
  if (!jobId) return null;
  saveFriendLibraryDownload(jobId, {
    grantId: parsed.grantId,
    remoteAlbumId: parsed.remoteAlbumId,
    remoteTrackId: parsed.remoteTrackId,
    format: candidate.format,
  });
  const job = downloadTracker.getJob(jobId);
  if (job) recordTrackJobQueued(job);
  return jobId;
}

export function queueFriendCopy({
  albumId,
  trackId,
  friendLibraryId,
}: {
  albumId: number;
  trackId?: number;
  friendLibraryId?: string;
}) {
  const grantFilter = friendLibraryId ?? null;
  const rows = friendTracksForAlbumStmt.all(albumId, grantFilter, grantFilter);
  const filtered = rows.filter(
    (row) => row.hasLocalCopy === 0 && (trackId == null || row.trackId === trackId),
  );
  if (filtered.length === 0) {
    throw new FriendLibraryError("No friend tracks to copy for this selection.", 404);
  }
  const seen = new Set<number>();
  const queuedIds: string[] = [];
  for (const row of filtered) {
    if (seen.has(row.trackId)) continue;
    seen.add(row.trackId);
    const jobId = queueFriendCandidate(row);
    if (jobId) queuedIds.push(jobId);
  }
  if (queuedIds.length > 0) {
    downloadWorker.wake(0);
  }
  return {
    queued: queuedIds.length,
    friendHandle: filtered[0]!.friendHandle,
  };
}

const formatFromContentType = (contentType: string | null) => {
  const mime = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime === "audio/flac") return "flac";
  if (mime === "audio/mpeg") return "mp3";
  if (mime === "audio/mp4") return "m4a";
  if (mime === "audio/ogg") return "ogg";
  if (mime === "audio/aac") return "aac";
  if (mime === "audio/wav" || mime === "audio/x-wav") return "wav";
  if (mime === "audio/aiff" || mime === "audio/x-aiff") return "aiff";
  if (mime === "audio/webm") return "webm";
  return "";
};

export async function processFriendLibraryDownload(payload: PipelinePayload) {
  const job = downloadTracker.getJob(payload.jobId);
  const transfer = getFriendLibraryDownload(payload.jobId);
  if (!job || !transfer || !isPipelinePayloadActive(payload)) return null;

  const connected = getConnectedFriendLibrary(transfer.grant_id);
  if (!connected) {
    deleteFriendLibraryDownload(job.id);
    throw new Error("This friend's library is no longer connected.");
  }

  downloadTracker.setDownloading(job.id);
  const response = await fetchPeer(
    transfer.grant_id,
    `/share/library/stream/${transfer.remote_album_id}/${transfer.remote_track_id}?format=raw`,
    { timeoutMs: 15 * 60 * 1000 },
  );
  if (!response?.ok || !response.body) {
    throw new Error(
      `Could not copy from @${connected.handle}. Their server may be offline or sharing stopped.`,
    );
  }

  const format =
    (transfer.format || "").toLowerCase() ||
    formatFromContentType(response.headers.get("content-type"));
  if (!FORMATS.has(format)) {
    throw new Error("The friend's track has an unsupported audio format.");
  }

  const directory = path.join(resolveAurralDataDir(), "friend-downloads", job.id);
  const stagingPath = path.join(directory, `track.${format}`);
  try {
    await fs.mkdir(directory, { recursive: true });
    let bytes = 0;
    const expectedLength = Number(response.headers.get("content-length") ?? "");
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        if (!isPipelinePayloadActive(payload)) {
          return done(new Error("The friend copy was cancelled."));
        }
        if (bytes > 2 * 1024 ** 3) {
          return done(new Error("The friend's file exceeds the 2 GB import limit."));
        }
        done(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>),
      limit,
      createWriteStream(stagingPath),
    );
    if (
      !bytes ||
      (Number.isFinite(expectedLength) && expectedLength > 0 && bytes !== expectedLength)
    ) {
      throw new Error("The file copy from your friend was incomplete. Try again.");
    }
    const metadata = await parseFile(stagingPath);
    if (!metadata.format.codec || !metadata.format.duration) {
      throw new Error("The copied file is not a readable audio file.");
    }
    const result = await withPipelineCommitLock(payload, async () => {
      try {
        await writeAudioMetadata(stagingPath, {
          ...job,
          albumArtist: metadata.common.albumArtist || undefined,
        });
      } catch (error) {
        if (!(error instanceof UnsupportedTagFormatError)) throw error;
      }
      const finalDirectory = joinUnderRoot(resolveDownloadRoot(), payload.destination || "");
      const finalPath = await commitDownloadedFile(
        stagingPath,
        path.join(finalDirectory, buildTrackFileName(job, `.${format}`)),
      );
      deleteFriendLibraryDownload(job.id);
      return finalizePipelineJobSuccess({ downloadTracker, job, committedFinalPath: finalPath });
    });
    return result.cancelled ? null : result.result;
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}
