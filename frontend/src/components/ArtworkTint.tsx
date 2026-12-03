import { useEffect } from "react";
import { useArtworkWash } from "../utils/imageColors";

export type ArtworkWashValue = { light: string; dark: string } | null;

export default function ArtworkTint({
  src,
  onTint,
  onWash,
}: {
  src: string | null | undefined;
  onTint?: (tint: string | null) => void;
  onWash?: (wash: ArtworkWashValue) => void;
}) {
  const wash = useArtworkWash(src || null);

  useEffect(() => {
    onWash?.(wash);
    onTint?.(wash ? `light-dark(${wash.light}, ${wash.dark})` : null);
  }, [onTint, onWash, wash]);

  return null;
}
