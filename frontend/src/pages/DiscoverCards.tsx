import ArtworkImage from "../components/ArtworkImage";
import { memo, useState, useEffect, type ReactNode } from "react";
import { getReleaseGroupCover, getArtistCover } from "../utils/api/endpoints/artists.ts";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core.ts";

import { Music } from "../components/icons";
import ReleaseWaitBadge from "../components/ReleaseWaitBadge";
import ArtistImage from "../components/ArtistImage";
import AddActionButton from "../components/AddActionButton";
import { useActiveDownloads } from "../hooks/useActiveDownloads";
import { ArtistContextMenu } from "../components/ArtistContextMenu";
import SearchLibraryCheck from "../components/SearchLibraryCheck";
import { getReleaseNavigationTarget } from "../utils/searchNavigation";
import { getAlbumAddAction } from "../utils/albumAddAction";
import { isUnreleased } from "../../../lib/releaseDate.ts";
import { formatDate, formatRelativeTime, parseCalendarDate } from "../utils/dateTime.ts";
import { artworkHoverTint } from "../utils/artworkHoverTint.ts";
import Tooltip from "../components/Tooltip";
import RouteLink from "../components/RouteLink";
import type { DiscoverArtist } from "../utils/discoverUtils";
import type { useDiscoveryRecommendations } from "./useDiscoveryRecommendations.ts";
import type { RecentRelease, useReleaseAlbumAction } from "./useReleaseAlbumAction.ts";

export type DiscoverCardArtist = Partial<DiscoverArtist> & {
  libraryPath?: string | null;
  imageUrl?: string | null;
  metaText?: string;
  subtitle?: string;
  subtitleDetail?: string;
};

type DiscoverFeedbackHandler = ReturnType<
  typeof useDiscoveryRecommendations
>["handleDiscoveryFeedback"];
type DiscoverAlbumAction = ReturnType<typeof useReleaseAlbumAction>["onAlbumAction"];
type CardLink = { to: string; state?: unknown };

const isRequested = (album: RecentRelease) => "requested" in album && album.requested;

const formatReleaseStatus = (releaseDate: string | null | undefined) => {
  const date = parseCalendarDate(releaseDate);
  if (!date) return null;
  const today = new Date();
  const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const formattedDate = formatDate(date);
  if (date > todayStart) {
    return { text: `Releasing ${formattedDate}`, detail: formattedDate };
  }
  return { text: `Released ${formatRelativeTime(date, { unit: "day" })}`, detail: formattedDate };
};

function CardText({
  link,
  label,
  children,
}: {
  link: CardLink | null;
  label: string;
  children: ReactNode;
}) {
  if (!link) return <div className="artist-discover-card__text">{children}</div>;
  return (
    <RouteLink
      to={link.to}
      state={link.state}
      className="artist-discover-card__text card-link"
      aria-label={label}
    >
      {children}
    </RouteLink>
  );
}

type ArtistCardProps = {
  artist: DiscoverCardArtist;
  isInLibrary: boolean;
  getLibraryLink?: (artist: DiscoverCardArtist) => { to: string } | null;
  onFeedback?: DiscoverFeedbackHandler;
  feedbackUsed?: Partial<Record<"more_like_this" | "less_like_this" | "block_artist", boolean>>;
  hideLibraryCheck?: boolean;
  preview?: ReactNode;
};

function resolveArtistCardLink(
  artist: DiscoverCardArtist,
  isInLibrary: boolean,
  hasValidMbid: boolean,
  navigateTo: string | null | undefined,
): CardLink | null {
  if (artist.libraryPath) return { to: artist.libraryPath };
  if (!hasValidMbid || !navigateTo) return null;
  return {
    to: `/artist/${navigateTo}`,
    state: {
      artistName: artist.name,
      inLibrary: isInLibrary,
      artistImage: artist.image || artist.imageUrl || undefined,
    },
  };
}

const ARTIST_CARD_COMPARE_KEYS = [
  "id",
  "image",
  "imageUrl",
  "name",
  "navigateTo",
  "libraryPath",
  "subtitle",
  "subtitleDetail",
  "metaText",
] as const;

const FEEDBACK_KEYS = ["more_like_this", "less_like_this", "block_artist"] as const;

function areArtistCardPropsEqual(prev: ArtistCardProps, next: ArtistCardProps) {
  if (
    prev.preview !== next.preview ||
    prev.hideLibraryCheck !== next.hideLibraryCheck ||
    prev.isInLibrary !== next.isInLibrary ||
    prev.getLibraryLink !== next.getLibraryLink ||
    prev.onFeedback !== next.onFeedback
  ) {
    return false;
  }
  const sameArtist = ARTIST_CARD_COMPARE_KEYS.every((key) => prev.artist[key] === next.artist[key]);
  const sameFeedback = FEEDBACK_KEYS.every(
    (key) => prev.feedbackUsed?.[key] === next.feedbackUsed?.[key],
  );
  return sameArtist && sameFeedback;
}

function ArtistCardMeta({ artist }: { artist: DiscoverCardArtist }) {
  return (
    <>
      {artist.metaText ? (
        <Tooltip content={artist.metaText}>
          <p className="artist-card-meta--discover">{artist.metaText}</p>
        </Tooltip>
      ) : null}
      {artist.subtitle && (
        <Tooltip content={artist.subtitleDetail || artist.subtitle}>
          <p className="artist-card-meta--discover">{artist.subtitle}</p>
        </Tooltip>
      )}
    </>
  );
}

export const ArtistCard = memo((rawProps: ArtistCardProps) => {
  const { artist, isInLibrary, getLibraryLink, onFeedback } = rawProps;
  const feedbackUsed = rawProps.feedbackUsed ?? {};
  const hideLibraryCheck = rawProps.hideLibraryCheck ?? false;
  const navigateTo = artist.navigateTo || artist.id;
  const hasValidMbid = Boolean(navigateTo && navigateTo !== "null" && navigateTo !== "undefined");
  const link = resolveArtistCardLink(artist, isInLibrary, hasValidMbid, navigateTo);
  const canOpen = Boolean(link);
  const disabledClass = canOpen ? "" : " is-disabled";
  return (
    <div
      className={`artist-discover-card artist-discover-card--artist${disabledClass}`}
      data-artwork-scope
      data-library-menu-target
      {...artworkHoverTint}
    >
      <div className="artist-discover-card__cover" data-artwork>
        <ArtistImage
          src={artist.image || artist.imageUrl}
          mbid={artist.id}
          artistName={artist.name}
          alt={artist.name ?? undefined}
          className="artist-discover-card__image"
          enablePreviewPlayback={hasValidMbid && !rawProps.preview}
          isInLibrary={isInLibrary}
        />
        {rawProps.preview}
      </div>

      <div className="artist-discover-card__content">
        <CardText link={link} label={`Open ${artist.name}`}>
          <div className="artist-card-title-row--discover">
            <Tooltip content={artist.name}>
              <span className={`artist-card-title--discover${disabledClass}`}>{artist.name}</span>
            </Tooltip>
            {isInLibrary && !hideLibraryCheck && <SearchLibraryCheck size="discover" />}
          </div>
          <ArtistCardMeta artist={artist} />
        </CardText>
        <div className="artist-discover-card__menu">
          <ArtistContextMenu
            artist={artist}
            isInLibrary={isInLibrary}
            getLibraryLink={getLibraryLink}
            onFeedback={onFeedback}
            feedbackUsed={feedbackUsed}
          />
        </div>
      </div>
    </div>
  );
}, areArtistCardPropsEqual);

ArtistCard.displayName = "ArtistCard";

async function fetchReleaseGroupCoverUrl(album: RecentRelease) {
  if (!album.releaseGroupMbid) return null;
  try {
    const data = await getReleaseGroupCover(album.releaseGroupMbid, {
      artistName: album.artistName || "",
      albumTitle: album.albumName || "",
    });
    if (!("images" in data)) return null;
    return data.images[0]?.image ?? null;
  } catch {
    return null;
  }
}

async function fetchArtistFallbackCoverUrl(album: RecentRelease) {
  if (!album.artistMbid) return null;
  try {
    const data = await getArtistCover(album.artistMbid, album.artistName);
    const front = data.images.find((img) => img.front) ?? data.images[0];
    return front?.image ?? null;
  } catch {
    return null;
  }
}

async function fetchFallbackAlbumCoverUrl(album: RecentRelease) {
  return (await fetchReleaseGroupCoverUrl(album)) ?? (await fetchArtistFallbackCoverUrl(album));
}

function AlbumCardCoverImage({
  coverUrl,
  albumName,
  disabledClass,
}: {
  coverUrl: string | null;
  albumName: string;
  disabledClass: string;
}) {
  return (
    <div className={`artist-discover-card__cover${disabledClass}`} data-artwork>
      {coverUrl ? (
        <ArtworkImage
          src={coverUrl}
          alt={albumName}
          className="artist-discover-card__image"
          loading="lazy"
          decoding="async"
        />
      ) : (
        <div className="artist-media-placeholder--discover">
          <Music className="artist-icon-lg" />
        </div>
      )}
    </div>
  );
}

function AlbumCardActionOverlay({
  album,
  isComplete,
  awaitingRelease,
  canAddAlbum,
  downloading,
  onAlbumAction,
}: {
  album: RecentRelease;
  isComplete: boolean;
  awaitingRelease: boolean;
  canAddAlbum: boolean;
  downloading: boolean;
  onAlbumAction: DiscoverAlbumAction;
}) {
  if (isComplete) {
    return (
      <div className="artist-discover-card__action">
        <Tooltip content="In library">
          <span className="artist-release-card__status">
            <SearchLibraryCheck size="overlay" />
            <span className="sr-only">In library</span>
          </span>
        </Tooltip>
      </div>
    );
  }
  if (awaitingRelease) {
    return (
      <div className="artist-discover-card__action">
        <ReleaseWaitBadge releaseDate={album.releaseDate} />
      </div>
    );
  }
  if (!canAddAlbum || typeof onAlbumAction !== "function") return null;
  return (
    <div className="artist-discover-card__action">
      <AddActionButton
        {...getAlbumAddAction(album)}
        onAdd={() => onAlbumAction(album)}
        isLoading={downloading}
        loadingLabel="Downloading"
        disabled={downloading}
      />
    </div>
  );
}

type AlbumCardProps = {
  album: RecentRelease;
  canAddAlbum?: boolean;
  isPending?: boolean;
  onAlbumAction: DiscoverAlbumAction;
};

export const AlbumCard = memo(
  (rawProps: AlbumCardProps) => {
    const { album, onAlbumAction } = rawProps;
    const canAddAlbum = rawProps.canAddAlbum ?? false;
    const isPending = rawProps.isPending ?? false;
    const { releaseGroupMbid, artistMbid } = album;
    const { isAlbumDownloading } = useActiveDownloads();
    const downloading = isPending || isAlbumDownloading(releaseGroupMbid);
    const [fetchedCover, setFetchedCover] = useState<string | null>(null);
    const coverUrl = resolveAuthenticatedApiAssetUrl(album.coverUrl || fetchedCover) || null;

    useEffect(() => {
      if (album.coverUrl || fetchedCover) return;
      void fetchFallbackAlbumCoverUrl(album).then((image) => {
        if (image) setFetchedCover(image);
      });
    }, [album, fetchedCover]);
    const albumArtistText = album.artistName || "Unknown Artist";
    const albumRelease = formatReleaseStatus(album.releaseDate);
    const isComplete = (album.statistics.percentOfTracks || 0) > 0;
    const awaitingRelease = isRequested(album) && isUnreleased(album.releaseDate);
    const target = getReleaseNavigationTarget({
      type: "album",
      id: releaseGroupMbid,
      artistMbid,
      artistName: album.artistName,
      title: album.albumName,
      releaseDate: album.releaseDate,
      coverUrl,
    });
    const link = target ? { to: target.pathname, state: target.state } : null;
    const disabledClass = link ? "" : " is-disabled";

    return (
      <div
        className={`artist-discover-card artist-discover-card--album${disabledClass}`}
        data-artwork-scope
        {...artworkHoverTint}
      >
        <div className="artist-discover-card__cover-wrap">
          <AlbumCardCoverImage
            coverUrl={coverUrl}
            albumName={album.albumName}
            disabledClass={disabledClass}
          />
          <AlbumCardActionOverlay
            album={album}
            isComplete={isComplete}
            awaitingRelease={awaitingRelease}
            canAddAlbum={canAddAlbum}
            downloading={downloading}
            onAlbumAction={onAlbumAction}
          />
        </div>

        <div className="artist-discover-card__content">
          <CardText link={link} label={`Open ${album.albumName}`}>
            <div className="artist-card-title-row--discover">
              <Tooltip content={album.albumName}>
                <span className={`artist-card-title--discover${disabledClass}`}>
                  {album.albumName}
                </span>
              </Tooltip>
            </div>
            <Tooltip content={albumArtistText}>
              <p className="artist-card-meta--discover">{albumArtistText}</p>
            </Tooltip>
            {albumRelease && (
              <Tooltip content={albumRelease.detail}>
                <p className="artist-card-meta--discover">{albumRelease.text}</p>
              </Tooltip>
            )}
          </CardText>
        </div>
      </div>
    );
  },
  (prevProps, nextProps) => {
    return (
      prevProps.album.releaseGroupMbid === nextProps.album.releaseGroupMbid &&
      prevProps.album.albumName === nextProps.album.albumName &&
      prevProps.album.artistName === nextProps.album.artistName &&
      prevProps.album.coverUrl === nextProps.album.coverUrl &&
      prevProps.album.releaseDate === nextProps.album.releaseDate &&
      isRequested(prevProps.album) === isRequested(nextProps.album) &&
      prevProps.album.statistics.percentOfTracks === nextProps.album.statistics.percentOfTracks &&
      prevProps.canAddAlbum === nextProps.canAddAlbum &&
      prevProps.isPending === nextProps.isPending &&
      prevProps.onAlbumAction === nextProps.onAlbumAction
    );
  },
);

AlbumCard.displayName = "AlbumCard";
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
