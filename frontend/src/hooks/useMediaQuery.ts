import { useSyncExternalStore } from "react";

type MediaQueryStore = {
  subscribe: (onChange: () => void) => () => void;
  getSnapshot: () => boolean;
};

const mediaStoresByFn = new WeakMap<typeof window.matchMedia, Map<string, MediaQueryStore>>();

function getMediaQueryStore(query: string): MediaQueryStore {
  const matchMediaFn = window.matchMedia;
  let byQuery = mediaStoresByFn.get(matchMediaFn);
  if (!byQuery) {
    byQuery = new Map();
    mediaStoresByFn.set(matchMediaFn, byQuery);
  }
  const existing = byQuery.get(query);
  if (existing) return existing;

  const media = matchMediaFn.call(window, query);
  const listeners = new Set<() => void>();
  const handleChange = () => {
    for (const listener of listeners) listener();
  };
  const store: MediaQueryStore = {
    subscribe: (onChange) => {
      if (listeners.size === 0) media.addEventListener("change", handleChange);
      listeners.add(onChange);
      return () => {
        listeners.delete(onChange);
        if (listeners.size === 0) media.removeEventListener("change", handleChange);
      };
    },
    getSnapshot: () => media.matches,
  };
  byQuery.set(query, store);
  return store;
}

export function useMediaQuery(query: string) {
  const store = getMediaQueryStore(query);
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

export function useTouchControls() {
  return useMediaQuery("(hover: none), (pointer: coarse)");
}
