import { queryOptions, useQuery } from "@tanstack/react-query";
import { GUEST } from "./server.ts";

export const isGuestArtwork = (src: string) => GUEST && src.startsWith("/api/");

export const guestArtworkQuery = (src: string) =>
  queryOptions({
    queryKey: ["guestArtwork", src],
    queryFn: async () => {
      if (!import.meta.env.VITE_HOSTED || !isGuestArtwork(src))
        throw new Error("Not a guest image");
      const { guestRequest } = await import("../hosted/guest/api.ts");
      const response = await guestRequest(src, {});
      const location = response.headers.get("Location");
      if (location?.startsWith("https://")) return location;
      if (!response.ok) throw new Error("Artwork unavailable");
      const image = await response.text();
      if (!image.startsWith("data:image/")) throw new Error("Invalid guest artwork");
      return image;
    },
    staleTime: 10 * 60_000,
    retry: false,
  });

export function useGuestArtwork(src: string | null | undefined, visible = true) {
  const path = src && isGuestArtwork(src) ? src : "";
  const { data, isError } = useQuery({
    ...guestArtworkQuery(path),
    enabled: Boolean(path) && visible,
  });
  return { src: path ? data : src, isError };
}
