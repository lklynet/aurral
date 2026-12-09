import "../pages/playlists/Flows.css";
import { useState } from "react";
import ArtworkImage from "./ArtworkImage";

export function PlaylistArtworkThumb({
  artworkUrl,
  name,
  sizes,
  className = "",
  onClick,
}: {
  artworkUrl?: string | null;
  name?: string;
  sizes: string;
  className?: string;
  onClick?: () => void;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (failedUrl !== null && failedUrl !== artworkUrl) {
    setFailedUrl(null);
  }
  const imageFailed = failedUrl === artworkUrl;

  const fallbackLabel =
    String(name || "?")
      .trim()
      .charAt(0)
      .toUpperCase() || "?";
  const classes = `flow-page__artwork${onClick ? " flow-page__artwork--interactive" : ""}${className ? ` ${className}` : ""}`;
  const content =
    !imageFailed && artworkUrl ? (
      <ArtworkImage
        src={artworkUrl}
        alt={`${name} cover`}
        sizes={sizes}
        onError={() => setFailedUrl(artworkUrl)}
      />
    ) : (
      <div className="flow-page__artwork-fallback">{fallbackLabel}</div>
    );

  if (onClick) {
    return (
      <button type="button" className={classes} onClick={onClick} aria-label={`Edit ${name} cover`}>
        {content}
      </button>
    );
  }

  return <div className={classes}>{content}</div>;
}
