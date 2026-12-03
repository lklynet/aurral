import { useEffect } from "react";
import { useArtistTint } from "../components/CollectionHeader";

export default function DiscoverArtistTint({
  image,
  mbid,
  name,
  onTint,
}: {
  image: string | null | undefined;
  mbid: string | null | undefined;
  name: string | null | undefined;
  onTint: (tint: string | null) => void;
}) {
  const tint = useArtistTint(image, mbid, name);
  useEffect(() => {
    onTint(tint);
  }, [onTint, tint]);
  return null;
}
