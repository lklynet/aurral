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
import { DownloadWorker, downloadWorker, startWorkerIfPending } from "./downloadWorker.ts";
import {
  prepareFastYtdlpTrackHere,
  resolvePreviewHere,
  resolvePreviewUrlHere,
  type FastYtdlpPrepareTrack,
} from "../ytdlpPrepare.ts";

type Worker = DownloadWorker;

const owner = () => {
  if (!(downloadWorker instanceof DownloadWorker)) {
    throw new Error("Download worker process requires the download owner");
  }
  return downloadWorker;
};

export const downloadOwnerCommands = {
  start: () => owner().start(),
  startIfPending: () => startWorkerIfPending(),
  stop: () => owner().stop(),
  stopAndDrain: () => owner().stopAndDrain(),
  wake: (...args: Parameters<Worker["wake"]>) => owner().wake(...args),
  async wakeOrStart(delayMs?: number) {
    const worker = owner();
    if (worker.running) worker.wake(delayMs);
    else await worker.start();
    return true;
  },
  researchMissingTracks: (...args: Parameters<Worker["researchMissingTracks"]>) =>
    owner().researchMissingTracks(...args),
  setRetryCyclePaused: (...args: Parameters<Worker["setRetryCyclePaused"]>) =>
    owner().setRetryCyclePaused(...args),
  updateWorkerSettings: (...args: Parameters<Worker["updateWorkerSettings"]>) =>
    owner().updateWorkerSettings(...args),
  checkPlaylistComplete: (...args: Parameters<Worker["checkPlaylistComplete"]>) =>
    owner().checkPlaylistComplete(...args),
  blockPlaylist: (...args: Parameters<Worker["blockPlaylist"]>) => owner().blockPlaylist(...args),
  unblockPlaylist: (...args: Parameters<Worker["unblockPlaylist"]>) =>
    owner().unblockPlaylist(...args),
  waitForPlaylistIdle: (...args: Parameters<Worker["waitForPlaylistIdle"]>) =>
    owner().waitForPlaylistIdle(...args),
  waitForIdle: () => owner().waitForIdle(),
  pruneOrphanedJobState: () => owner().pruneOrphanedJobState(),
  scheduleReuseLinkRepair: (...args: Parameters<Worker["scheduleReuseLinkRepair"]>) =>
    owner().scheduleReuseLinkRepair(...args),
  queueQualityUpgradeForJob: (jobId: string) => queueQualityUpgrade(downloadTracker.getJob(jobId)),
  clearPendingByPlaylist: (playlistType: string) =>
    downloadTracker.clearPendingByPlaylistType(playlistType),
  enqueueManualMissingSelection: (
    ...args: Parameters<typeof downloadTracker.enqueueManualSelection>
  ) => downloadTracker.enqueueManualSelection(...args),
  enqueueManualReviewSelection: (
    ...args: Parameters<typeof downloadTracker.enqueueManualReviewSelection>
  ) => downloadTracker.enqueueManualReviewSelection(...args),
  enqueueManualReplacementSelection: (
    ...args: Parameters<typeof downloadTracker.enqueueManualReplacementSelection>
  ) => downloadTracker.enqueueManualReplacementSelection(...args),
  followChangedLibraryFiles,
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
