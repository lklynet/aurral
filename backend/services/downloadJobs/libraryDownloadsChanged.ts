type LibraryDownloadsChanged = { type: "library_downloads_changed" };

type Broadcast = (channel: "library", data: LibraryDownloadsChanged) => void;

// The poll this replaces ran every five seconds, so a busy queue never sees more
// requests than before; a queue that changes less often sees fewer.
const COALESCE_MS = 5_000;

const defaultBroadcast: Broadcast = (channel, data) => {
  void import("../websocketService.ts")
    .then(({ websocketService }) => websocketService.broadcast(channel, data))
    .catch(() => undefined);
};

let broadcast: Broadcast = defaultBroadcast;
let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
let queued = false;

export function configureLibraryDownloadsBroadcast(next: Broadcast | null) {
  broadcast = next ?? defaultBroadcast;
}

// The active downloads endpoint lists every queued and downloading Library
// track, so a client only has to refetch it when that list changes. A burst of
// job updates sends one signal, and a quiet queue sends none.
export function markLibraryDownloadsChanged() {
  if (coalesceTimer) {
    queued = true;
    return;
  }
  broadcast("library", { type: "library_downloads_changed" });
  coalesceTimer = setTimeout(() => {
    coalesceTimer = null;
    if (!queued) return;
    queued = false;
    markLibraryDownloadsChanged();
  }, COALESCE_MS);
  coalesceTimer.unref();
}

export function flushLibraryDownloadsChanged() {
  if (!coalesceTimer) return;
  clearTimeout(coalesceTimer);
  coalesceTimer = null;
  if (!queued) return;
  queued = false;
  broadcast("library", { type: "library_downloads_changed" });
}
