import type { MouseEvent } from "react";
import { Link } from "react-router";

function PlayerMetaLink({
  label,
  path,
  onContextMenu,
}: {
  label: string;
  path: string;
  onContextMenu?: (event: MouseEvent<HTMLElement>) => void;
}) {
  if (!label) return null;
  if (path) {
    return (
      <Link to={path} className="global-player__link" onContextMenu={onContextMenu}>
        {label}
      </Link>
    );
  }
  return onContextMenu ? <span onContextMenu={onContextMenu}>{label}</span> : <>{label}</>;
}

export default function PlayerSubtitle({
  className,
  isPreview,
  artistLabel,
  artistPath,
  albumLabel = "",
  albumLink = "",
  onArtistContextMenu,
  onAlbumContextMenu,
}: {
  className: string;
  isPreview: boolean;
  artistLabel: string;
  artistPath: string;
  albumLabel?: string;
  albumLink?: string;
  onArtistContextMenu?: (event: MouseEvent<HTMLElement>) => void;
  onAlbumContextMenu?: (event: MouseEvent<HTMLElement>) => void;
}) {
  if (!isPreview && !artistLabel && !albumLabel) return null;
  return (
    <span className={className}>
      {isPreview ? "Preview" : null}
      {isPreview && (artistLabel || albumLabel) ? " · " : null}
      <PlayerMetaLink label={artistLabel} path={artistPath} onContextMenu={onArtistContextMenu} />
      {artistLabel && albumLabel ? " · " : null}
      <PlayerMetaLink label={albumLabel} path={albumLink} onContextMenu={onAlbumContextMenu} />
    </span>
  );
}
