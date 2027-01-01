import { getLibraryForAlbumIds } from "./libraryQueryService.ts";
import {
  collectAlbumTrackTitles,
  resolveAurralOwnedTrackJobFromLibrary,
} from "./libraryTrackResearchService.ts";
import { downloadTracker, type DownloadJob } from "./downloadJobs/downloadTracker.ts";
import { withCompilationCredit } from "./downloadJobs/compilationCredit.ts";
import { readReleaseManifest } from "./releaseResolver.ts";
import { finalizeQualityUpgradeFailure } from "./qualityUpgradeOutcome.ts";
import { recordTrackJobQueued } from "./aurralHistoryService.ts";
import { pluginIdFromSource } from "./plugins/pluginStore.ts";

// Albums from the built-in Tidarr and deemix, which are plugins now, can still be replaced.
const RELEASE_SOURCES = new Set(["usenet", "qbittorrent", "tidarr"]);

function slskdSource(job: DownloadJob) {
  return job.remoteUsername && job.remoteFilename
    ? { source: "slskd", key: `${job.remoteUsername}\0${job.remoteFilename}` }
    : null;
}

function currentSource(job: DownloadJob) {
  const source = job.downloadSource;
  if (source === "slskd") return slskdSource(job);
  const guid = job.releaseGuid;
  if (!source || !guid) return null;
  if (RELEASE_SOURCES.has(source)) {
    return job.albumMbid
      ? { source, key: guid.startsWith("album:") ? guid : `album:${guid}` }
      : null;
  }
  // Older album grabs stored a bare Deezer ID, indistinguishable from a track ID.
  if (source === "deemix") return guid.startsWith("album:") ? { source, key: guid } : null;
  return source === "ytdlp" || pluginIdFromSource(source) ? { source, key: guid } : null;
}

export function planLibraryAlbumResearch(albumId: unknown) {
  const id = Number(albumId);
  const library = Number.isSafeInteger(id) && id > 0 ? getLibraryForAlbumIds({ ids: [id] }) : null;
  const albumTrackTitles = library ? collectAlbumTrackTitles(id, library) : [];
  const skippedReasons = { notAurralOwned: 0, alreadySearching: 0, unknownSource: 0 };
  const candidates: { job: DownloadJob; source: string; key: string }[] = [];
  let owned = 0;
  for (const track of library?.tracks || []) {
    const job = library
      ? resolveAurralOwnedTrackJobFromLibrary(library, track, { albumId: id, albumTrackTitles })
      : null;
    if (!job) {
      skippedReasons.notAurralOwned += 1;
      continue;
    }
    owned += 1;
    if (downloadTracker.findActiveUpgradeJob(job)) {
      skippedReasons.alreadySearching += 1;
      continue;
    }
    const origin = currentSource(job);
    if (!origin) {
      skippedReasons.unknownSource += 1;
      continue;
    }
    candidates.push({ job, ...origin });
  }
  return {
    candidates,
    owned,
    queued: candidates.length,
    skipped: Object.values(skippedReasons).reduce((sum, count) => sum + count, 0),
    skippedReasons,
  };
}

type AlbumResearchPlan = ReturnType<typeof planLibraryAlbumResearch>;

function skip(plan: AlbumResearchPlan, reason: keyof AlbumResearchPlan["skippedReasons"]) {
  plan.skippedReasons[reason] += 1;
  plan.skipped += 1;
}

async function addReplacementJobs(plan: AlbumResearchPlan, ids: string[]) {
  for (const candidate of plan.candidates) {
    const job = await withCompilationCredit(candidate.job.id);
    const origin = job && currentSource(job);
    if (!origin) {
      skip(plan, "unknownSource");
      continue;
    }
    const id = downloadTracker.addReplacementSearchJob(job);
    if (!id) {
      skip(plan, "alreadySearching");
      continue;
    }
    ids.push(id);
    downloadTracker.recordDeniedSource(id, origin.source, origin.key, { explicit: true });
    recordTrackJobQueued(downloadTracker.getJob(id));
  }
}

async function enqueueAlbumResearch(
  ids: string[],
  manifest: Awaited<ReturnType<typeof readReleaseManifest>>["manifest"],
) {
  const leader = ids[0];
  if (!manifest || !leader) {
    for (const id of ids) {
      if (!downloadTracker.enqueueDownloadPipeline(id))
        throw new Error("Could not queue an album replacement search");
    }
    return;
  }
  if (
    !downloadTracker.enqueueDownloadPipeline(leader, {
      release: manifest,
      albumResearchJobIds: ids,
    })
  )
    throw new Error("Could not queue an album replacement search");
  for (const id of ids) {
    const job = downloadTracker.getJob(id);
    if (job?.status === "pending" && !downloadTracker.isSlskdDispatched(id))
      await finalizeQualityUpgradeFailure(job, "Track is not on the album's release");
  }
}

export async function researchLibraryAlbum(albumId: unknown) {
  const plan = planLibraryAlbumResearch(albumId);
  const ids: string[] = [];
  try {
    const first = plan.candidates[0]?.job;
    const { manifest } = first
      ? await readReleaseManifest(first.albumMbid, first.releaseMbid)
      : { manifest: null };
    await addReplacementJobs(plan, ids);
    await enqueueAlbumResearch(ids, manifest);
    return {
      success: true,
      queued: ids.length,
      skipped: plan.skipped,
      skippedReasons: plan.skippedReasons,
    };
  } catch (error) {
    for (const id of ids) {
      const job = downloadTracker.getJob(id);
      if (job)
        await finalizeQualityUpgradeFailure(job, "Could not queue an album replacement search");
    }
    throw error;
  }
}
