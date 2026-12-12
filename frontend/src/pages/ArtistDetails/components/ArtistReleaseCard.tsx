import { useMemo, useState } from "react";
import { useActiveDownloads } from "../../../hooks/useActiveDownloads";
import type { ArtistDetails } from "../hooks/useArtistDetails";
import { albumPath } from "../../../../../lib/albumPath.ts";
import { AlbumCard } from "../../../components/AlbumCard";
import Tooltip from "../../../components/Tooltip";
import { useCatalogPlayback, type CatalogPlayback } from "../../../hooks/useCatalogPlayback";
import { getReleaseGroupLink } from "../../../utils/searchNavigation";
import type { ArtistDetailsLibrary } from "../hooks/useArtistDetailsLibrary";
import { buildPick, getReleaseGroupCoverUrl, getReleaseYear, isNewReleaseGroup } from "../utils";
import type { ReleaseGroup, ReleaseMetricValue } from "../utils";
import { ReleaseMetric } from "./ReleaseMetric";

type AlbumStatus = ReturnType<ArtistDetailsLibrary["getAlbumStatus"]>;

function MetaMetric({
  metric,
  separated,
}: {
  metric: ReleaseMetricValue | null;
  separated: boolean;
}) {
  if (!metric?.label) return null;
  return (
    <Tooltip content={metric.title}>
      <span className="artist-release-meta__metric">
        {separated ? <span aria-hidden="true">·</span> : null}
        <ReleaseMetric metric={metric} />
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
  featured,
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
  featured?: boolean;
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
      coverUrl={coverUrl}
      fallback={fallbackCoverUrl}
      link={link}
      row={row}
      featured={featured}
      busy={busy}
      partial={partial}
      waiting={status?.status === "waiting"}
      playbackFor={playbackFor}
      onAdd={onDownload}
      detail={detail}
    />
  );
}

export function ArtistFeaturedRelease({
  artist,
  artistName,
  fallbackCoverUrl,
  library,
  canAddAlbum,
}: {
  artist: ArtistDetails;
  artistName: string;
  fallbackCoverUrl?: string | null;
  library: ArtistDetailsLibrary;
  canAddAlbum: boolean;
}) {
  const [requestedReleaseGroupId, setRequested] = useState<string | null>(null);
  const { getAlbumStatus, requestingAlbum, handleRequestAlbum } = library;
  const { isAlbumDownloading } = useActiveDownloads();
  const playbackFor = useCatalogPlayback();
  const releaseGroups = artist["release-groups"];
  const pick = useMemo(
    () => buildPick({ releaseGroups, getAlbumStatus, requestedReleaseGroupId }),
    [releaseGroups, getAlbumStatus, requestedReleaseGroupId],
  );
  if (!pick) return null;
  const { releaseGroup, releaseGroupId, title, type } = pick;
  const download = () => {
    setRequested(releaseGroupId);
    handleRequestAlbum(releaseGroupId, title);
  };
  return (
    <section className="artist-section artist-pick">
      <h2 className="artist-section-title">Featured</h2>
      <ArtistReleaseCard
        featured
        releaseGroup={releaseGroup}
        artist={{ id: artist.id, name: artistName }}
        playbackFor={playbackFor}
        fallbackCoverUrl={fallbackCoverUrl}
        type={"Most popular " + type.toLowerCase()}
        status={getAlbumStatus(releaseGroupId)}
        busy={requestingAlbum === releaseGroupId || isAlbumDownloading(releaseGroupId)}
        onDownload={canAddAlbum ? download : null}
      />
    </section>
  );
}
