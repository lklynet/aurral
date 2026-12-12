import { memo } from "react";
import { isUnreleased } from "../../../lib/releaseDate.ts";
import { AlbumCard } from "../components/AlbumCard";
import RouteLink from "../components/RouteLink";
import { useActiveDownloads } from "../hooks/useActiveDownloads";
import type { CatalogPlayback } from "../hooks/useCatalogPlayback";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core.ts";
import { formatDate, parseCalendarDate } from "../utils/dateTime.ts";
import { getReleaseNavigationTarget } from "../utils/searchNavigation";
import type { RecentRelease, useReleaseAlbumAction } from "./useReleaseAlbumAction.ts";

function releaseDateLabel(releaseDate: string | null) {
  const date = parseCalendarDate(releaseDate);
  return (
    date &&
    formatDate(date, {
      month: "short",
      day: "numeric",
      year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
    })
  );
}

export function ReleaseCard({
  album,
  action,
  playbackFor,
}: {
  album: RecentRelease;
  action: ReturnType<typeof useReleaseAlbumAction>;
  playbackFor: CatalogPlayback;
}) {
  const { isAlbumDownloading } = useActiveDownloads();
  const { releaseGroupMbid, artistMbid, artistName, releaseDate, albumName } = album;
  const coverUrl = resolveAuthenticatedApiAssetUrl(album.coverUrl);
  const target = getReleaseNavigationTarget({
    type: "album",
    id: releaseGroupMbid,
    artistMbid,
    artistName,
    title: albumName,
    releaseDate,
    coverUrl,
  });
  const released = releaseDateLabel(releaseDate);
  const waiting = "requested" in album && album.requested && isUnreleased(releaseDate);
  return (
    <AlbumCard
      name={albumName}
      mbid={releaseGroupMbid}
      artistId={artistMbid}
      artistName={artistName}
      libraryId={"libraryAlbumId" in album ? album.libraryAlbumId : null}
      coverUrl={coverUrl}
      releaseDate={releaseDate}
      detail={[artistName, released].filter(Boolean).join(" · ")}
      link={target ? { to: target.pathname, state: target.state } : null}
      playbackFor={playbackFor}
      busy={action.isPending(album) || isAlbumDownloading(releaseGroupMbid)}
      waiting={waiting}
      onAdd={
        action.canAddAlbum && artistMbid && !album.available
          ? () => action.onAlbumAction(album)
          : null
      }
    />
  );
}

export const ViewAllCard = memo(({ to, label = "Show all" }: { to: string; label?: string }) => {
  return (
    <RouteLink to={to} className="artist-view-all-card--discover">
      <div className="artist-media-cell">
        <span className="artist-card-title">{label}</span>
      </div>
    </RouteLink>
  );
});

ViewAllCard.displayName = "ViewAllCard";
