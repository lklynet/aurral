import { AsyncLocalStorage } from "node:async_hooks";
import { withExclusiveLock, withLock, withSharedLock } from "../jobs/queue.ts";

type DownloadLease = {
  active: boolean;
  owners: Set<string>;
  steps: boolean;
  exclusiveSteps: boolean;
  imports: boolean;
};

type OwnerLockMode = "lock" | "shared" | "exclusive";

const downloadLeases = new AsyncLocalStorage<DownloadLease>();

export const normalizeLockOwners = (playlistTypes: unknown) => [
  ...new Set(
    (Array.isArray(playlistTypes) ? playlistTypes : [playlistTypes])
      .map((playlistType) => String(playlistType || "").trim())
      .filter(Boolean),
  ),
];

const lockAcquirer = (mode: OwnerLockMode) => {
  if (mode === "shared") return withSharedLock;
  if (mode === "exclusive") return withExclusiveLock;
  return withLock;
};

async function withOwnerLocks<T>(
  lockKind: string,
  ownerIds: Iterable<string>,
  mode: OwnerLockMode,
  operation: () => T | Promise<T>,
): Promise<T> {
  const sortedIds = [...ownerIds].sort();
  const acquire = lockAcquirer(mode);
  const runAtIndex = async (index: number): Promise<T> => {
    if (index >= sortedIds.length) {
      return operation();
    }
    return acquire(`${lockKind}:${sortedIds[index]}`, () => runAtIndex(index + 1), {
      ttlMs: 180_000,
      waitTimeoutMs: 15 * 60 * 1000,
      retryDelayMs: 250,
    });
  };
  return runAtIndex(0);
}

function runWithLease<T>(lease: DownloadLease, operation: () => T | Promise<T>) {
  return downloadLeases.run(lease, async () => {
    try {
      return await operation();
    } finally {
      lease.active = false;
    }
  });
}

function reuseActiveLease<T>(
  current: DownloadLease,
  owners: readonly string[],
  { steps, exclusiveSteps, imports }: { steps: boolean; exclusiveSteps: boolean; imports: boolean },
  operation: () => T | Promise<T>,
): Promise<T> | T {
  if (!owners.every((owner) => current.owners.has(owner))) {
    const error: NodeJS.ErrnoException = new Error(
      "The download owner changed while holding download locks",
    );
    error.code = "DOWNLOAD_LOCK_SET_CHANGED";
    throw error;
  }
  if (steps && !current.steps) {
    throw new Error("Download step locks must be taken before download import locks");
  }
  if (exclusiveSteps && !current.exclusiveSteps) {
    throw new Error("Playlist mutation locks cannot be taken inside a shared download step lock");
  }
  if (!imports || current.imports) return operation();
  const lease: DownloadLease = {
    active: true,
    owners: current.owners,
    steps: current.steps,
    exclusiveSteps: current.exclusiveSteps,
    imports: true,
  };
  return withOwnerLocks("download-import", current.owners, "lock", () =>
    runWithLease(lease, operation),
  );
}

async function withDownloadLocks<T>(
  ownerIds: unknown,
  {
    steps = false,
    exclusiveSteps = false,
    imports = false,
  }: { steps?: boolean; exclusiveSteps?: boolean; imports?: boolean },
  operation: () => T | Promise<T>,
): Promise<T> {
  const owners = normalizeLockOwners(ownerIds);
  const current = downloadLeases.getStore();
  if (current?.active) {
    return reuseActiveLease(current, owners, { steps, exclusiveSteps, imports }, operation);
  }
  const lease: DownloadLease = {
    active: true,
    owners: new Set(owners),
    steps,
    exclusiveSteps,
    imports,
  };
  const locked = () => runWithLease(lease, operation);
  const lockImports = imports
    ? () => withOwnerLocks("download-import", owners, "lock", locked)
    : locked;
  if (!steps) return lockImports();
  return withOwnerLocks(
    "download-step",
    owners,
    exclusiveSteps ? "exclusive" : "shared",
    lockImports,
  );
}

export function outsideDownloadLocks<T>(operation: () => T) {
  return downloadLeases.exit(operation);
}

export function withPlaylistMutationLock<T>(
  playlistTypes: unknown,
  operation: () => T | Promise<T>,
) {
  return withDownloadLocks(
    playlistTypes,
    { steps: true, exclusiveSteps: true, imports: true },
    operation,
  );
}

export function withDownloadImportLock<T>(ownerIds: unknown, operation: () => T | Promise<T>) {
  return withDownloadLocks(ownerIds, { imports: true }, operation);
}

export function withDownloadStepLock<T>(ownerIds: unknown, operation: () => T | Promise<T>) {
  return withDownloadLocks(ownerIds, { steps: true, exclusiveSteps: false }, operation);
}
