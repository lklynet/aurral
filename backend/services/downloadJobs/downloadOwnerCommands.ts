import { pauseYoutube } from "../apiClients/youtubeLimit.ts";
import { runLinkLibraryFile } from "./linkLibraryFile.ts";
import { importDiskFileToJob, importUploadedFileToJob } from "./importDiskFile.ts";
import { asAppError } from "../../../lib/errors.ts";
import {
  cancelTrackDownload,
  cancelTrackDownloads,
  retryTrackDownload,
  retryTrackDownloads,
} from "../albumJobs.ts";
import { syncStaticPlaylistImportHere } from "../importLists/importListSync.ts";
import { queueQualityUpgrade } from "../qualityProfileService.ts";
import { approveBlockedJob, denyBlockedJob } from "./blockedJobReview.ts";
import { downloadTracker } from "./downloadTracker.ts";
import { followChangedLibraryFiles } from "./fileReuse.ts";
import { settleMissingFiles } from "./missingFiles.ts";
import { DownloadWorker, downloadWorker, startWorkerIfPending } from "./downloadWorker.ts";
import {
  prepareFastYtdlpTrackHere,
  resolvePreviewHere,
  resolvePreviewUrlHere,
  type FastYtdlpPrepareTrack,
} from "../ytdlpPrepare.ts";

if (!(downloadWorker instanceof DownloadWorker)) {
  throw new Error("Download worker process requires the download owner");
}
const worker = downloadWorker;

export const downloadOwnerCommands = {
  start: worker.start.bind(worker),
  startIfPending: startWorkerIfPending,
  stop: worker.stop.bind(worker),
  stopAndDrain: worker.stopAndDrain.bind(worker),
  async wakeOrStart(delayMs?: number) {
    if (worker.running) worker.wake(delayMs);
    else await worker.start();
    return true;
  },
  researchMissingTracks: worker.researchMissingTracks.bind(worker),
  setRetryCyclePaused: worker.setRetryCyclePaused.bind(worker),
  updateWorkerSettings: worker.updateWorkerSettings.bind(worker),
  checkPlaylistComplete: worker.checkPlaylistComplete.bind(worker),
  blockPlaylist: worker.blockPlaylist.bind(worker),
  unblockPlaylist: worker.unblockPlaylist.bind(worker),
  waitForPlaylistIdle: worker.waitForPlaylistIdle.bind(worker),
  waitForIdle: () => worker.waitForIdle(),
  pruneOrphanedJobState: worker.pruneOrphanedJobState.bind(worker),
  scheduleReuseLinkRepair: worker.scheduleReuseLinkRepair.bind(worker),
  queueQualityUpgradeForJob: (jobId: string) => queueQualityUpgrade(downloadTracker.getJob(jobId)),
  clearPendingByPlaylist: downloadTracker.clearPendingByPlaylistType.bind(downloadTracker),
  enqueueManualMissingSelection: downloadTracker.enqueueManualSelection.bind(downloadTracker),
  enqueueManualReviewSelection: downloadTracker.enqueueManualReviewSelection.bind(downloadTracker),
  enqueueManualReplacementSelection:
    downloadTracker.enqueueManualReplacementSelection.bind(downloadTracker),
  followChangedLibraryFiles,
  settleMissingFiles,
  resolvePreview: resolvePreviewHere,
  resolvePreviewUrl: resolvePreviewUrlHere,
  pauseYoutube,
  prepareFastYtdlpTrack: (track: FastYtdlpPrepareTrack) => prepareFastYtdlpTrackHere(track),
  approveBlockedJob,
  denyBlockedJob,
  cancelTrackDownload,
  cancelTrackDownloads,
  retryTrackDownload,
  retryTrackDownloads,
  linkLibraryFileToJob: runLinkLibraryFile,
  hasActiveLocalReplacement: (finalPath: string) =>
    downloadTracker.hasActiveLocalReplacement({ finalPath }),
  importDiskFileToJob,
  importUploadedFileToJob,
  async syncStaticPlaylistImport(options: Parameters<typeof syncStaticPlaylistImportHere>[0]) {
    try {
      return { ok: true as const, result: await syncStaticPlaylistImportHere(options) };
    } catch (error) {
      const failure = asAppError(error);
      return {
        ok: false as const,
        error: {
          message: failure?.message || "Playlist sync failed",
          code: failure?.code || null,
          statusCode: failure?.statusCode || null,
        },
      };
    }
  },
};

export type DownloadOwnerCommands = typeof downloadOwnerCommands;
