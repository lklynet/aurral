import { useState, useEffect, useCallback } from "react";
import type { QueryKey } from "@tanstack/react-query";
import { useToast } from "../contexts/ToastContext";
import { describeAlbumRequestResult } from "../utils/albumAddAction";
import { getApiErrorMessage } from "../utils/api/errors";
import { lookupAlbumsInLibraryBatch, requestAlbumFromSearch } from "../utils/api/endpoints/library";
import type { SearchItem } from "../utils/searchNavigation";

export type SearchResultItem = SearchItem & {
  monitored?: boolean;
  trackFileCount?: number;
};
export type AlbumActionTarget = Pick<
  SearchResultItem,
  "id" | "title" | "artistMbid" | "artistName" | "inLibrary" | "monitored"
> & { status?: string | null };
type AlbumLibraryState =
  | boolean
  | {
      inLibrary?: boolean;
      status?: string;
      monitored?: boolean;
      trackFileCount?: number;
      releaseDate?: string;
    };

export function useSearchAlbumLibraryStatus({
  catalogQueryKey,
  statusAlbums,
}: {
  catalogQueryKey: QueryKey | string;
  statusAlbums: SearchResultItem[] | null;
}) {
  const { showSuccess, showError, showInfo } = useToast();
  const [albumLibraryLookup, setAlbumLibraryLookup] = useState<Record<string, AlbumLibraryState>>(
    {},
  );
  const [pendingAlbumIds, setPendingAlbumIds] = useState<Record<string, boolean>>({});

  const [prevCatalogQueryKey, setPrevCatalogQueryKey] = useState(catalogQueryKey);
  if (prevCatalogQueryKey !== catalogQueryKey) {
    setPrevCatalogQueryKey(catalogQueryKey);
    setAlbumLibraryLookup({});
    setPendingAlbumIds({});
  }

  useEffect(() => {
    if (!statusAlbums?.length) return undefined;
    let cancelled = false;
    const missingAlbumIds = statusAlbums.flatMap((album) =>
      typeof album.id === "string" && album.id && albumLibraryLookup[album.id] === undefined
        ? [album.id]
        : [],
    );
    if (missingAlbumIds.length === 0) return undefined;

    const hydrateLibraryStatus = async () => {
      try {
        const lookup = await lookupAlbumsInLibraryBatch(missingAlbumIds);
        if (cancelled) return;
        const resolvedLookup: Record<string, AlbumLibraryState> = {};
        for (const albumId of missingAlbumIds) {
          resolvedLookup[albumId] = lookup[albumId] || false;
        }
        setAlbumLibraryLookup((prev) => ({ ...prev, ...resolvedLookup }));
      } catch {
        if (cancelled) return;
        setAlbumLibraryLookup((prev) => {
          const next = { ...prev };
          for (const albumId of missingAlbumIds) {
            if (next[albumId] === undefined) next[albumId] = false;
          }
          return next;
        });
      }
    };

    void hydrateLibraryStatus();
    return () => {
      cancelled = true;
    };
  }, [albumLibraryLookup, statusAlbums]);

  const withAlbumLibraryState = useCallback(
    (album: SearchResultItem) => {
      const match = album.id ? albumLibraryLookup[album.id] : null;
      return match && typeof match === "object" ? { ...album, ...match } : album;
    },
    [albumLibraryLookup],
  );

  const handleAlbumAction = useCallback(
    async (album: AlbumActionTarget) => {
      if (!album.id) return;
      const albumId = String(album.id);
      setPendingAlbumIds((prev) => ({ ...prev, [albumId]: true }));
      try {
        const result = await requestAlbumFromSearch({
          albumMbid: albumId,
          albumName: album.title,
          artistMbid: album.artistMbid,
          artistName: album.artistName,
        });
        setAlbumLibraryLookup((prev) => ({
          ...prev,
          [albumId]: {
            inLibrary: true,
            libraryAlbumId: result.album.id,
            libraryArtistId: result.artist.id,
            status: result.queued ? "processing" : result.status,
          },
        }));
        const outcome = describeAlbumRequestResult(result, album.title);
        (outcome.kind === "info" ? showInfo : showSuccess)(outcome.message);
      } catch (err) {
        showError(`Could not download the album: ${getApiErrorMessage(err, "Unknown error")}`);
      } finally {
        setPendingAlbumIds(({ [albumId]: _, ...prev }) => prev);
      }
    },
    [showError, showInfo, showSuccess],
  );

  return { pendingAlbumIds, withAlbumLibraryState, handleAlbumAction };
}
