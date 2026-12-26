import path from "node:path";

const DEFAULT_SUPPRESSION_TTL_MS = 30_000;
const suppressedWrites = new Map<string, number>();

function normalizePath(value: unknown) {
  const text = String(value || "").trim();
  return text ? path.resolve(text) : "";
}

function pruneSuppressed(now: number) {
  for (const [suppressedPath, expiresAt] of suppressedWrites) {
    if (expiresAt <= now) suppressedWrites.delete(suppressedPath);
  }
}

// The Library watcher runs in the main process while downloads finish in the
// background worker process. Remember Aurral's own writes in the main process
// so the watcher does not queue a second scan for files an import already scans.
export function recordSuppressedLibraryFileWrites(
  paths: unknown,
  ttlMs = DEFAULT_SUPPRESSION_TTL_MS,
) {
  const entries = (Array.isArray(paths) ? paths : [])
    .map(normalizePath)
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) return;
  const now = Date.now();
  const duration =
    Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0
      ? Number(ttlMs)
      : DEFAULT_SUPPRESSION_TTL_MS;
  const expiresAt = now + duration;
  pruneSuppressed(now);
  for (const entry of entries) {
    suppressedWrites.set(entry, Math.max(suppressedWrites.get(entry) ?? 0, expiresAt));
  }
}

export function isLibraryFileWriteSuppressed(changedPath: unknown) {
  const resolved = normalizePath(changedPath);
  if (!resolved) return false;
  const now = Date.now();
  for (const [suppressedPath, expiresAt] of suppressedWrites) {
    if (expiresAt <= now) {
      suppressedWrites.delete(suppressedPath);
      continue;
    }
    if (resolved === suppressedPath || resolved.startsWith(`${suppressedPath}${path.sep}`)) {
      return true;
    }
  }
  return false;
}

export function clearSuppressedLibraryFileWrites() {
  suppressedWrites.clear();
}

// Called by the worker that writes the files. In tests and the main process
// the watcher shares this process, so the paths are recorded directly.
export function suppressLibraryFileWrites(paths: unknown, ttlMs = DEFAULT_SUPPRESSION_TTL_MS) {
  const normalized = (Array.isArray(paths) ? paths : [])
    .map(normalizePath)
    .filter((entry) => entry.length > 0);
  if (normalized.length === 0) return;
  if (process.env.AURRAL_BACKGROUND_WORKER_GROUP) {
    if (!process.connected || !process.send) return;
    try {
      process.send({ type: "suppress-library-watch", paths: normalized, ttlMs });
    } catch {
      // The watcher is a convenience; a lost IPC write must not fail an import.
    }
    return;
  }
  recordSuppressedLibraryFileWrites(normalized, ttlMs);
}
