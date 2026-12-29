import { useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ArtistMatchFields } from "../../../lib/artistMatch.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import { useOptionalAuth } from "../contexts/AuthContext";
import { libraryLookupBatchQuery, readLibraryLookupCache } from "../utils/api/endpoints/library";
import { getCatalogArtistId } from "../utils/artistTaste";
import { GUEST } from "../utils/server.ts";
import { readStaleView, writeStaleView } from "../utils/staleViewCache.ts";

const MAX_STORED_ARTIST_LOOKUPS = 500;

const isArtistLookupMap = (value: unknown): value is Record<string, boolean> =>
  isRecord(value) && Object.values(value).every((entry) => typeof entry === "boolean");

export function useArtistLibraryLookup(artists: readonly ArtistMatchFields[]) {
  const userId = useOptionalAuth()?.user?.id;
  const cacheKey = !GUEST && userId != null ? `library:artist-lookup:${userId}` : null;
  const stale = useMemo(
    () => (cacheKey ? readStaleView(cacheKey, isArtistLookupMap) : null),
    [cacheKey],
  );
  const { cached, missing } = useMemo(() => {
    const ids = artists.map(getCatalogArtistId).filter((id) => id !== null);
    const cached = readLibraryLookupCache(ids);
    return { cached, missing: ids.filter((id) => cached[id] === undefined) };
  }, [artists]);
  const { data, isLoading } = useQuery({
    ...libraryLookupBatchQuery(missing),
    enabled: missing.length > 0,
  });

  useEffect(() => {
    if (!cacheKey || !data) return;
    const current = readStaleView(cacheKey, isArtistLookupMap) ?? {};
    const merged: Record<string, boolean> = { ...current };
    let changed = false;
    for (const [id, inLibrary] of Object.entries(data)) {
      if (merged[id] !== inLibrary) changed = true;
      delete merged[id];
      merged[id] = inLibrary;
    }
    if (!changed) return;
    const entries = Object.entries(merged);
    const trimmed =
      entries.length > MAX_STORED_ARTIST_LOOKUPS
        ? Object.fromEntries(entries.slice(-MAX_STORED_ARTIST_LOOKUPS))
        : merged;
    writeStaleView(cacheKey, trimmed);
  }, [cacheKey, data]);

  return function inLibrary(artist: ArtistMatchFields) {
    const id = getCatalogArtistId(artist);
    if (!id) return false;
    return data?.[id] ?? cached[id] ?? stale?.[id] ?? (isLoading ? undefined : false);
  };
}
