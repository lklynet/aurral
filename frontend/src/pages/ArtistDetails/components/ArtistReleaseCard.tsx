import { resolveAuthenticatedApiAssetUrl } from "../../../utils/api/core.ts";
import { albumPath } from "../../../../../lib/albumPath.ts";
import { AlbumCard } from "../../../components/AlbumCard";
import Tooltip from "../../../components/Tooltip";
import { type CatalogPlayback } from "../../../hooks/useCatalogPlayback";
import { getReleaseGroupLink } from "../../../utils/searchNavigation";
import type { ArtistDetailsLibrary } from "../hooks/useArtistDetailsLibrary";
import { getReleaseGroupCoverUrl, getReleaseYear, isNewReleaseGroup } from "../utils";
import { Headphones, Star } from "../../../components/icons";
import type { ReleaseGroup, ReleaseMetricValue } from "../utils";

type AlbumStatus = ReturnType<ArtistDetailsLibrary["getAlbumStatus"]>;

function MetaMetric({
  metric,
  separated,
}: {
  metric: ReleaseMetricValue | null;
  separated: boolean;
}) {
  if (!metric?.label) return null;
  const Icon = metric.type === "rating" ? Star : Headphones;
  return (
    <Tooltip content={metric.title}>
      <span className="artist-release-meta__metric">
        {separated ? <span aria-hidden="true">·</span> : null}
        <Icon className="artist-release-metric-icon" aria-hidden="true" />
        <span aria-hidden="true">{metric.label}</span>
        <span className="sr-only">{metric.title}</span>
      </span>
    </Tooltip>
  );
}

function ReleaseMeta({
  releaseGroup,
  credit = null,
  type,
  metric = null,
}: {
  releaseGroup: ReleaseGroup;
  credit?: string | null;
  type: string | null | undefined;
  metric?: ReleaseMetricValue | null;
}) {
  const detail = credit || type;
  const lead = isNewReleaseGroup(releaseGroup) ? (
    <span className="artist-release-new">New</span>
  ) : (
    getReleaseYear(releaseGroup)
  );
  return (
    <>
      <span className="artist-release-meta__text">
        {lead}
        {lead && detail ? (
          <span className={credit ? undefined : "artist-release-meta__type"}>
            {" · "}
            {detail}
          </span>
        ) : (
          detail
        )}
      </span>
      <MetaMetric metric={metric} separated={Boolean(lead || detail)} />
    </>
  );
}

function releaseInfo(
  releaseGroup: ReleaseGroup,
  artist: { id?: string; name: string },
  fallbackCoverUrl?: string | null,
) {
  const name = releaseGroup.title || "Untitled release";
  const coverUrl = getReleaseGroupCoverUrl(releaseGroup);
  const artistId = releaseGroup["artist-credit"]?.[0]?.artist?.id || artist.id;
  const artistName = releaseGroup["artist-credit"]?.[0]?.name || artist.name;
  const link = releaseGroup.libraryAlbumId
    ? { to: albumPath(releaseGroup.libraryAlbumId) }
    : getReleaseGroupLink(releaseGroup, {
        artistMbid: artistId,
        artistName,
        coverUrl: coverUrl || fallbackCoverUrl || "",
      });
  return { name, artistId, artistName, coverUrl, link };
}

export function ArtistReleaseCard({
  releaseGroup,
  artist,
  fallbackCoverUrl,
  credit,
  type,
  status,
  busy,
  onDownload,
  metric,
  playbackFor,
  row,
}: {
  releaseGroup: ReleaseGroup;
  artist: { id?: string; name: string };
  fallbackCoverUrl?: string | null;
  credit?: string | null;
  type?: string | null;
  status: AlbumStatus;
  busy: boolean;
  onDownload: (() => void) | null;
  metric?: ReleaseMetricValue | null;
  playbackFor: CatalogPlayback;
  row?: boolean;
}) {
  const { name, artistId, artistName, coverUrl, link } = releaseInfo(
    releaseGroup,
    artist,
    fallbackCoverUrl,
  );
  const partial = status?.partial;
  const detail =
    partial && status.trackCount ? (
      `${status.trackFileCount} of ${status.trackCount} tracks`
    ) : (
      <span className="artist-release-meta">
        <ReleaseMeta releaseGroup={releaseGroup} credit={credit} type={type} metric={metric} />
      </span>
    );
  return (
    <AlbumCard
      name={name}
      artistName={artistName}
      artistId={artistId}
      mbid={releaseGroup.id}
      libraryId={status?.libraryId || releaseGroup.libraryAlbumId}
      releaseDate={releaseGroup["first-release-date"] || releaseGroup.releaseDate}
      coverUrl={resolveAuthenticatedApiAssetUrl(status?.coverUrl) || coverUrl}
      fallback={status?.coverUrl ? coverUrl : fallbackCoverUrl}
      link={link}
      row={row}
      busy={busy}
      partial={partial}
      waiting={status?.status === "waiting"}
      playbackFor={playbackFor}
      onAdd={onDownload}
      detail={detail}
    />
  );
}
