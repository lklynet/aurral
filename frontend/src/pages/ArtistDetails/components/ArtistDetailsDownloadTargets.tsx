import { getAlbumAddAction } from "../../../utils/albumAddAction";
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Download, Music, Pause, Play, Share } from "../../../components/icons";
import { DotLoader } from "../../../components/DotLoader";
import AddActionButton from "../../../components/AddActionButton";
import ReleaseWaitBadge from "../../../components/ReleaseWaitBadge";
import { OptionalLink } from "../../../components/RouteLink";
import TooltipButton from "../../../components/TooltipButton";
import { useActiveDownloads } from "../../../hooks/useActiveDownloads";
import { useShareAction } from "../../../hooks/useShareAction";
import { useReleaseGroupTracks } from "../../../hooks/useReleaseGroupTracks.ts";
import { getReleaseGroupLink } from "../../../utils/searchNavigation";
import {
  buildPick,
  buildAlbumHeaderMeta,
  sumTrackDurationMs,
  getReleaseGroupCoverUrl,
  mergeReleaseDetails,
} from "../utils";
import { useReleasePreviewQueue } from "../../album/releaseTracks.tsx";
import { releaseGroupDetailsQueryOptions } from "../../../queryOptions.ts";
import type { ArtistDetailsLibrary } from "../hooks/useArtistDetailsLibrary.ts";
import type { ArtistDetails } from "../hooks/useArtistDetails.ts";
import { ReleaseCoverImage } from "../../../components/ReleaseCoverImage";
import type { PlaybackSource } from "../../../hooks/useAlbumTrackListToolbar.ts";
import type { ReleaseGroup } from "../utils";

type ArtistDetailsDownloadTargetsProps = {
  releaseGroups?: ReleaseGroup[];
  getAlbumStatus: ArtistDetailsLibrary["getAlbumStatus"];
  artist: ArtistDetails | null;
  artistCoverImage: string | null | undefined;
  canAddAlbum: boolean;
  requestingAlbum: string | null;
  handleRequestAlbum: ArtistDetailsLibrary["handleRequestAlbum"];
  artistName?: string;
  playbackSource?: PlaybackSource | null;
};

const DOWNLOAD_TARGETS_DEFAULTS = {
  releaseGroups: [] as ArtistDetailsDownloadTargetsProps["releaseGroups"],
  artistName: "",
  playbackSource: null as PlaybackSource | null,
};

function FeaturedPickDownloadAction({
  albumStatus,
  canAddAlbum,
  releaseGroupId,
  releaseDate,
  albumBusy,
  onDownload,
}: {
  albumStatus: ReturnType<ArtistDetailsLibrary["getAlbumStatus"]>;
  canAddAlbum: boolean;
  releaseGroupId: string;
  releaseDate?: string | null;
  albumBusy: boolean;
  onDownload: () => void;
}) {
  if (albumStatus?.status === "waiting") {
    return <ReleaseWaitBadge releaseDate={releaseDate} />;
  }
  if (!canAddAlbum || !releaseGroupId) return null;
  return (
    <AddActionButton
      {...getAlbumAddAction({ releaseDate })}
      className="btn-primary"
      onAdd={onDownload}
      isLoading={albumBusy}
      loadingLabel="Downloading"
      disabled={albumBusy}
    >
      {albumBusy ? <DotLoader size="sm" label={null} /> : <Download aria-hidden="true" />}
      {albumBusy ? "Downloading" : "Download"}
    </AddActionButton>
  );
}

function FeaturedPickCard({
  title,
  titleLink,
  pickCover,
  artistCoverImage,
  meta,
  kind,
  toolbarDisabled,
  isListPlaying,
  handlePlayAll,
  albumStatus,
  canAddAlbum,
  releaseGroupId,
  releaseDate,
  albumBusy,
  onDownload,
  onShare,
  shareDisabled,
}: {
  title: string;
  titleLink: ReturnType<typeof getReleaseGroupLink>;
  pickCover: string | null | undefined;
  artistCoverImage: string | null | undefined;
  meta: string;
  kind: string;
  toolbarDisabled: boolean;
  isListPlaying: boolean;
  handlePlayAll: () => void;
  albumStatus: ReturnType<ArtistDetailsLibrary["getAlbumStatus"]>;
  canAddAlbum: boolean;
  releaseGroupId: string;
  releaseDate?: string | null;
  albumBusy: boolean;
  onDownload: () => void;
  onShare: () => void;
  shareDisabled: boolean;
}) {
  return (
    <section className="artist-section artist-pick" data-artwork-scope>
      <h2 className="artist-section-title">Featured</h2>
      <div className="artist-pick__head">
        <div className="artist-pick__cover" data-artwork>
          <OptionalLink
            className="artist-pick__cover-link"
            link={titleLink}
            tabIndex={-1}
            aria-hidden="true"
          >
            <ReleaseCoverImage
              src={pickCover}
              fallback={artistCoverImage}
              alt=""
              sizes="(max-width: 767px) 100vw, 17rem"
              loading="lazy"
              decoding="async"
              placeholder={
                <span className="artist-pick__placeholder" aria-hidden="true">
                  <Music />
                </span>
              }
            />
          </OptionalLink>
          {toolbarDisabled ? null : (
            <TooltipButton
              className="btn btn-primary btn-round-lg artist-pick__play"
              onClick={handlePlayAll}
              label={isListPlaying ? `Pause ${title} previews` : `Play ${title} previews`}
            >
              {isListPlaying ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
            </TooltipButton>
          )}
        </div>
        <div className="artist-pick__details">
          <h3 className="artist-pick__title">
            <OptionalLink link={titleLink}>{title}</OptionalLink>
          </h3>
          {meta ? <p className="artist-pick__meta">{meta}</p> : null}
          <p className="artist-pick__why">Most popular {kind}</p>
          <div className="artist-pick__actions">
            <FeaturedPickDownloadAction
              albumStatus={albumStatus}
              canAddAlbum={canAddAlbum}
              releaseGroupId={releaseGroupId}
              releaseDate={releaseDate}
              albumBusy={albumBusy}
              onDownload={onDownload}
            />
            <TooltipButton
              className="btn btn-ghost btn-icon-square artist-pick__share"
              onClick={onShare}
              disabled={shareDisabled}
              label="Share album"
            >
              <Share aria-hidden="true" />
            </TooltipButton>
          </div>
        </div>
      </div>
    </section>
  );
}

function buildFeaturedSharePayload({
  releaseGroupId,
  artistId,
  title,
  displayArtistName,
  tracks,
}: {
  releaseGroupId: string;
  artistId?: string;
  title: string;
  displayArtistName: string;
  tracks: ReturnType<typeof useReleaseGroupTracks>["tracks"];
}) {
  return {
    kind: "album" as const,
    albumMbid: releaseGroupId,
    artistMbid: artistId,
    title,
    artistName: displayArtistName,
    tracks: tracks.map((track) => ({
      title: track.title,
      artistName: displayArtistName,
      albumTitle: title,
      artistMbid: artistId,
      albumMbid: releaseGroupId,
      trackMbid: track.mbid,
      releaseMbid: track.releaseMbid,
      durationMs: track.length,
      trackNumber: track.trackNumber,
      discNumber: track.discNumber,
    })),
  };
}

function useFeaturedReleasePick({
  releaseGroups,
  getAlbumStatus,
  artist,
  requestedPick,
}: {
  releaseGroups: ArtistDetailsDownloadTargetsProps["releaseGroups"];
  getAlbumStatus: ArtistDetailsLibrary["getAlbumStatus"];
  artist: ArtistDetailsDownloadTargetsProps["artist"];
  requestedPick: { artistId: string | undefined; releaseGroupId: string } | null;
}) {
  const requestedReleaseGroupId =
    requestedPick && requestedPick.artistId === artist?.id ? requestedPick.releaseGroupId : null;
  const missingReleasePick = useMemo(
    () =>
      buildPick({ releaseGroups: releaseGroups ?? [], getAlbumStatus, requestedReleaseGroupId }),
    [releaseGroups, getAlbumStatus, requestedReleaseGroupId],
  );
  const releaseGroup = missingReleasePick?.releaseGroup;
  const releaseDetailsQuery = useQuery(
    releaseGroupDetailsQueryOptions(missingReleasePick?.releaseGroupId),
  );
  const release = useMemo(
    () => mergeReleaseDetails(releaseGroup, releaseDetailsQuery.data),
    [releaseGroup, releaseDetailsQuery.data],
  );
  const deezerAlbumId = releaseGroup?._deezerAlbumId
    ? String(releaseGroup._deezerAlbumId)
    : undefined;
  const { tracks } = useReleaseGroupTracks(missingReleasePick?.releaseGroupId, {
    artistMbid: artist?.id || undefined,
    deezerAlbumId,
  });
  return { missingReleasePick, releaseGroup, release, tracks };
}

function buildFeaturedPickViewModel({
  missingReleasePick,
  release,
  releaseGroup,
  tracks,
  artist,
  displayArtistName,
  pickCover,
  artistCoverImage,
  requestingAlbum,
  isAlbumDownloading,
}: {
  missingReleasePick: NonNullable<ReturnType<typeof buildPick>>;
  release: ReleaseGroup | undefined;
  releaseGroup: ReleaseGroup | undefined;
  tracks: ReturnType<typeof useReleaseGroupTracks>["tracks"];
  artist: ArtistDetailsDownloadTargetsProps["artist"];
  displayArtistName: string;
  pickCover: string | null | undefined;
  artistCoverImage: string | null | undefined;
  requestingAlbum: string | null;
  isAlbumDownloading: (id: string) => boolean;
}) {
  const releaseGroupId = missingReleasePick.releaseGroupId;
  const title = release?.title || missingReleasePick.title;
  const meta = buildAlbumHeaderMeta({
    release,
    trackCount: tracks.length,
    durationMs: sumTrackDurationMs(tracks),
  })
    .map((segment) => segment.text)
    .join(" · ");
  const titleLink = getReleaseGroupLink(releaseGroup, {
    artistMbid: artist?.id,
    artistName: displayArtistName,
    coverUrl: pickCover || artistCoverImage || "",
  });
  return {
    releaseGroupId,
    title,
    meta,
    titleLink,
    kind: (missingReleasePick.type || "release").toLowerCase(),
    albumBusy: requestingAlbum === releaseGroupId || isAlbumDownloading(releaseGroupId),
    shareDisabled: !displayArtistName || !releaseGroup?.title,
  };
}

export function ArtistDetailsDownloadTargets(rawProps: ArtistDetailsDownloadTargetsProps) {
  const {
    releaseGroups,
    getAlbumStatus,
    artist,
    artistCoverImage,
    canAddAlbum,
    requestingAlbum,
    handleRequestAlbum,
    artistName,
    playbackSource,
  } = { ...DOWNLOAD_TARGETS_DEFAULTS, ...rawProps };
  const [requestedPick, setRequestedPick] = useState<{
    artistId: string | undefined;
    releaseGroupId: string;
  } | null>(null);
  const { isAlbumDownloading } = useActiveDownloads();
  const share = useShareAction();
  const { missingReleasePick, releaseGroup, release, tracks } = useFeaturedReleasePick({
    releaseGroups,
    getAlbumStatus,
    artist,
    requestedPick,
  });

  const pickCover = getReleaseGroupCoverUrl(releaseGroup);
  const displayArtistName = artistName || artist?.name || "";

  const pickRelease = useMemo(
    () => ({
      ...release,
      id: missingReleasePick?.releaseGroupId,
      title: missingReleasePick?.title || release?.title || "",
    }),
    [missingReleasePick?.releaseGroupId, missingReleasePick?.title, release],
  );
  const {
    disabled: toolbarDisabled,
    isListPlaying,
    handlePlayAll,
  } = useReleasePreviewQueue({
    release: pickRelease,
    trackKey: "pick",
    tracks,
    artistName: displayArtistName,
    artistMbid: artist?.id,
    artwork: pickCover,
    playbackSource,
  });

  if (!missingReleasePick) return null;

  const vm = buildFeaturedPickViewModel({
    missingReleasePick,
    release,
    releaseGroup,
    tracks,
    artist,
    displayArtistName,
    pickCover,
    artistCoverImage,
    requestingAlbum,
    isAlbumDownloading,
  });

  return (
    <FeaturedPickCard
      title={vm.title}
      titleLink={vm.titleLink}
      pickCover={pickCover}
      artistCoverImage={artistCoverImage}
      meta={vm.meta}
      kind={vm.kind}
      toolbarDisabled={toolbarDisabled}
      isListPlaying={isListPlaying}
      handlePlayAll={handlePlayAll}
      albumStatus={getAlbumStatus(vm.releaseGroupId)}
      canAddAlbum={canAddAlbum}
      releaseGroupId={vm.releaseGroupId}
      releaseDate={release?.["first-release-date"]}
      albumBusy={vm.albumBusy}
      onDownload={() => {
        setRequestedPick({ artistId: artist?.id, releaseGroupId: vm.releaseGroupId });
        handleRequestAlbum(vm.releaseGroupId, vm.title);
      }}
      onShare={() =>
        share(
          buildFeaturedSharePayload({
            releaseGroupId: vm.releaseGroupId,
            artistId: artist?.id,
            title: vm.title,
            displayArtistName,
            tracks,
          }),
          vm.title,
        )
      }
      shareDisabled={vm.shareDisabled}
    />
  );
}
