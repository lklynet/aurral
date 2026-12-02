import { useSyncExternalStore } from "react";
import type { AurralDesktop, UpdateState } from "../../../lib/desktop.ts";
import { desktop } from "../utils/desktop.ts";

type DesktopUpdate = { version: string; update: UpdateState };

const listeners = new Set<() => void>();
let snapshot: DesktopUpdate | null = null;
let started = false;

const set = (next: DesktopUpdate) => {
  snapshot = next;
  for (const listener of listeners) listener();
};

const start = (bridge: AurralDesktop) => {
  let heard: UpdateState | null = null;
  bridge.on("update:changed", (update) => {
    heard = update;
    if (snapshot) set({ ...snapshot, update });
  });
  void bridge
    .invoke("app:info")
    .then(({ version, update }) => set({ version, update: heard ?? update }));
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
