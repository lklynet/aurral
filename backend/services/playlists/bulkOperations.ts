import { db } from "../../config/db-sqlite.ts";
import { userOps } from "../../db/helpers/index.ts";
import { getBulkOperation, saveBulkOperation } from "./bulkOperationStore.ts";
import type {
  BulkOperationOutcome,
  BulkOperationRecord,
  StaticPlaylistSelection,
} from "./bulkOperationStore.ts";
import { downloadTracker } from "../downloadJobs/downloadTracker.ts";
import { withPlaylistMutationLock } from "../downloadJobs/downloadLocks.ts";
import {
  flowPlaylistConfig,
  invalidateFlowPlaylistConfigCache,
  isSyncedStaticPlaylist,
} from "./flowPlaylistConfig.ts";
import { tracksShareMembership } from "./playlistTracks.ts";
import type { StaticPlaylist } from "./flowPlaylistConfig.ts";
import { isStaticPlaylistSelectionCurrent } from "./trackRemoval.ts";
import { linkTracksToLibrary, releaseLibraryJobs } from "./playlistLibrary.ts";
import { playlistManager } from "./playlistManager.ts";
import { isArtistBlockedForUser } from "../discovery/feedback.ts";

function persist(record: BulkOperationRecord) {
  record.updatedAt = Date.now();
  saveBulkOperation(record);
}

function persistMembership<T>(operation: () => T) {
  try {
    return db.transaction(operation)();
  } catch (error) {
    invalidateFlowPlaylistConfigCache();
    throw error;
  }
}

type BulkTargetPlaylist = Pick<
  StaticPlaylist,
  "id" | "name" | "ownerUserId" | "memberUserIds" | "tracks" | "importSource"
>;

function resolveBulkTarget(
  record: BulkOperationRecord,
  source: StaticPlaylist,
  user: NonNullable<ReturnType<typeof userOps.getUserById>>,
): { target: BulkTargetPlaylist | null; creatingTarget: boolean } {
  if (record.action !== "move") return { target: null, creatingTarget: false };
  let target: BulkTargetPlaylist | null = flowPlaylistConfig.getStaticPlaylist(
    record.target.playlistId,
  );
  let creatingTarget = false;
  if (!target && record.target.create && record.target.name) {
    creatingTarget = true;
    target = {
      id: record.target.playlistId,
      name: record.target.name,
      ownerUserId: user.id,
      tracks: [],
      importSource: null,
    };
  }
  if (
    !target ||
    !flowPlaylistConfig.canUserAccessStaticPlaylist(user, target) ||
    target.id === source.id
  ) {
    throw new Error("Destination playlist access is no longer available");
  }
  if (isSyncedStaticPlaylist(target)) {
    throw new Error("This playlist is synced. Stop syncing to edit its tracks.");
  }
  return { target, creatingTarget };
}

function findDirectBulkTrack(source: StaticPlaylist, selection: StaticPlaylistSelection) {
  return (
    source.tracks.find(
      (track) =>
        !track.canonicalJobId &&
        track.membershipId === selection.jobId &&
        (!selection.membershipId || track.membershipId === selection.membershipId),
    ) ?? null
  );
}

function classifyBulkSelection(
  selection: StaticPlaylistSelection,
  source: StaticPlaylist,
  target: BulkTargetPlaylist | null,
  destinationSaved: boolean,
): BulkOperationOutcome | null {
  const job = downloadTracker.getJob(selection.jobId);
  const candidate = job ?? findDirectBulkTrack(source, selection);
  if (!candidate || !isStaticPlaylistSelectionCurrent(selection, source, job)) {
    return {
      jobId: selection.jobId,
      status: candidate ? "failed" : "alreadyAbsent",
      ...(candidate && { message: "The selected membership changed. Select the track again." }),
    };
  }
  if (
    !destinationSaved &&
    target?.tracks.some((track) => tracksShareMembership(track, candidate))
  ) {
    return {
      jobId: selection.jobId,
      status: "failed",
      message: "Track already in the destination. Source kept.",
    };
  }
  if (target && isArtistBlockedForUser(target.ownerUserId, candidate)) {
    return {
      jobId: selection.jobId,
      status: "failed",
      message: "The destination owner has blocked this artist.",
    };
  }
  return null;
}

function partitionBulkSelections(
  record: BulkOperationRecord,
  source: StaticPlaylist,
  target: BulkTargetPlaylist | null,
  destinationSaved: boolean,
) {
  const finished = new Set(record.outcomes.map((outcome) => outcome.jobId));
  const eligible: StaticPlaylistSelection[] = [];
  const rejected: BulkOperationOutcome[] = [];
  for (const selection of record.selections) {
    if (finished.has(selection.jobId)) continue;
    const rejection = classifyBulkSelection(selection, source, target, destinationSaved);
    if (rejection) rejected.push(rejection);
    else eligible.push(selection);
  }
  return { eligible, rejected };
}

async function syncBulkPlaylists(record: BulkOperationRecord) {
  if (record.target?.create) await playlistManager.ensurePlaylistArtwork(record.target.playlistId);
  const unsynchronized = Object.entries(record.synchronization)
    .filter(([, synchronized]) => !synchronized)
    .map(([id]) => id);
  if (unsynchronized.length) {
    playlistManager.requestPlaylistSync(unsynchronized);
    for (const id of unsynchronized) record.synchronization[id] = true;
    persist(record);
  }
}

function loadBulkSourceContext(record: BulkOperationRecord) {
  const user = userOps.getUserById(record.ownerUserId);
  const source =
    user?.status === "active"
      ? flowPlaylistConfig.getStaticPlaylistForUser(user, record.sourcePlaylistId)
      : null;
  if (!user || !source) throw new Error("Source playlist access is no longer available");
  if (isSyncedStaticPlaylist(source)) {
    throw new Error("This playlist is synced. Stop syncing to edit its tracks.");
  }
  return { user, source };
}

export async function processStaticPlaylistBulkOperation(operationId: unknown) {
  const record = getBulkOperation(operationId);
  if (!record || ["completed", "failed"].includes(record.state)) return;
  const { user, source } = loadBulkSourceContext(record);
  record.state = "running";
  persist(record);
  const { target, creatingTarget } = resolveBulkTarget(record, source, user);
  const destinationSaved = target ? target.id in record.synchronization : false;
  const { eligible, rejected } = partitionBulkSelections(record, source, target, destinationSaved);
  const selected = (track: StaticPlaylist["tracks"][number]) =>
    eligible.some(
      (selection) =>
        (track.canonicalJobId || track.membershipId) === selection.jobId &&
        (!selection.membershipId || track.membershipId === selection.membershipId),
    );
  if (target && eligible.length && !destinationSaved) {
    const linked = await linkTracksToLibrary(
      source.tracks.filter(selected).map(({ membershipId: _, ...track }) => track),
      { startedByPlaylist: target.id, download: false },
    );
    await withPlaylistMutationLock(target.id, () =>
      persistMembership(() => {
        const result = creatingTarget
          ? flowPlaylistConfig.createStaticPlaylist({
              id: target.id,
              name: target.name,
              ownerUserId: user.id,
              tracks: linked.tracks,
            })
          : flowPlaylistConfig.appendStaticPlaylistTracks(target.id, linked.tracks, user.id);
        if (!result) throw new Error("Could not persist destination membership");
        record.synchronization[target.id] = false;
        persist(record);
      }),
    );
  }
  await withPlaylistMutationLock(source.id, () =>
    persistMembership(() => {
      const current = flowPlaylistConfig.getStaticPlaylist(source.id);
      if (!current) throw new Error("Source playlist no longer exists");
      flowPlaylistConfig.updateStaticPlaylist(source.id, {
        tracks: current.tracks.filter((track) => !selected(track)),
      });
      record.outcomes.push(
        ...rejected,
        ...eligible.map(({ jobId }): BulkOperationOutcome =>
          target
            ? { jobId, status: "moved", targetPlaylistId: target.id }
            : { jobId, status: "removed" },
        ),
      );
      record.outcomes.sort(
        (a, b) =>
          record.selections.findIndex((selection) => selection.jobId === a.jobId) -
          record.selections.findIndex((selection) => selection.jobId === b.jobId),
      );
      if (eligible.length) record.synchronization[source.id] = false;
      persist(record);
    }),
  );
  if (!target) {
    await releaseLibraryJobs(
      source.id,
      eligible.map((selection) => selection.jobId),
    );
  }
  await syncBulkPlaylists(record);
  record.state = "completed";
  delete record.message;
  persist(record);
}
