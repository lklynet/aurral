import fs from "node:fs/promises";
import path from "node:path";
import { asAppError } from "../../../lib/errors.ts";
import { db } from "../../config/db-sqlite.ts";
import { writeAudioTags } from "../audioTags.ts";
import { buildLibraryTrackPath } from "../downloadPaths.ts";
import { isAurralOwnedPath } from "../qualityProfile.ts";
import { adoptLibraryFileIdentity } from "./fileIdentity.ts";
import { downloadTracker } from "../downloadJobs/downloadTracker.ts";
import { downloadWorker } from "../downloadJobs/downloadWorker.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import { playlistManager } from "../playlists/playlistManager.ts";
import { scheduleLibraryScan } from "../libraryScanWorker.ts";
import { resolveAurralOwnedTrackJob } from "../libraryTrackResearchService.ts";

const refuse = <Status extends 400 | 404 | 409>(status: Status, error: string) => ({
  status,
  error,
});

const anyFilePath = db.prepare<[number], { path: string }>(
  `SELECT path FROM library_media_files
   WHERE track_id = ? AND available = 1 ORDER BY id LIMIT 1`,
);

// The title names the file, so a retitle is a rename: the tag, the job, the file
// and every playlist entry that names the job move together, or nothing does.
export async function retitleLibraryTrack({
  trackId,
  albumId,
  title,
}: {
  trackId: number;
  albumId: number | null;
  title: string;
}) {
  const nextTitle = title.trim();
  if (!nextTitle) return refuse(400, "A title is required");
  const found = resolveAurralOwnedTrackJob({ trackId, albumId });
  if (!found) {
    if (!anyFilePath.get(trackId)) return refuse(404, "Track not found");
    return refuse(409, "This file is in a read-only folder, so Aurral cannot rename it.");
  }
  if (found.status !== "done" || !found.finalPath) return refuse(409, "The track has no file yet");
  const previousPath = found.finalPath;
  if (!isAurralOwnedPath(previousPath)) {
    return refuse(409, "This file is in a read-only folder, so Aurral cannot rename it.");
  }
  const ext = path.extname(previousPath);
  await writeAudioTags(previousPath, { title: nextTitle });
  downloadTracker.setTrackName(found.id, nextTitle);
  const job = downloadTracker.getJob(found.id)!;
  // Keep the file in the album folder it already sits in; only the title names a
  // different file. The deriver takes the folder as the album name, as ingest does.
  const nextPath = buildLibraryTrackPath(
    downloadWorker.downloadRoot,
    {
      artistName: job.artistName,
      albumName: path.basename(path.dirname(previousPath)),
      trackName: job.trackName,
      trackNumber: job.trackNumber,
      discNumber: job.discNumber,
    },
    ext,
  );
  if (nextPath !== previousPath) {
    await fs.mkdir(path.dirname(nextPath), { recursive: true });
    await fs.rename(previousPath, nextPath);
    downloadTracker.updateFinalPath(job.id, nextPath);
  }
  await adoptLibraryFileIdentity(nextPath, { previousPath }).catch((error) => {
    console.warn(`[Library] The index could not follow a retitle: ${asAppError(error)?.message}`);
  });
  const playlistIds = flowPlaylistConfig.getStaticPlaylistIdsUsingJobs([job.id]);
  for (const playlistId of playlistIds) {
    const playlist = flowPlaylistConfig.getStaticPlaylist(playlistId);
    if (!playlist) continue;
    flowPlaylistConfig.updateStaticPlaylist(playlistId, {
      tracks: playlist.tracks.map((track) =>
        track.canonicalJobId === job.id ? { ...track, trackName: nextTitle } : track,
      ),
    });
  }
  await playlistManager.syncPlaylists({ entityIds: playlistIds });
  scheduleLibraryScan({ includeReadOnly: false, changedPaths: [previousPath, nextPath] });
  return { status: 200 as const, title: nextTitle };
}
