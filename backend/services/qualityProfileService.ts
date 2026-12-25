import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import path from "path";
import { parseFile } from "./musicMetadata.ts";
import { db } from "../config/db-sqlite.ts";
import type { LibraryMediaFilesRow } from "../db/rows.ts";
import { indexUnmonitoredJobs } from "./unmonitoredJobs.ts";
import { monitoredMediaCondition } from "./monitoring.ts";
import { getEnabledDownloadSources, upgradeSourceIds } from "./downloadSourceService.ts";
import {
  downloadTracker,
  linksLibraryFileIntoFlow,
  type DownloadJob,
  type DownloadJobState,
} from "./downloadJobs/downloadTracker.ts";
import { isPlaylistOwnerActive } from "./downloadJobs/playlistOwnerStatus.ts";
import { isPipelinePayloadActive } from "./downloadJobs/downloadCancellation.ts";
import {
  classifyLibraryFileQuality,
  getQualityProfile,
  isAurralOwnedPath,
  type QualityJob,
  type QualityProfile,
} from "./qualityProfile.ts";
import { readOnlyFolderPaths } from "./libraryFolders.ts";
import { classifyAudioQuality, getQualityState, getQualityTier } from "./qualityProfileModel.ts";
import { recordTrackJobQueued } from "./aurralHistoryService.ts";
import { resolveAurralOwnedTrackJob } from "./libraryTrackResearchService.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

interface UpgradePlan {
  status?: string;
  sourceJobId?: string;
}

interface UpgradeCandidate {
  owner: string;
  add: () => Promise<UpgradePlan>;
}

type LibraryUpgradeRow = Pick<
  LibraryMediaFilesRow,
  "path" | "track_id" | "album_id" | "quality_json"
> & {
  album_mbid: string | null;
};

async function readQuality(filePath: string) {
  const parsed = await parseFile(filePath, { duration: true });
  return classifyAudioQuality(parsed, filePath);
}

export async function classifyQualityJob(
  job: (DownloadJobState & Pick<DownloadJob, "upgradeForJobId">) | null | undefined,
) {
  if (job?.status !== "done" || job.upgradeForJobId) {
    return null;
  }
  const filePath = job.finalPath;
  let quality;
  try {
    quality = await readQuality(filePath);
  } catch {
    quality = {
      tier: null,
      format: null,
      bitrateKbps: null,
      sampleRate: null,
      bitDepth: null,
    };
  }
  const checkedAt = Date.now();
  downloadTracker.updateQualityByPath(filePath, { ...quality, checkedAt });
  return quality;
}

// A flow's link to a Library file is left to the Library's own job.
const listCompletedTracks = (readOnlyRoots = readOnlyFolderPaths()) =>
  downloadTracker
    .getDoneSummaries()
    .filter((job) => !job.upgradeForJobId && !linksLibraryFileIntoFlow(job, { readOnlyRoots }));

export async function reclassifyQualityJobs({ enqueue = false }: { enqueue?: boolean } = {}) {
  const seen = new Set();
  let classified = 0;
  for (const job of listCompletedTracks()) {
    const filePath = path.resolve(job.finalPath);
    if (seen.has(filePath)) continue;
    seen.add(filePath);
    await classifyQualityJob(job);
    classified += 1;
  }
  const queued = enqueue ? await runQualityUpgradeCheck({ force: true }) : 0;
  return { classified, queued };
}

function hasUpgradeSource() {
  const ids = upgradeSourceIds();
  return getEnabledDownloadSources().some((source) => ids.includes(source.id));
}

function isUpgradeEligibleJob(job: QualityJob | null | undefined): job is QualityJob {
  if (!job?.id || job.status !== "done" || !isAurralOwnedPath(job.finalPath)) return false;
  if (getQualityState({ tier: job.qualityTier }, getQualityProfile()) === "preferred") return false;
  return hasUpgradeSource();
}

function upgradeBlocker(
  job: QualityJob | null | undefined,
  isUnmonitored = indexUnmonitoredJobs(job ? [job] : []),
) {
  if (!isUpgradeEligibleJob(job)) return "ineligible";
  if (isUnmonitored(job)) return "unmonitored";
  if (downloadTracker.findActiveUpgradeJob(job) || downloadTracker.hasActiveLocalReplacement(job)) {
    return "already-queued";
  }
  const playlistId = job.playlistId || job.playlistType;
  if (!isPipelinePayloadActive({ playlistId, playlistGeneration: job.playlistGeneration }))
    return "ineligible";
  return null;
}

// Returns what adding the upgrade of a done track needs, or why it has none.
async function prepareQualityUpgrade(
  job: QualityJob | null | undefined,
  isUnmonitored = indexUnmonitoredJobs(job ? [job] : []),
) {
  if (!job?.id || job.status !== "done" || !isAurralOwnedPath(job.finalPath)) {
    return { status: "ineligible" };
  }
  if (!job.qualityCheckedAt) await classifyQualityJob(job);
  const current = downloadTracker.getJob(job.id);
  const blocker = upgradeBlocker(current, isUnmonitored);
  if (blocker || !current) return { status: blocker || "ineligible" };
  return { sourceJobId: current.id };
}

async function addUpgradesAtOnce(
  prepared: UpgradePlan[],
  { aheadOfWaiting = false }: { aheadOfWaiting?: boolean } = {},
) {
  const queuedIds: string[] = [];
  const sources = prepared.map(({ sourceJobId }) => downloadTracker.getJob(sourceJobId));
  const isUnmonitored = indexUnmonitoredJobs(sources);
  const statuses = prepared.map(({ sourceJobId }, index) => {
    const source = sources[index];
    const blocker = upgradeBlocker(source, isUnmonitored);
    if (blocker || !sourceJobId) return blocker || "ineligible";
    const upgradeJobId = downloadTracker.addUpgradeJob(source);
    if (!upgradeJobId) return "ineligible";
    downloadTracker.markQualityUpgradeChecked(sourceJobId);
    recordTrackJobQueued(downloadTracker.getJob(upgradeJobId), null, {
      fromQuality: getQualityTier(source?.qualityTier)?.label ?? null,
    });
    queuedIds.push(upgradeJobId);
    return "queued";
  });
  if (aheadOfWaiting) downloadTracker.queueFirst(queuedIds);
  return statuses;
}

export async function queueQualityUpgrade(job: QualityJob | null | undefined) {
  const prepared = await prepareQualityUpgrade(job);
  if (prepared.status) return prepared.status;
  const [status] = await addUpgradesAtOnce([prepared], { aheadOfWaiting: true });
  return status;
}

// Monitored Library tracks whose file Aurral did not download have no job
// yet. Each one below the cutoff gets the Library job an upgrade replaces.
function listLibraryUpgradeCandidates(profile: QualityProfile) {
  const readOnlyRoots = readOnlyFolderPaths();
  const jobPaths = new Set(
    listCompletedTracks(readOnlyRoots).map((job) => path.resolve(job.finalPath)),
  );
  const candidates = [];
  for (const file of db
    .prepare<[], LibraryUpgradeRow>(
      `SELECT media.path, media.track_id, media.album_id, media.quality_json,
       COALESCE(album.release_group_mbid, album.mbid) AS album_mbid
     FROM library_media_files AS media
     LEFT JOIN library_albums AS album ON album.id = media.album_id
     WHERE media.source = 'aurral' AND media.available = 1
       AND ${monitoredMediaCondition("media")}
     ORDER BY media.id`,
    )
    .iterate()) {
    const filePath = path.resolve(file.path);
    if (jobPaths.has(filePath) || !isAurralOwnedPath(filePath, readOnlyRoots)) continue;
    const quality = classifyLibraryFileQuality(file);
    if (getQualityState(quality, profile) === "preferred") continue;
    candidates.push({
      trackId: file.track_id,
      albumId: file.album_id,
      albumMbid: file.album_mbid,
      quality,
    });
  }
  return candidates;
}

function upgradeInterval(days: number, misses = 0) {
  return Math.max(days, Math.min(14, days * misses)) * DAY_MS;
}

function buildCompletedJobUpgradeCandidate({
  job,
  filePath,
  force,
  now,
  profile,
  isUnmonitored,
  unclassifiedPaths,
}: {
  job: ReturnType<typeof listCompletedTracks>[number];
  filePath: string;
  force: boolean;
  now: number;
  profile: QualityProfile;
  isUnmonitored: ReturnType<typeof indexUnmonitoredJobs>;
  unclassifiedPaths: Set<string>;
}): UpgradeCandidate {
  return {
    owner: job.playlistType,
    add: async () => {
      let current = downloadTracker.getJob(job.id);
      if (!current?.qualityCheckedAt || unclassifiedPaths.has(filePath)) {
        if (!downloadTracker.syncQualityForPath(filePath)) {
          await classifyQualityJob(job);
        }
        current = downloadTracker.getJob(job.id);
        unclassifiedPaths.delete(filePath);
      }
      if (getQualityState({ tier: current?.qualityTier }, profile) === "preferred") return {};
      if (
        current &&
        !force &&
        current.qualityUpgradeCheckedAt &&
        current.qualityUpgradeCheckedAt +
          upgradeInterval(profile.intervalDays, current.qualityUpgradeMisses) >
          now
      )
        return {};
      return prepareQualityUpgrade(current, isUnmonitored);
    },
  };
}

function shouldCheckJobForUpgrade(
  job: ReturnType<typeof listCompletedTracks>[number],
  filePath: string,
  owners: Set<string> | null,
  seen: Set<string>,
  readOnlyRoots: string[],
  isUnmonitored: ReturnType<typeof indexUnmonitoredJobs>,
) {
  if (owners && !owners.has(job.playlistType)) return false;
  if (!isPlaylistOwnerActive(job.playlistId || job.playlistType)) return false;
  if (seen.has(filePath)) return false;
  return isAurralOwnedPath(filePath, readOnlyRoots) && !isUnmonitored(job);
}

// The tracks a check may upgrade, by album, each with how to add its upgrade.
// A track whose owner is not active waits until the owner is again.
async function listUpgradeCandidatesByAlbum({
  force,
  owners,
  profile,
  isUnmonitored,
}: {
  force: boolean;
  owners: Set<string> | null;
  profile: QualityProfile;
  isUnmonitored: ReturnType<typeof indexUnmonitoredJobs>;
}) {
  const now = Date.now();
  const albums = new Map<string, UpgradeCandidate[]>();
  const collect = (albumKey: string, candidate: UpgradeCandidate) =>
    albums.set(albumKey, [...(albums.get(albumKey) || []), candidate]);
  const seen = new Set<string>();
  const readOnlyRoots = readOnlyFolderPaths();
  const unclassifiedPaths = downloadTracker.getUnclassifiedDonePaths();
  for (const job of listCompletedTracks(readOnlyRoots)) {
    const filePath = path.resolve(job.finalPath);
    if (!shouldCheckJobForUpgrade(job, filePath, owners, seen, readOnlyRoots, isUnmonitored))
      continue;
    seen.add(filePath);
    collect(
      job.albumMbid || `job:${job.id}`,
      buildCompletedJobUpgradeCandidate({
        job,
        filePath,
        force,
        now,
        profile,
        isUnmonitored,
        unclassifiedPaths,
      }),
    );
  }
  if ((!owners || owners.has("library")) && hasUpgradeSource()) {
    for (const candidate of listLibraryUpgradeCandidates(profile)) {
      collect(candidate.albumMbid || `track:${candidate.trackId}`, {
        owner: "library",
        add: async () => {
          const job = resolveAurralOwnedTrackJob({
            trackId: candidate.trackId,
            albumId: candidate.albumId,
          });
          return job ? prepareQualityUpgrade(job, isUnmonitored) : {};
        },
      });
    }
  }
  return albums.values();
}

async function prepareAlbumUpgradeBatch(
  candidates: UpgradeCandidate[],
  owners: Set<string> | null,
  limit: number | null,
  addedByOwner: Map<string | null, number>,
) {
  const prepared: UpgradePlan[] = [];
  for (const { owner, add } of candidates) {
    const counted = owners ? owner : null;
    if (limit !== null && (addedByOwner.get(counted) || 0) >= limit) continue;
    const upgrade = await add();
    if (!upgrade.sourceJobId) continue;
    prepared.push(upgrade);
    addedByOwner.set(counted, (addedByOwner.get(counted) || 0) + 1);
  }
  return prepared;
}

// One check covers every owner it is given, `limit` upgrades each, or
// `limit` in all when it is given none.
export async function runQualityUpgradeCheck(
  options: { force?: boolean; playlistIds?: string[] | null; limit?: number | null } = {},
) {
  const force = options.force ?? false;
  const playlistIds = options.playlistIds ?? null;
  const limit = options.limit === undefined ? 25 : options.limit;
  const profile = getQualityProfile();
  if (!force && !profile.automaticUpgrades) return 0;
  const owners = playlistIds ? new Set(playlistIds) : null;
  const addedByOwner = new Map<string | null, number>();
  const isUnmonitored = indexUnmonitoredJobs();
  let queued = 0;
  for (const candidates of await listUpgradeCandidatesByAlbum({
    force,
    owners,
    profile,
    isUnmonitored,
  })) {
    await yieldToEventLoop();
    const prepared = await prepareAlbumUpgradeBatch(candidates, owners, limit, addedByOwner);
    if (prepared.length === 0) continue;
    queued += (await addUpgradesAtOnce(prepared)).filter((status) => status === "queued").length;
  }
  return queued;
}
