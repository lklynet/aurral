import { Link } from "react-router";

function PlayerMetaLink({ label, path }: { label: string; path: string }) {
  if (!label) return null;
  if (path) {
    return (
      <Link to={path} className="global-player__link">
        {label}
      </Link>
    );
  }
  return <>{label}</>;
}

export default function PlayerSubtitle({
  className,
  isPreview,
  artistLabel,
  artistPath,
  albumLabel = "",
  albumLink = "",
}: {
  className: string;
  isPreview: boolean;
  artistLabel: string;
  artistPath: string;
  albumLabel?: string;
  albumLink?: string;
}) {
  if (!isPreview && !artistLabel && !albumLabel) return null;
  return (
    <span className={className}>
      {isPreview ? "Preview" : null}
      {isPreview && (artistLabel || albumLabel) ? " · " : null}
      <PlayerMetaLink label={artistLabel} path={artistPath} />
      {artistLabel && albumLabel ? " · " : null}
      <PlayerMetaLink label={albumLabel} path={albumLink} />
    </span>
  );
}
