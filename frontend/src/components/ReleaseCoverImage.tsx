import { useState, type ComponentProps, type ReactNode } from "react";
import { Music } from "./icons";
import ArtworkImage from "./ArtworkImage";

type ReleaseCoverImageProps = Omit<ComponentProps<typeof ArtworkImage>, "src" | "onError"> & {
  src?: string | null;
  fallback?: string | null;
  placeholder?: ReactNode;
};

export function ReleaseCoverImage({
  src,
  fallback,
  placeholder = (
    <span className="artist-media-placeholder--discover" aria-hidden="true">
      <Music className="artist-icon-lg" />
    </span>
  ),
  ...props
}: ReleaseCoverImageProps) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const current = [src, fallback].find(
    (candidate): candidate is string => Boolean(candidate) && !failed.has(candidate ?? ""),
  );
  if (!current) return placeholder;
  return (
    <ArtworkImage
      key={current}
      {...props}
      src={current}
      onError={() => setFailed((previous) => new Set(previous).add(current))}
    />
  );
}

export function TrackCoverImage({ src }: { src?: string | null }) {
  return (
    <ReleaseCoverImage
      src={src}
      alt=""
      sizes="3rem"
      placeholder={
        <span className="artist-media-placeholder" aria-hidden="true">
          <Music className="artist-icon-sm" />
        </span>
      }
    />
  );
}
