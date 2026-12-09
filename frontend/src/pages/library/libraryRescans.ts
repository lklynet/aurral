import { useSyncExternalStore } from "react";
import type { LibraryScanStatus } from "./libraryShared.tsx";

export type LibraryRescan = { id: number; label: string; status: LibraryScanStatus | null };

let rescans: LibraryRescan[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

const publish = (next: LibraryRescan[]) => {
  rescans = next;
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const getLatest = () => rescans.at(-1) ?? null;

// The album or artist rescans this tab started, so any page that offers a
// rescan can show the latest one while it runs.
export function trackLibraryRescan(label: string) {
  const id = nextId++;
  publish([...rescans, { id, label, status: null }]);
  return {
    update: (status: LibraryScanStatus) =>
      publish(rescans.map((rescan) => (rescan.id === id ? { ...rescan, status } : rescan))),
    end: () => publish(rescans.filter((rescan) => rescan.id !== id)),
  };
}

export const useLibraryRescan = () => useSyncExternalStore(subscribe, getLatest, () => null);
