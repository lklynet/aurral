import { GUEST } from "../utils/server.ts";
import { useState } from "react";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import { apiPathOf, buildAuthenticatedApiUrl } from "../utils/api/core.ts";
import { normalizeMediaUrl } from "../utils/normalizeMediaUrl";

import { Music } from "./icons";
import ArtworkImage from "./ArtworkImage";

type ArtistImageProps = {
  mbid?: string | number | null;
  src?: string | null;
  alt?: string | null;
  className?: string;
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
  if (GUEST || !UUID_REGEX.test(id)) return fromSrc;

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

const ArtistImage = (props: ArtistImageProps) => {
  const {
    mbid,
    src,
    alt,
    className = "",
    isInLibrary = false,
    loading = "lazy",
    thumbnail = true,
    sizes = "200px",
  } = props;
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const current = imageCandidates({ mbid, src, isInLibrary, thumbnail }).find(
    (candidate) => !failed.has(candidate.src),
  );

  if (!current) {
    return (
      <div className={`artist-image-placeholder ${className}`}>
        <Music className="artist-image-icon" />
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
        alt={alt ?? "Artist cover"}
        className="artist-image-media"
        onError={() => setFailed((previous) => new Set(previous).add(current.src))}
        loading={loading}
        decoding="async"
      />
    </div>
  );
};

export default ArtistImage;
