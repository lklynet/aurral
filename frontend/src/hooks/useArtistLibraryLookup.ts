import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ArtistMatchFields } from "../../../lib/artistMatch.ts";
import { libraryLookupBatchQuery, readLibraryLookupCache } from "../utils/api/endpoints/library";
import { getCatalogArtistId } from "../utils/artistTaste";

export function useArtistLibraryLookup(artists: readonly ArtistMatchFields[]) {
  const { cached, missing } = useMemo(() => {
    const ids = artists.map(getCatalogArtistId).filter((id) => id !== null);
    const cached = readLibraryLookupCache(ids);
    return { cached, missing: ids.filter((id) => cached[id] === undefined) };
  }, [artists]);
  const { data, isLoading } = useQuery({
    ...libraryLookupBatchQuery(missing),
    enabled: missing.length > 0,
  });

  return function inLibrary(artist: ArtistMatchFields) {
    const id = getCatalogArtistId(artist);
    if (!id) return false;
    return data?.[id] ?? cached[id] ?? (isLoading ? undefined : false);
  };
}
