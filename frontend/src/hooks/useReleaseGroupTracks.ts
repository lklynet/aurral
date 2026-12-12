import { useQuery } from "@tanstack/react-query";
import {
  releaseTracksQueryOptions,
  type ReleaseGroupTrack,
} from "../utils/api/endpoints/artists.ts";

const NO_TRACKS: ReleaseGroupTrack[] = [];

export function useReleaseGroupTracks(
  releaseGroupMbid: string | null | undefined,
  hints: { artistMbid?: string; deezerAlbumId?: string; release?: string } = {},
) {
  const mbid = releaseGroupMbid || null;
  const tracksQuery = useQuery({
    ...releaseTracksQueryOptions(mbid, hints.release),
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[2] === mbid ? previous : undefined,
  });
  return {
    tracks: tracksQuery.data ?? NO_TRACKS,
    isPending: Boolean(mbid) && tracksQuery.isPending,
    isPlaceholderData: tracksQuery.isPlaceholderData,
    error: tracksQuery.error,
  };
}
