import { useSyncExternalStore } from "react";
import type { AurralDesktop, UpdateState } from "../../../lib/desktop.ts";
import { normalizeDesktopUpdateReleaseNotes } from "../../../lib/desktopReleaseNotes.ts";
import { releaseChannel } from "../../../lib/release-version.ts";
import { desktop } from "../utils/desktop.ts";
import { onPhone } from "../utils/server.ts";

type DesktopUpdate = { version: string; update: UpdateState };

const listeners = new Set<() => void>();
let snapshot: DesktopUpdate | null = null;
let started = false;

const set = (next: DesktopUpdate) => {
  snapshot = next;
  for (const listener of listeners) listener();
};

// Desktop prepares its release notes. The Android app hands over what GitHub returned.
const withNotes = (update: UpdateState): UpdateState =>
  onPhone && "releaseNotes" in update
    ? {
        ...update,
        ...normalizeDesktopUpdateReleaseNotes(
          update.releaseNotes,
          update.version,
          releaseChannel(update.version) ?? "stable",
        ),
      }
    : update;

const start = (bridge: AurralDesktop) => {
  let heard: UpdateState | null = null;
  bridge.on("update:changed", (changed) => {
    const update = withNotes(changed);
    heard = update;
    if (snapshot) set({ ...snapshot, update });
  });
  void bridge
    .invoke("app:info")
    .then(({ version, update }) => set({ version, update: heard ?? withNotes(update) }));
};

const subscribe = (listener: () => void) => {
  if (desktop && !started) {
    started = true;
    start(desktop);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const useDesktopUpdate = () => useSyncExternalStore(subscribe, () => snapshot);
