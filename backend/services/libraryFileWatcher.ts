import fs from "node:fs";
import path from "node:path";

import { asAppError } from "../../lib/errors.ts";
import { dbOps } from "../db/helpers/index.ts";
import { getStoredDownloadFolderPath, resolveEnvDownloadFolder } from "./downloadFolderConfig.ts";
import { resolveDownloadRoot } from "./downloadPaths.ts";
import { isLibraryScanExcludedDirectory } from "./libraryFileScanner.ts";
import { scheduleLibraryScan } from "./libraryScanWorker.ts";
import { type PathMapping } from "./pathMappings.ts";
import { readOnlyFolderPaths } from "./libraryFolders.ts";
import { createIsolatedLibraryWatcher } from "./libraryWatchProcess.ts";
import { isLibraryFileWriteSuppressed } from "./libraryWatchSuppression.ts";
import { logger, safeLogDiagnostic, type RuntimeLogger } from "./logger.ts";

const DEFAULT_DEBOUNCE_MS = 2000;
const RETRY_MIN_MS = 60_000;
const RETRY_MAX_MS = 30 * 60_000;

function isIgnoredChange(root: string, filename: string | null) {
  if (filename == null || filename === "") return false;
  const changedPath = resolveChangedPath(root, filename);
  const name = path.basename(changedPath);
  if (name.startsWith(".") && name.endsWith(".tmp")) return true;
  const relative = path.relative(path.resolve(root), changedPath);
  const firstSegment = relative.split(path.sep).find(Boolean);
  return isLibraryScanExcludedDirectory(firstSegment);
}

type WatchRootEntry = string | { path: string; pathMappings: PathMapping[] } | null;

type WatchChange = (eventType: string, filename: string | null, resolvedRoot: string) => void;

type LibraryWatcher = {
  close(): void;
  on?(event: "ready", listener: (root: string) => void): unknown;
  on?(event: "close", listener: () => void): unknown;
  on?(event: "error", listener: (error: Error) => void): unknown;
};

type LibraryFileWatcherOptions = {
  roots?: readonly WatchRootEntry[];
  debounceMs?: number;
  watchImpl?: (
    root: string,
    options: { recursive: boolean; pathMappings: PathMapping[] },
    onChange: WatchChange,
  ) => LibraryWatcher;
  onChange?: (roots: string[], changedPaths: string[]) => void;
  onError?: (error: unknown, root: string, retryMs: number) => void;
  onRecover?: (root: string) => void;
};

function resolveChangedPath(root: string, filename: string | null) {
  if (filename == null || filename === "") return root;
  const value = String(filename);
  return path.isAbsolute(value) ? path.resolve(value) : path.resolve(root, value);
}

function collectWatchRoots(roots: readonly WatchRootEntry[]) {
  const watchRoots = new Map<string, { root: string; pathMappings: PathMapping[] }>();
  for (const entry of roots) {
    const root = String(typeof entry === "string" ? entry : (entry?.path ?? entry ?? ""));
    if (!root) continue;
    const key = path.resolve(root);
    if (watchRoots.has(key)) continue;
    watchRoots.set(key, {
      root,
      pathMappings: typeof entry === "string" ? [] : entry?.pathMappings || [],
    });
  }
  return watchRoots;
}

export function createLibraryFileWatcher({
  roots = [],
  debounceMs = DEFAULT_DEBOUNCE_MS,
  watchImpl = createIsolatedLibraryWatcher,
  onChange = (_roots, changedPaths) => scheduleLibraryScan({ changedPaths }),
  onError = () => {},
  onRecover = () => {},
}: LibraryFileWatcherOptions = {}) {
  const watchers = new Set<LibraryWatcher>();
  const retries = new Set<ReturnType<typeof setTimeout>>();
  const activeRoots = new Map<string | null, LibraryWatcher>();
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const changedRoots = new Set<string>();
  const changedPaths = new Set<string>();
  const watchRoots = collectWatchRoots(roots);

  const scheduleChange = (root: string, filename: string | null) => {
    if (closed) return;
    changedRoots.add(root);
    changedPaths.add(resolveChangedPath(root, filename));
    armTimer();
  };

  const armTimer = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, Math.max(0, Number(debounceMs) || 0));
    timer.unref();
  };

  const flush = () => {
    timer = null;
    const roots = [...changedRoots];
    const paths = [...changedPaths].filter(
      (changedPath) => !isLibraryFileWriteSuppressed(changedPath),
    );
    changedRoots.clear();
    changedPaths.clear();
    if (paths.length === 0) return;
    try {
      onChange(roots, paths);
    } catch (error) {
      if (closed) return;
      logger.warn("library", "Could not queue a scan for changed Library files; retrying", {
        reason: safeLogDiagnostic(error),
      });
      for (const root of roots) changedRoots.add(root);
      for (const changedPath of paths) changedPaths.add(changedPath);
      armTimer();
    }
  };

  // A watcher can stop long after it started, as when a network mount drops
  // a file handle. It starts again on its own, waiting longer after each
  // failure in a row, and scans its root once it is back.
  const watchRoot = (root: string, pathMappings: PathMapping[], failures: number) => {
    const retry = (error: unknown) => {
      const retryMs = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** failures);
      onError(error, root, retryMs);
      const retryTimer = setTimeout(() => {
        retries.delete(retryTimer);
        if (!closed) watchRoot(root, pathMappings, failures + 1);
      }, retryMs);
      retryTimer.unref();
      retries.add(retryTimer);
    };
    try {
      let stopped = false;
      let duplicate = false;
      let failureReported = false;
      let resolvedKey: string | null = null;
      const watcher = watchImpl(
        root,
        { recursive: true, pathMappings },
        (_eventType, filename, resolvedRoot = path.resolve(root)) => {
          if (closed || stopped) return;
          if (!isIgnoredChange(resolvedRoot, filename)) scheduleChange(resolvedRoot, filename);
        },
      );
      const releaseRoot = () => {
        stopped = true;
        watchers.delete(watcher);
        if (activeRoots.get(resolvedKey) === watcher) activeRoots.delete(resolvedKey);
      };
      const stopWatcher = () => {
        if (stopped) return;
        releaseRoot();
        watcher.close();
      };
      watchers.add(watcher);
      watcher.on?.("ready", (resolvedRoot) => {
        if (closed || stopped || resolvedKey !== null) return;
        resolvedKey = path.resolve(resolvedRoot);
        if (activeRoots.has(resolvedKey)) {
          duplicate = true;
          stopWatcher();
        } else {
          activeRoots.set(resolvedKey, watcher);
          if (failures > 0) {
            failures = 0;
            onRecover(root);
            scheduleChange(resolvedRoot, null);
          }
        }
      });
      watcher.on?.("close", releaseRoot);
      watcher.on?.("error", (error) => {
        if (closed || duplicate || failureReported) return;
        failureReported = true;
        stopWatcher();
        retry(error);
      });
    } catch (error) {
      retry(error);
    }
  };

  for (const { root, pathMappings } of watchRoots.values()) watchRoot(root, pathMappings, 0);

  return {
    close() {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      for (const retryTimer of retries) clearTimeout(retryTimer);
      retries.clear();
      changedRoots.clear();
      changedPaths.clear();
      for (const watcher of watchers) watcher.close();
      watchers.clear();
      activeRoots.clear();
    },
  };
}

export function resolveLibraryWatchRoots() {
  const downloadRoot = resolveDownloadRoot();
  const configured = Boolean(getStoredDownloadFolderPath() || resolveEnvDownloadFolder());
  const includeDownloadRoot =
    configured || dbOps.getSettings().onboardingComplete || fs.existsSync(downloadRoot);
  const roots = includeDownloadRoot ? [downloadRoot] : [];
  return [...roots, ...readOnlyFolderPaths()].filter(Boolean);
}

let watcherStarted = false;
let activeWatcher: LibraryWatcher | null = null;

export async function refreshLibraryFileWatcher({
  logger = console,
}: { logger?: RuntimeLogger } = {}) {
  if (!watcherStarted) return false;
  activeWatcher?.close();
  const playlistRoot = path.resolve(resolveDownloadRoot());
  activeWatcher = createLibraryFileWatcher({
    roots: resolveLibraryWatchRoots(),
    onChange: (changedRoots, changedPaths) =>
      scheduleLibraryScan({
        includeReadOnly: changedRoots.some((root) => path.resolve(root) !== playlistRoot),
        changedPaths,
      }),
    onError: (error, root, retryMs) => {
      logger.warn(
        `[Library] Automatic file watching stopped for ${root}; retrying in ${Math.round(retryMs / 60_000)} min. Manual library refresh is still available:`,
        asAppError(error)?.message || error,
      );
    },
    onRecover: (root) => logger.info(`[Library] Automatic file watching resumed for ${root}`),
  });
  return true;
}

export async function startLibraryFileWatcher({
  logger = console,
}: { logger?: RuntimeLogger } = {}) {
  if (watcherStarted) return false;
  watcherStarted = true;
  try {
    await refreshLibraryFileWatcher({ logger });
    return true;
  } catch (error) {
    watcherStarted = false;
    activeWatcher?.close();
    activeWatcher = null;
    throw error;
  }
}

export function stopLibraryFileWatcher() {
  watcherStarted = false;
  activeWatcher?.close();
  activeWatcher = null;
}
