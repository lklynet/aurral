import { skipToken, useQuery } from "@tanstack/react-query";
import { queryKeys } from "../queryClient.ts";
import { getArtistCover } from "../utils/api/endpoints/artists.ts";
import { useArtworkWash } from "../utils/imageColors";
import { useAfterPaint } from "./useAfterPaint.ts";

export function useCollectionTint(src: string | null | undefined) {
  const afterPaint = useAfterPaint();
  const wash = useArtworkWash(afterPaint && src ? src : null);
  return wash ? `light-dark(${wash.light}, ${wash.dark})` : null;
}

export function useArtistTint(
  image: string | null | undefined,
  mbid: string | null | undefined,
  name: string | null | undefined,
) {
  const afterPaint = useAfterPaint();
  const lookupMbid = afterPaint && !image ? mbid : null;
  const { data } = useQuery({
    queryKey: queryKeys.artistCover(lookupMbid),
    queryFn: lookupMbid ? () => getArtistCover(lookupMbid, name) : skipToken,
    staleTime: Infinity,
  });
  const covers = data?.images ?? [];
  return useCollectionTint(image || (covers.find((cover) => cover.front) ?? covers[0])?.image);
}
