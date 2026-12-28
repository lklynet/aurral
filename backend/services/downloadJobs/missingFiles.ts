import path from "path";
import { db } from "../../config/db-sqlite.ts";
import type { PlaylistTracksRow } from "../../db/rows.ts";
import { logger } from "../logger.ts";
import {
  flowPlaylistConfig,
  invalidateFlowPlaylistConfigCache,
} from "../playlists/flowPlaylistConfig.ts";
import { discardLibraryJobs, linkTracksToLibrary } from "../playlists/playlistLibrary.ts";
import { playlistManager } from "../playlists/playlistManager.ts";
import { AURRAL_FLOWS_DIR, isPathInsideRoot, resolveDownloadRoot } from "../downloadPaths.ts";
import { withPlaylistMutationLock } from "./downloadLocks.ts";
import { downloadTracker, type DownloadJob } from "./downloadTracker.ts";
import { restoreCompletedTrack, syncPlaylistsUsing } from "./fileReuse.ts";

const unindexedDoneJobIdsStmt = db
  .prepare<[], string>(
    `SELECT id FROM download_jobs AS job
     WHERE status = 'done' AND final_path != '' AND upgrade_for_job_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM library_media_files AS media
         WHERE media.source IN ('aurral', 'readonly', 'flow')
           AND media.path = job.final_path AND media.available = 1
       )`,
  )
  .pluck();

// Smart playlists choose their songs from the Library again at each refresh.
const lostPlaylistTracksStmt = db.prepare<
  [],
  Pick<PlaylistTracksRow, "playlist_id" | "membership_id">
>(`
  SELECT pt.playlist_id, pt.membership_id
  FROM playlist_tracks AS pt
  JOIN playlists AS playlist ON playlist.id = pt.playlist_id
  WHERE pt.canonical_job_id IS NULL
    AND playlist.import_source_json ->> '$.recipe' IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM library_media_files AS media
      WHERE media.track_id = pt.library_track_id AND media.available = 1
        AND media.source NOT IN ('flow', 'friend')
    )
`);

async function settleMissingJobs() {
  const flowsRoot = path.join(resolveDownloadRoot(), AURRAL_FLOWS_DIR);
  const settled: DownloadJob[] = [];
  for (const id of unindexedDoneJobIdsStmt.all()) {
    const job = downloadTracker.getJob(id);
    // The reuse sweep downloads flow files again.
    if (job?.status !== "done" || isPathInsideRoot(path.resolve(job.finalPath), flowsRoot))
      continue;
    const { action } = await restoreCompletedTrack(job, { requeueOnMissing: false });
    const changed =
      action === "repaired" ||
      (action === "missing" &&
        (job.playlistType === "library"
          ? downloadTracker.setFileMissing(id, {
              finalPath: job.finalPath,
              cause: { kind: "missing", playlistId: null },
            })
          : downloadTracker.setPending(id, "Track file is missing")));
    if (changed) settled.push(job);
  }
  syncPlaylistsUsing(settled);
  return settled.length;
}

// A playlist song taken straight from the Library has no job, and one without
// a file or a job is hidden. Its own job lists it as missing. Aurral never
// downloaded it, so it waits for someone to ask.
async function settlePlaylistTracks(playlistId: string, lost: Set<string>) {
  const isLost = (track: { canonicalJobId?: string | null; membershipId?: string | null }) =>
    !track.canonicalJobId && lost.has(track.membershipId ?? "");
  const tracks = flowPlaylistConfig.getStaticPlaylist(playlistId)?.tracks.filter(isLost) ?? [];
  if (!tracks.length) return;
  const linked = await linkTracksToLibrary(tracks, { startedByPlaylist: null, download: false });
  const linkedById = new Map(linked.tracks.map((track) => [track.membershipId, track]));
  try {
    await withPlaylistMutationLock(playlistId, () => {
      invalidateFlowPlaylistConfigCache();
      const playlist = flowPlaylistConfig.getStaticPlaylist(playlistId);
      if (!playlist) return;
      flowPlaylistConfig.updateStaticPlaylist(playlistId, {
        tracks: playlist.tracks.map((track) =>
          isLost(track) ? (linkedById.get(track.membershipId) ?? track) : track,
        ),
      });
    });
    for (const { canonicalJobId } of linked.tracks) {
      if (!canonicalJobId) continue;
      downloadTracker.setFileMissing(canonicalJobId, {
        finalPath: null,
        cause: { kind: "playlist", playlistId },
      });
    }
  } finally {
    await discardLibraryJobs(linked.createdJobIds);
  }
  playlistManager.requestPlaylistSync([playlistId]);
}

// Call only after a scan that reached every folder.
export async function settleMissingFiles() {
  const jobs = await settleMissingJobs();
  const rows = lostPlaylistTracksStmt.all();
  if (rows.length) invalidateFlowPlaylistConfigCache();
  for (const [playlistId, lost] of Map.groupBy(rows, (row) => row.playlist_id)) {
    await settlePlaylistTracks(playlistId, new Set(lost.map((row) => row.membership_id)));
  }
  if (jobs || rows.length) {
    logger.info("library", "Marked files missing after a Library scan", {
      downloads: jobs,
      playlistTracks: rows.length,
    });
  }
}
