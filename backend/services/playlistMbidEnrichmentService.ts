import { staticPlaylistJobs } from "./playlists/playlistJobs.ts";
import { playlistMbidEnrichmentQueue } from "./jobs/queues.ts";
import {
  downloadTracker,
  type DownloadJob,
  type JobFields,
} from "./downloadJobs/downloadTracker.ts";
import { withPlaylistMutationLock } from "./downloadJobs/downloadLocks.ts";
import { playlistManager } from "./playlists/playlistManager.ts";
import { resolveTrackSearchContext } from "./downloadJobs/trackSearchContext.ts";
import { mapWithConcurrency } from "./discovery/helpers.ts";
import { getIndexedLibraryFile } from "./libraryMediaStore.ts";
import { flowPlaylistConfig, type StaticPlaylist } from "./playlists/flowPlaylistConfig.ts";
import {
  buildCoreTrackIdentity,
  buildImportTrackIdentity,
  normalizePlaylistTrack,
  tracksShareMembership,
  type PlaylistTrack,
} from "./playlists/playlistTracks.ts";

const PLAYLIST_MBID_ENRICHMENT_DELAY_SECONDS = 20;

type TrackMetadata = JobFields<
  | "artistMbid"
  | "albumMbid"
  | "trackMbid"
  | "albumName"
  | "releaseYear"
  | "durationMs"
  | "artistAliases"
  | "trackNumber"
  | "discNumber"
  | "albumTrackCount"
  | "albumTrackTitles"
>;
type MetadataStringKey = "artistMbid" | "albumMbid" | "trackMbid" | "albumName" | "releaseYear";
type TrackResolution = NonNullable<Awaited<ReturnType<typeof buildResolution>>>;

function hasValue(value: unknown) {
  return String(value || "").trim() !== "";
}

function isMissingMbid(track: TrackMetadata | null | undefined) {
  return !hasValue(track?.artistMbid) || !hasValue(track?.albumMbid) || !hasValue(track?.trackMbid);
}

function mergeMissingString(
  target: TrackMetadata,
  source: TrackMetadata,
  key: MetadataStringKey,
  { overwrite = false }: { overwrite?: boolean } = {},
) {
  if (!hasValue(source[key])) return undefined;
  const next = String(source[key]).trim();
  if (!overwrite && hasValue(target[key])) return undefined;
  if (overwrite && String(target[key] || "").trim() === next) return undefined;
  return next;
}

function mergeMissingStringList(
  targetValues: string[] | null | undefined,
  sourceValues: string[] | null | undefined,
) {
  const existing = Array.isArray(targetValues) ? targetValues.filter(Boolean) : [];
  if (existing.length > 0 || !Array.isArray(sourceValues)) return undefined;
  const normalized = sourceValues.map((entry) => String(entry || "").trim()).filter(Boolean);
  return normalized.length > 0 ? [...new Set(normalized)] : undefined;
}

function mergeMissingJobFields(patch: TrackMetadata, target: TrackMetadata, source: TrackMetadata) {
  for (const key of ["trackNumber", "albumTrackCount"] as const) {
    if (target[key] == null && source[key] != null && Number.isFinite(Number(source[key]))) {
      patch[key] = Math.max(1, Math.round(Number(source[key])));
    }
  }
  const samePosition =
    Number(patch.trackNumber ?? target.trackNumber) === Number(source.trackNumber);
  if (target.discNumber == null && samePosition && Number(source.discNumber) > 0) {
    patch.discNumber = Math.round(Number(source.discNumber));
  }
  const albumTrackTitles = mergeMissingStringList(target.albumTrackTitles, source.albumTrackTitles);
  if (albumTrackTitles) patch.albumTrackTitles = albumTrackTitles;
}

function mergeMissingMetadata(
  target: TrackMetadata,
  source: TrackMetadata,
  { includeJobFields = false }: { includeJobFields?: boolean } = {},
) {
  const patch: TrackMetadata = {};
  const artistMbid = mergeMissingString(target, source, "artistMbid", { overwrite: true });
  if (artistMbid !== undefined) patch.artistMbid = artistMbid;
  for (const key of ["albumMbid", "trackMbid", "albumName", "releaseYear"] as const) {
    const value = mergeMissingString(target, source, key);
    if (value !== undefined) patch[key] = value;
  }

  if (
    target.durationMs == null &&
    source.durationMs != null &&
    Number.isFinite(Number(source.durationMs))
  ) {
    patch.durationMs = Math.max(0, Math.round(Number(source.durationMs)));
  }

  const artistAliases = mergeMissingStringList(target.artistAliases, source.artistAliases);
  if (artistAliases) patch.artistAliases = artistAliases;

  if (includeJobFields) mergeMissingJobFields(patch, target, source);
  return patch;
}

function hasPatch(patch: TrackMetadata) {
  return Object.keys(patch).length > 0;
}

function applyPlaylistTrackPatch(track: PlaylistTrack, source: TrackMetadata) {
  const patch = mergeMissingMetadata(track, source);
  if (!hasPatch(patch)) return track;
  return (
    normalizePlaylistTrack({
      ...track,
      ...patch,
    }) || track
  );
}

function indexResolutions(resolutions: TrackResolution[]) {
  const index = new Map<string, Set<number>>();
  const add = (key: string, position: number) => {
    const positions = index.get(key) ?? new Set<number>();
    positions.add(position);
    index.set(key, positions);
  };
  for (const [position, { originalTrack, resolvedTrack }] of resolutions.entries()) {
    if (originalTrack.membershipId) {
      add(`member:${originalTrack.membershipId}`, position);
      continue;
    }
    add(`core:${buildCoreTrackIdentity(originalTrack)}`, position);
    add(`core:${buildCoreTrackIdentity(resolvedTrack)}`, position);
  }
  return index;
}

function findResolutionForTrack(
  track: PlaylistTrack,
  resolutions: TrackResolution[],
  resolutionIndex: Map<string, Set<number>>,
  usedResolutionIndexes: Set<number>,
) {
  const candidates = [
    ...(track.membershipId ? (resolutionIndex.get(`member:${track.membershipId}`) ?? []) : []),
    ...(resolutionIndex.get(`core:${buildCoreTrackIdentity(track)}`) ?? []),
  ].sort((left, right) => left - right);
  for (const index of candidates) {
    const resolution = resolutions[index];
    if (!resolution || usedResolutionIndexes.has(index)) continue;
    const owner = resolution.originalTrack.membershipId;
    if (
      owner
        ? owner === track.membershipId
        : tracksShareMembership(track, resolution.originalTrack) ||
          tracksShareMembership(track, resolution.resolvedTrack)
    ) {
      usedResolutionIndexes.add(index);
      return resolution;
    }
  }
  return null;
}

function linkedJobFor(track: PlaylistTrack, jobs: Map<string, DownloadJob>) {
  const job = track.canonicalJobId ? jobs.get(track.canonicalJobId) : undefined;
  return job && tracksShareMembership(job, track) ? job : null;
}

const onAnotherAlbum = (job: DownloadJob, track: PlaylistTrack) =>
  job.status === "done" &&
  Boolean(job.albumName) &&
  !(job.albumMbid && job.albumMbid === track.albumMbid) &&
  (buildImportTrackIdentity(job) !== buildImportTrackIdentity(track) ||
    Boolean(getIndexedLibraryFile(job.finalPath)?.compilation));

function ownJobs(track: PlaylistTrack, jobs: Map<string, DownloadJob>) {
  const job = linkedJobFor(track, jobs);
  return job && !onAnotherAlbum(job, track) ? [job] : [];
}

async function resolveTrackForEnrichment(
  lookup: PlaylistTrack,
  resolveTrackContext: typeof resolveTrackSearchContext,
  groupState: { unavailable: boolean } | null,
) {
  try {
    const resolvedTrack = await Promise.resolve().then(() => resolveTrackContext(lookup));
    if (resolvedTrack.metadataUnreachable === true && groupState) {
      groupState.unavailable = true;
    }
    return resolvedTrack;
  } catch {
    if (groupState) groupState.unavailable = true;
    return null;
  }
}

function buildEnrichmentLookup(originalTrack: PlaylistTrack, linkedJob: DownloadJob | null) {
  if (originalTrack.albumName || originalTrack.albumMbid || !linkedJob?.albumName) {
    return originalTrack;
  }
  return { ...originalTrack, albumName: linkedJob.albumName };
}

async function buildResolution(
  track: PlaylistTrack,
  jobs: Map<string, DownloadJob>,
  resolveTrackContext: typeof resolveTrackSearchContext,
  groupState: { unavailable: boolean } | null = null,
) {
  if (!isMissingMbid(track) && !ownJobs(track, jobs).some(isMissingMbid)) return null;

  const originalTrack = normalizePlaylistTrack(track);
  if (!originalTrack) return null;
  const linkedJob = linkedJobFor(originalTrack, jobs);
  const lookup = buildEnrichmentLookup(originalTrack, linkedJob);

  const resolvedTrack = await resolveTrackForEnrichment(lookup, resolveTrackContext, groupState);
  if (!resolvedTrack) return null;

  const doneJobTrackMbid = linkedJob?.status === "done" ? linkedJob.trackMbid : null;
  const linkedTrack = {
    ...originalTrack,
    trackMbid: originalTrack.trackMbid || doneJobTrackMbid,
  };
  const enrichedTrack = applyPlaylistTrackPatch(linkedTrack, resolvedTrack);
  const jobMetadata = { ...resolvedTrack, ...enrichedTrack };
  const trackPatch = mergeMissingMetadata(originalTrack, enrichedTrack);
  const jobNeedsPatch = ownJobs(originalTrack, jobs).some((job) =>
    hasPatch(mergeMissingMetadata(job, jobMetadata, { includeJobFields: true })),
  );
  if (!hasPatch(trackPatch) && !jobNeedsPatch) return null;
  return { originalTrack, resolvedTrack: enrichedTrack, jobMetadata };
}

function resolutionGroupKey(track: PlaylistTrack, index: number) {
  const albumMbid = String(track.albumMbid || "")
    .trim()
    .toLowerCase();
  if (albumMbid) return `mbid:${albumMbid}`;
  const albumName = String(track.albumName || "")
    .trim()
    .toLowerCase();
  if (!albumName) return `track:${index}`;
  const artist = String(track.artistMbid || track.artistName || "")
    .trim()
    .toLowerCase();
  return `album:${artist}:${albumName}`;
}

export function schedulePlaylistMbidEnrichment(
  playlistId: string,
  {
    reason = "playlist-update",
    delaySeconds = PLAYLIST_MBID_ENRICHMENT_DELAY_SECONDS,
    priority = 0,
  }: {
    reason?: string;
    delaySeconds?: number;
    priority?: number;
  } = {},
) {
  const safePlaylistId = String(playlistId || "").trim();
  if (!safePlaylistId) return null;
  return playlistMbidEnrichmentQueue.enqueue(
    {
      kind: "playlist-mbid-enrichment",
      playlistId: safePlaylistId,
      reason,
      requestedAt: Date.now(),
    },
    { delayMs: delaySeconds * 1000, priority },
  );
}

function updateEnrichedPlaylistJobs(
  currentPlaylist: StaticPlaylist,
  nextTracks: PlaylistTrack[],
  trackResolutions: (TrackResolution | null)[],
) {
  const jobs = new Map(staticPlaylistJobs(currentPlaylist).map((job) => [job.id, job]));
  let jobsUpdated = 0;
  const updatedJobIds = new Set<string>();
  const scanPaths = new Set<string>();
  for (const [index, track] of nextTracks.entries()) {
    const resolution = trackResolutions[index];
    const source = resolution?.jobMetadata || resolution?.resolvedTrack || track;
    for (const job of ownJobs(track, jobs)) {
      if (updatedJobIds.has(job.id)) continue;
      const patch = mergeMissingMetadata(job, source, { includeJobFields: true });
      if (!hasPatch(patch)) continue;
      if (downloadTracker.updateMetadata(job.id, patch)) {
        jobsUpdated += 1;
        updatedJobIds.add(job.id);
        if (job.status === "done" && job.finalPath) scanPaths.add(job.finalPath);
      }
    }
  }
  return { jobsUpdated, scanPaths: [...scanPaths] };
}

export async function enrichStaticPlaylistMbids(
  playlistId: string | null | undefined,
  {
    resolveTrackContext = resolveTrackSearchContext,
  }: {
    resolveTrackContext?: typeof resolveTrackSearchContext;
  } = {},
) {
  const safePlaylistId = String(playlistId || "").trim();
  if (!safePlaylistId) return { missing: true, changed: false };

  const snapshotPlaylist = flowPlaylistConfig.getStaticPlaylist(safePlaylistId);
  if (!snapshotPlaylist) return { missing: true, changed: false };

  const snapshotJobs = new Map(staticPlaylistJobs(snapshotPlaylist).map((job) => [job.id, job]));
  const snapshotTracks = Array.isArray(snapshotPlaylist.tracks) ? snapshotPlaylist.tracks : [];
  const tracksExamined = snapshotTracks.length;
  let tracksResolved = 0;

  const resolver =
    typeof resolveTrackContext === "function" ? resolveTrackContext : resolveTrackSearchContext;
  const groupedTracks = new Map<string, PlaylistTrack[]>();
  snapshotTracks.forEach((track, index) => {
    const key = resolutionGroupKey(track, index);
    const group = groupedTracks.get(key) || [];
    group.push(track);
    groupedTracks.set(key, group);
  });
  const groupedResolutions = await mapWithConcurrency(
    [...groupedTracks.values()],
    4,
    async (tracks) => {
      const groupState = { unavailable: false };
      const results = [];
      for (const track of tracks) {
        if (groupState.unavailable) break;
        results.push(await buildResolution(track, snapshotJobs, resolver, groupState));
      }
      return results;
    },
  );
  const rawResolutions = groupedResolutions.flat();
  const resolutions = rawResolutions.filter((resolution) => resolution !== null);
  for (const resolution of resolutions) {
    if (!isMissingMbid(resolution.resolvedTrack)) {
      tracksResolved += 1;
    }
  }

  if (resolutions.length === 0) {
    return {
      missing: false,
      changed: false,
      playlistId: safePlaylistId,
      tracksExamined,
      tracksResolved,
      playlistTracksUpdated: 0,
      jobsUpdated: 0,
    };
  }

  return withPlaylistMutationLock(safePlaylistId, async () => {
    const currentPlaylist = flowPlaylistConfig.getStaticPlaylist(safePlaylistId);
    if (!currentPlaylist) return { missing: true, changed: false };

    const currentTracks = Array.isArray(currentPlaylist.tracks) ? currentPlaylist.tracks : [];
    const resolutionIndex = indexResolutions(resolutions);
    const usedResolutionIndexes = new Set<number>();
    const trackResolutions = currentTracks.map((track) =>
      findResolutionForTrack(track, resolutions, resolutionIndex, usedResolutionIndexes),
    );
    let playlistTracksUpdated = 0;
    const nextTracks = currentTracks.map((track, index) => {
      const resolution = trackResolutions[index];
      if (!resolution) return track;
      const nextTrack = applyPlaylistTrackPatch(track, resolution.resolvedTrack);
      if (nextTrack !== track) playlistTracksUpdated += 1;
      return nextTrack;
    });

    let updatedPlaylist: StaticPlaylist | null = currentPlaylist;
    if (playlistTracksUpdated > 0) {
      updatedPlaylist = flowPlaylistConfig.updateStaticPlaylist(safePlaylistId, {
        tracks: nextTracks,
      });
    }

    const { jobsUpdated, scanPaths } = updateEnrichedPlaylistJobs(
      currentPlaylist,
      nextTracks,
      trackResolutions,
    );

    if (scanPaths.length > 0) {
      playlistManager.scheduleScanLibrary(false, scanPaths);
    }

    return {
      missing: false,
      changed: playlistTracksUpdated > 0 || jobsUpdated > 0,
      playlistId: safePlaylistId,
      playlist: updatedPlaylist,
      tracksExamined,
      tracksResolved,
      playlistTracksUpdated,
      jobsUpdated,
    };
  });
}
