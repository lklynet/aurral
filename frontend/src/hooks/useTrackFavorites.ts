import { useMemo } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useAuth } from "../contexts/AuthContext";
import { queryClient } from "../queryClient";
import {
  libraryFavoritesQueryOptions,
  trackFavoritesQuery,
  type LibraryFavoritesResponse,
} from "../utils/api/endpoints/library";
import { catalogSong, type CatalogSong } from "../utils/catalogSong";
import type { QueueTrack } from "../utils/audioQueue";
import { useCatalogFavoriteControls } from "./useCatalogFavorites";
import { useLibraryFavorite } from "./useLibraryFavorite";

type Track = {
  title?: string | null;
  libraryTrackId?: number | string | null;
  favoriteId?: string | null;
  favoriteSong?: CatalogSong | null;
};

const songIds = (data: LibraryFavoritesResponse) => new Set(data.songIds);

const PAGE_SIZE = 250;

function pageIds(tracks: readonly Track[]) {
  return Array.from({ length: Math.ceil(tracks.length / PAGE_SIZE) }, (_, page) => {
    const ids = tracks
      .slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)
      .map((track) => Number(track.libraryTrackId))
      .filter((id) => Number.isSafeInteger(id) && id > 0);
    return [...new Set(ids)].sort((a, b) => a - b).join(",");
  });
}

export function useTrackFavorites(tracks: readonly Track[], visible?: readonly number[]) {
  const { user, hasFeature } = useAuth();
  const canSaveSongs = hasFeature("songFavorites");
  const songFavorite = useCatalogFavoriteControls(
    canSaveSongs && tracks.some((track) => track.favoriteSong),
  );
  const pages = useMemo(() => pageIds(tracks), [tracks]);
  const selected = visible?.map((index) => pages[Math.floor(index / PAGE_SIZE)]) ?? pages;
  const queries = [...new Set(selected)].flatMap((ids) =>
    ids ? [trackFavoritesQuery(user?.id, ids)] : [],
  );
  const results = useQueries({ queries });
  const byId = tracks.some((track) => track.favoriteId && track.libraryTrackId == null);
  const { data: songs } = useQuery({
    ...libraryFavoritesQueryOptions,
    enabled: byId,
    subscribed: byId,
    select: songIds,
  });
  const action = useLibraryFavorite();
  return (track: Track) => {
    const name = track.title || "this track";
    const id = track.favoriteId;
    if (id && track.libraryTrackId == null && songs) {
      return action(name, {
        id,
        active: songs.has(id),
        apply: (active) =>
          queryClient.setQueryData(libraryFavoritesQueryOptions.queryKey, (current) => {
            if (!current) return current;
            const rest = current.songIds.filter((song) => song !== id);
            return { ...current, songIds: active ? [...rest, id] : rest };
          }),
      });
    }
    if (canSaveSongs && track.favoriteSong && !id) return songFavorite(track.favoriteSong);
    const key = Number(track.libraryTrackId);
    const page = results.findIndex(({ data }) => data?.[key]);
    const favorite = results[page]?.data?.[key];
    const query = queries[page];
    if (!query || !favorite) return null;
    return action(name, {
      ...favorite,
      apply: (active) =>
        queryClient.setQueryData(
          query.queryKey,
          (current) =>
            current && {
              ...current,
              [key]: { id: favorite.id, active },
            },
        ),
    });
  };
}

export const queueFavorite = (track: QueueTrack): Track => ({
  title: track.title,
  favoriteId: track.favoriteId,
  libraryTrackId: track.isPreview && !track.favoriteId ? null : track.libraryTrackId,
  favoriteSong: catalogSong({
    ...track,
    trackName: track.title,
    artistName: track.artist,
    albumName: track.album,
  }),
});

export function usePlayerFavorite(track: QueueTrack | null) {
  const target = track && queueFavorite(track);
  const favoriteFor = useTrackFavorites(target ? [target] : []);
  return target && favoriteFor(target);
}
