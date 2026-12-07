import { useState, type MouseEvent } from "react";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import { apiPathOf, buildAuthenticatedApiUrl } from "../utils/api/core.ts";
import { normalizeMediaUrl } from "../utils/normalizeMediaUrl";
import { useArtistPreviewPlayback } from "../hooks/useArtistPreviewPlayback";

import { Music, Play } from "./icons";
import { DotLoader } from "./DotLoader";
import Tooltip from "./Tooltip";
import ArtworkImage from "./ArtworkImage";

type ArtistImageProps = {
  mbid?: string | number | null;
  src?: string | null;
  alt?: string | null;
  artistName?: string | null;
  className?: string;
  enablePreviewPlayback?: boolean;
  isInLibrary?: boolean;
  loading?: "eager" | "lazy";
  thumbnail?: boolean;
  sizes?: string;
};

type Candidate = { src: string; srcSet?: string };

export function imageCandidates({
  mbid,
  src,
  isInLibrary,
  thumbnail,
}: Pick<ArtistImageProps, "mbid" | "src" | "isInLibrary" | "thumbnail">): Candidate[] {
  const given = normalizeMediaUrl(src);
  const fromSrc = given ? [{ src: given }] : [];
  const id = String(mbid ?? "");
  if (!UUID_REGEX.test(id)) return fromSrc;

  const artistUrl = (w?: number) => buildAuthenticatedApiUrl(`/artists/${id}/image`, { w });
  const fromArtist = [
    ...(thumbnail
      ? [{ src: artistUrl(400), srcSet: `${artistUrl(200)} 200w, ${artistUrl(400)} 400w` }]
      : []),
    { src: artistUrl() },
  ];
  const preferArtist = isInLibrary && !(given && apiPathOf(given) !== null);
  return preferArtist ? [...fromArtist, ...fromSrc] : [...fromSrc, ...fromArtist];
}

function ArtistPreviewButton({
  canPlay,
  isActive,
  isLoading,
  label,
  onClick,
}: {
  canPlay: boolean;
  isActive: boolean;
  isLoading: boolean;
  label: string;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  if (!canPlay) return null;
  return (
    <Tooltip content={label}>
      <button
        type="button"
        tabIndex={isLoading ? -1 : undefined}
        className={`artist-image-preview-button${isActive ? " is-active" : ""}${isLoading ? " is-loading" : ""}`}
        onClick={onClick}
        aria-disabled={isLoading}
        aria-label={label}
      >
        {isLoading ? (
          <DotLoader size="md" label={null} className="artist-image-preview-button__icon" />
        ) : (
          <Play className="artist-image-preview-button__icon" />
        )}
      </button>
    </Tooltip>
  );
}

const ArtistImage = (props: ArtistImageProps) => {
  const {
    mbid,
    src,
    alt,
    artistName,
    className = "",
    enablePreviewPlayback = false,
    isInLibrary = false,
    loading = "lazy",
    thumbnail = true,
    sizes = "200px",
  } = props;
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const { canPlayArtistPreview, isArtistPreviewActive, isLoadingPreview, playArtistPreview } =
    useArtistPreviewPlayback({
      mbid,
      artistName,
      enabled: enablePreviewPlayback,
      isInLibrary,
    });

  const current = imageCandidates({ mbid, src, isInLibrary, thumbnail }).find(
    (candidate) => !failed.has(candidate.src),
  );

  const handlePreviewClick = async (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    await playArtistPreview();
  };

  const previewButton = (
    <ArtistPreviewButton
      canPlay={canPlayArtistPreview}
      isActive={isArtistPreviewActive}
      isLoading={isLoadingPreview}
      label={`Play ${artistName || "artist"}${isInLibrary ? "" : " top tracks"}`}
      onClick={handlePreviewClick}
    />
  );

  if (!current) {
    return (
      <div className={`artist-image-placeholder ${className}`}>
        <Music className="artist-image-icon" />
        {previewButton}
      </div>
    );
  }

  return (
    <div className={`artist-image-root ${className}`}>
      <ArtworkImage
        key={current.src}
        src={current.src}
        srcSet={current.srcSet}
        thumbnail={thumbnail}
        sizes={sizes}
        alt={alt || "Artist cover"}
        className="artist-image-media"
        onError={() => setFailed((previous) => new Set(previous).add(current.src))}
        loading={loading}
        decoding="async"
      />
      {previewButton}
    </div>
  );
};

export default ArtistImage;
