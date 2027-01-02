import { refreshActiveDownloads } from "../../utils/api/endpoints/library";
import { AlbumFavoriteButton } from "../../components/CatalogFavoriteButton";
import type { ComponentProps, ReactNode } from "react";
import { Fragment, lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { AlertCircle, DownloadCloud, EyeOff, Share } from "../../components/icons";
import { DotLoader } from "../../components/DotLoader";
import { FriendDot } from "../../components/FriendSourceDot";
import TooltipButton from "../../components/TooltipButton";
import { formatReleaseWait, isAwaitingRelease } from "../../utils/albumStatus.ts";
import { AlbumDownloadStatus, AlbumEditionNote } from "../../components/AlbumDownloadStatus";
import ReleaseWaitBadge from "../../components/ReleaseWaitBadge";
import {
  CollectionHeader,
  CollectionPage,
  CollectionPlayButtons,
} from "../../components/CollectionHeader";
import {
  groupMenuItems,
  LibraryItemMenu,
  type LibraryMenuItem,
} from "../../components/LibraryItemMenu";
import RouteLink from "../../components/RouteLink";
import {
  SkeletonShape,
  SkeletonStatus,
  SkeletonText,
  SkeletonTrackList,
} from "../../components/Skeletons";
import Tooltip from "../../components/Tooltip";
import { FavoriteButton, TrackList, type TrackListRow } from "../../components/TrackList";
import { useAuth } from "../../contexts/AuthContext";
import { useAudioQueue } from "../../contexts/audioQueueContext";
import { useDiscoverRecent } from "../../contexts/DiscoverRecentProvider";
import "../LabelPage.css";
import { AlbumLinerNotes } from "./AlbumLinerNotes.tsx";
import { useToast } from "../../contexts/ToastContext";
import { useDocumentTitle } from "../../hooks/useDocumentTitle";
import { useAfterPaint } from "../../hooks/useAfterPaint.ts";
import {
  resolveEntityFriend,
  resolveTrackFriend,
  useConnectedFriendLibraries,
  useCopyFromFriend,
} from "../../hooks/useFriendLibraries.ts";
import { useQueueTrackActions } from "../../hooks/useQueueTrackActions";
import { useShareAction } from "../../hooks/useShareAction";
import { albumShareItem } from "../../utils/shareLink";
import { readAlbumRouteState } from "../../navigation/albumRoute.tsx";
import { queryClient } from "../../queryClient.ts";
import {
  libraryAlbumLookupQueryOptions,
  releaseGroupDetailsQueryOptions,
} from "../../queryOptions.ts";
import { asApiError } from "../../utils/api/core.ts";
import { type ReleaseGroupTrack } from "../../utils/api/endpoints/artists.ts";
import { useReleaseGroupTracks } from "../../hooks/useReleaseGroupTracks.ts";
import { formatArtistCredit } from "../../../../lib/artistCredit.ts";
import { buildAlbumAddAction, countReleaseTracks } from "../../utils/albumAddAction";
import {
  firstAvailableFile,
  nativeTitleOf,
  type LibraryAlbum,
  type LibraryArtist,
  type LibraryTrack,
} from "../../utils/libraryPageData.ts";
import { parseAlbumRef } from "../../../../lib/albumPath.ts";
import {
  buildAlbumHeaderMeta,
  mergeReleaseDetails,
  resolveAlbumTitle,
  resolveReleaseLibraryDisplay,
  type ReleaseGroup,
} from "../ArtistDetails/utils";
import { libraryViewQueryOptions } from "../../utils/libraryViewQuery.ts";
import { LIBRARY_SOURCE, useLibraryActions } from "../library/useLibraryActions.tsx";
import {
  Cover,
  formatDuration,
  isAlbumArtistCredit,
  trackDurationMs,
  type LibraryRemoval,
  useFriendLibrariesRefresh,
  useLibraryViewData,
} from "../library/libraryShared.tsx";

import { albumDiscHeadings, mergeAlbumTracks, type MergedAlbumTrack } from "./mergeAlbumTracks.ts";
import { getAlbumMonitoredState, isUnwatched } from "../../utils/monitoring.ts";
import { useReleasePreviewQueue, useReleaseTracks } from "./releaseTracks.tsx";
import { useAlbumDownload } from "./useAlbumDownload.ts";
import { useLibraryAlbumState } from "./useLibraryAlbumState.ts";
import { useReleaseCover } from "./useReleaseCover.ts";
import { useAlbumEditions } from "./useAlbumEditions.tsx";
import { AlbumGroupTabs, groupAlbumEntries, useAlbumGroups } from "./albumGroups.tsx";
import { usePluginActions } from "../../hooks/usePluginActions.ts";
import PluginContextualSections from "../../components/PluginContextualSections.tsx";
import { getApiErrorMessage } from "../../utils/api/errors.ts";
import { LibraryScanProgress } from "../library/LibraryScanProgress.tsx";
import { useLibraryRescan } from "../library/libraryRescans.ts";

const ArtworkLightbox = lazy(() => import("../../components/ArtworkLightbox.tsx"));
const StatePanel = lazy(() => import("../../components/StatePanel"));

type AlbumRef = ReturnType<typeof parseAlbumRef>;
type AlbumRouteState = ReturnType<typeof readAlbumRouteState>;
type FocusRelease = AlbumRouteState["focusReleaseGroup"];
type LibraryActions = ReturnType<typeof useLibraryActions>;
type AlbumEditions = ReturnType<typeof useAlbumEditions>;
type ReleasePreviewQueue = ReturnType<typeof useReleasePreviewQueue>;
type ReleaseRowsBuilder = ReturnType<typeof useReleaseTracks>;
type ConnectedFriendsById = ReturnType<typeof useConnectedFriendLibraries>["byId"];
type FriendInfo = ReturnType<typeof resolveEntityFriend>;
type PlaybackSource = { type: string; id: string; label: string };
type AlbumEntry = MergedAlbumTrack<LibraryTrack, ReleaseGroupTrack>;
type AlbumMetaSegment = ReturnType<typeof buildAlbumHeaderMeta>[number];
type AlbumEditionNoteData = ReturnType<AlbumEditions["note"]>;
type AlbumFailureQuery = { isError: boolean; error: unknown; isFetching: boolean };

function firstNonEmpty(...values: (string | null | undefined)[]) {
  return values.find((value): value is string => Boolean(value)) ?? "";
}

function buildFocusReleaseFields(focus: FocusRelease) {
  if (!focus) {
    return {
      "primary-type": undefined,
      "secondary-types": [] as string[],
      rating: null,
      _coverUrl: "",
      _deezerAlbumId: "",
    };
  }
  return {
    "primary-type": focus.primaryType || "Album",
    "secondary-types": Array.isArray(focus.secondaryTypes) ? focus.secondaryTypes : [],
    rating: focus.rating || null,
    _coverUrl: focus.coverUrl || "",
    _deezerAlbumId: focus.deezerAlbumId || "",
  };
}

function buildBaseRelease(
  releaseGroupMbid: string | null,
  focusRelease: FocusRelease,
  libraryAlbum: LibraryAlbum | null,
): ReleaseGroup {
  return {
    ...buildFocusReleaseFields(focusRelease),
    id: releaseGroupMbid || undefined,
    title: firstNonEmpty(focusRelease?.title, libraryAlbum?.title).trim(),
    "first-release-date": firstNonEmpty(focusRelease?.firstReleaseDate, libraryAlbum?.releaseDate),
  };
}

function findLibraryAlbum(albums: LibraryAlbum[], albumRef: AlbumRef, routeMbid: string | null) {
  if (!albumRef) return null;
  if (albumRef.kind === "library") {
    return albums.find((album) => String(album.id) === albumRef.libraryAlbumId) || null;
  }
  return (
    albums.find((album) => album.releaseGroupMbid === routeMbid || album.mbid === routeMbid) || null
  );
}

type ReleaseCredit = { name?: string; artist: { id?: string } };

function resolveCreditedArtist(
  artistCredits: readonly ReleaseCredit[] | null | undefined,
  preferredMbid: string | null | undefined,
): ReleaseCredit | null {
  if (!artistCredits?.length) return null;
  return (
    artistCredits.find((credit) => credit.artist.id === preferredMbid) ?? artistCredits[0] ?? null
  );
}

function formatAlbumDocumentTitle(title: string, artistName: string) {
  if (!title) return "Album";
  return artistName ? `${title} — ${artistName}` : title;
}

function computeEntryDurationMs(entry: AlbumEntry) {
  const fileDuration = entry.libraryTrack
    ? Number(firstAvailableFile(entry.libraryTrack)?.durationMs)
    : 0;
  if (fileDuration) return fileDuration;
  const releaseDuration = Number(entry.releaseTrack?.length);
  if (releaseDuration) return releaseDuration;
  return entry.libraryTrack ? Number(trackDurationMs(entry.libraryTrack)) || 0 : 0;
}

function resolveLibraryTrackSubtitle(params: {
  hasFile: boolean;
  entry: AlbumEntry;
  track: LibraryTrack;
  libraryArtist: LibraryArtist | null;
  rowSubtitle: TrackListRow["subtitle"];
  creditFor: (track: ReleaseGroupTrack) => string | null;
}) {
  if (!params.hasFile && params.entry.releaseTrack?.credits?.length) {
    return params.creditFor(params.entry.releaseTrack);
  }
  return isAlbumArtistCredit(params.track, params.libraryArtist) ? null : params.rowSubtitle;
}

function buildLibraryRowMenu(
  rowMenu: TrackListRow["menu"],
  previewQueueItems: LibraryMenuItem[],
): TrackListRow["menu"] | undefined {
  if (!previewQueueItems.length || !rowMenu) return undefined;
  const existing = rowMenu.items || [];
  return {
    ...rowMenu,
    items: groupMenuItems(previewQueueItems, existing),
  };
}

function resolveLibraryTrackTime(
  hasFile: boolean,
  rowTime: TrackListRow["time"],
  track: LibraryTrack,
  releaseTrack: ReleaseGroupTrack | null,
) {
  if (hasFile) return rowTime;
  return formatDuration(trackDurationMs(track)) || formatDuration(releaseTrack?.length) || "—";
}

function resolveLibraryRowPreview(params: {
  hasFile: boolean;
  releaseTrack: ReleaseGroupTrack | null;
  releaseIndex: number;
  preview: ReleasePreviewQueue;
  getQueueItems: ReturnType<typeof useQueueTrackActions>;
  playbackSource: PlaybackSource;
}) {
  if (params.hasFile || !params.releaseTrack) {
    return { previewPlayback: null, previewQueueItems: [] as LibraryMenuItem[] };
  }
  const previewPlayback = params.preview.previewPlayback(params.releaseTrack, params.releaseIndex);
  const previewQueueItems = previewPlayback.onPlay
    ? params.getQueueItems(
        params.preview.normalizeTrack(params.releaseTrack, params.releaseIndex),
        { source: params.playbackSource },
      )
    : [];
  return { previewPlayback, previewQueueItems };
}

function shouldHideTrackFriendDot(
  track: LibraryTrack,
  libraryAlbumId: LibraryAlbum["id"] | null,
  albumFriend: FriendInfo,
  connectedFriendsById: ConnectedFriendsById,
) {
  if (!albumFriend) return false;
  const trackFriend = resolveTrackFriend(track, libraryAlbumId, connectedFriendsById);
  return Boolean(trackFriend && albumFriend.id === trackFriend.id);
}

function resolveLibraryRowOverrideTitle(
  previewRelease: string | undefined,
  tracksPlaceholder: boolean,
  releaseTrack: ReleaseGroupTrack | null,
) {
  if (!previewRelease || tracksPlaceholder || !releaseTrack?.title) return null;
  return { title: releaseTrack.title, nativeTitle: releaseTrack.nativeTitle };
}

function buildLibraryAlbumRow(params: {
  track: LibraryTrack;
  entry: AlbumEntry;
  section: ReactNode;
  popular: boolean;
  libraryAlbum: LibraryAlbum | null;
  libraryArtist: LibraryArtist | null;
  albumTracks: LibraryTrack[];
  albumFriend: FriendInfo;
  connectedFriendsById: ConnectedFriendsById;
  actions: LibraryActions;
  preview: ReleasePreviewQueue;
  getQueueItems: ReturnType<typeof useQueueTrackActions>;
  playbackSource: PlaybackSource;
  previewRelease: string | undefined;
  tracksPlaceholder: boolean;
  splitEditions: boolean;
  creditFor: (track: ReleaseGroupTrack) => string | null;
}): TrackListRow {
  const { track, entry } = params;
  const hideFriendDot = shouldHideTrackFriendDot(
    track,
    params.libraryAlbum?.id ?? null,
    params.albumFriend,
    params.connectedFriendsById,
  );
  const row = params.actions.buildLibraryTrackRow(
    track,
    params.albumTracks.indexOf(track),
    params.albumTracks,
    undefined,
    { hideFriendDot, album: params.libraryAlbum },
  );
  const hasFile = Boolean(firstAvailableFile(track));
  const releaseTrack = entry.releaseTrack;
  const { previewPlayback, previewQueueItems } = resolveLibraryRowPreview({
    hasFile,
    releaseTrack,
    releaseIndex: entry.releaseIndex,
    preview: params.preview,
    getQueueItems: params.getQueueItems,
    playbackSource: params.playbackSource,
  });
  const nextMenu = buildLibraryRowMenu(row.menu, previewQueueItems);
  const overrideTitle = resolveLibraryRowOverrideTitle(
    params.previewRelease,
    params.tracksPlaceholder,
    releaseTrack,
  );

  return {
    ...row,
    badge: getAlbumMonitoredState(params.libraryAlbum) ? row.badge : null,
    ...(hasFile && params.preview.hasPreviews && params.preview.libraryPlayback(track)),
    ...overrideTitle,
    section: params.section,
    popular: params.popular,
    key: entry.key,
    number: releaseTrack || !params.splitEditions ? entry.number : null,
    subtitle: resolveLibraryTrackSubtitle({
      hasFile,
      entry,
      track,
      libraryArtist: params.libraryArtist,
      rowSubtitle: row.subtitle,
      creditFor: params.creditFor,
    }),
    time: resolveLibraryTrackTime(hasFile, row.time, track, releaseTrack),
    timeMissing: false,
    ...previewPlayback,
    ...(nextMenu && { menu: nextMenu }),
  };
}

function buildAlbumTrackRow(params: {
  entry: AlbumEntry;
  section: ReactNode;
  libraryAlbum: LibraryAlbum | null;
  libraryArtist: LibraryArtist | null;
  albumTracks: LibraryTrack[];
  albumFriend: FriendInfo;
  connectedFriendsById: ConnectedFriendsById;
  actions: LibraryActions;
  preview: ReleasePreviewQueue;
  releaseRows: ReleaseRowsBuilder;
  getQueueItems: ReturnType<typeof useQueueTrackActions>;
  playbackSource: PlaybackSource;
  previewRelease: string | undefined;
  tracksPlaceholder: boolean;
  splitEditions: boolean;
  creditFor: (track: ReleaseGroupTrack) => string | null;
}): TrackListRow {
  const { entry, section } = params;
  const popular = entry.releaseTrack?.popular ?? false;
  if (entry.libraryTrack) {
    return buildLibraryAlbumRow({ ...params, track: entry.libraryTrack, popular });
  }
  if (!entry.releaseTrack) {
    return { key: entry.key, number: entry.number, title: "Unknown Track", time: "—" };
  }
  return {
    ...params.releaseRows.buildReleaseTrackRow(entry.releaseTrack, entry.releaseIndex, {
      key: entry.key,
      number: entry.number,
    }),
    section,
    popular,
  };
}

function findHighlightKey(entries: AlbumEntry[], trackParam: string) {
  if (!trackParam) return null;
  const match = entries.find((entry) =>
    [
      entry.key,
      entry.libraryTrack?.mbid,
      entry.releaseTrack?.mbid,
      entry.releaseTrack?.id,
    ].includes(trackParam),
  );
  return match?.key ?? null;
}

function resolveAvailableCount(
  libraryAlbum: LibraryAlbum | null,
  libraryFileCount: number,
  libraryInfo: { trackFileCount?: number | null } | null,
) {
  if (libraryAlbum) return libraryFileCount;
  if (libraryInfo) return Number(libraryInfo.trackFileCount || 0);
  return null;
}

function resolveArtistLinkTarget(params: {
  libraryArtistPath: string | null;
  libraryContext: boolean;
  discoverArtistPath: string | null;
  discoverArtistLinkState: unknown;
}) {
  if (params.libraryArtistPath && (params.libraryContext || !params.discoverArtistPath)) {
    return { to: params.libraryArtistPath };
  }
  if (params.discoverArtistPath) {
    return { to: params.discoverArtistPath, state: params.discoverArtistLinkState };
  }
  return null;
}

function resolveArtistSubtitle(params: {
  libraryArtist: LibraryArtist | null;
  libraryContext: boolean;
  artistMbid: string | null;
  artistName: string;
  headerPending: boolean;
  locationState: AlbumRouteState;
  actions: LibraryActions;
}) {
  const discoverArtistPath = params.artistMbid
    ? `/artist/${encodeURIComponent(params.artistMbid)}`
    : null;
  const discoverArtistLinkState = params.libraryArtist
    ? params.actions.discoverArtistState(params.libraryArtist)
    : {
        artistName: params.artistName,
        inLibrary: params.locationState.inLibrary,
        libraryArtist: params.locationState.libraryArtist,
      };
  const libraryArtistPath = params.libraryArtist
    ? params.actions.libraryArtistPath(params.libraryArtist)
    : null;
  const artistLink = resolveArtistLinkTarget({
    libraryArtistPath,
    libraryContext: params.libraryContext,
    discoverArtistPath,
    discoverArtistLinkState,
  });
  const artistLabel =
    params.artistName || (params.headerPending ? <SkeletonText width="7em" /> : "Unknown Artist");

  if (!artistLink) return <p>{artistLabel}</p>;
  return (
    <RouteLink {...artistLink} className="native-library-detail__artist">
      {artistLabel}
    </RouteLink>
  );
}

function buildAlbumMenuItems(params: {
  libraryAlbum: LibraryAlbum | null;
  libraryArtist: LibraryArtist | null;
  albumPlayable: boolean;
  albumMonitoringMenuItem: LibraryMenuItem | null;
  loadAlbumDetail: () => Promise<{ tracks: LibraryTrack[]; lookup: null }>;
  actions: LibraryActions;
  getQueueItems: ReturnType<typeof useQueueTrackActions>;
  preview: ReleasePreviewQueue;
  playbackSource: PlaybackSource;
  share: ReturnType<typeof useShareAction>;
  releaseGroupMbid: string | null;
  artistMbid: string | null;
  title: string;
  artistName: string;
  releaseTracks: ReleaseGroupTrack[];
  addToPlaylistItem: LibraryMenuItem | null;
  pluginItems: LibraryMenuItem[];
}): LibraryMenuItem[] {
  if (params.libraryAlbum) {
    return params.actions.albumMenuItems(params.libraryAlbum, params.libraryArtist, {
      queueItems: params.actions.collectionQueueItems(
        params.loadAlbumDetail,
        !params.albumPlayable,
        {
          seed: { albumIds: [String(params.libraryAlbum.id)] },
          label: params.libraryAlbum.title || "Album",
        },
      ),
      addToPlaylistItem: params.actions.albumAddToPlaylistItem(
        params.libraryAlbum,
        params.loadAlbumDetail,
      ),
      monitoringItem: params.albumMonitoringMenuItem,
    });
  }
  return [
    ...params.getQueueItems(params.preview.getQueueTracks(), { source: params.playbackSource }),
    ...(params.addToPlaylistItem ? [params.addToPlaylistItem] : []),
    {
      id: "share",
      label: "Share",
      icon: Share,
      disabled: !params.artistName || !params.title,
      onSelect: () =>
        params.share(
          albumShareItem(
            {
              albumMbid: params.releaseGroupMbid,
              artistMbid: params.artistMbid,
              title: params.title,
              artistName: params.artistName,
            },
            params.releaseTracks,
          ),
          params.title,
        ),
    },
    ...params.pluginItems,
  ];
}

function resolveAlbumFailure(params: {
  albumRef: AlbumRef;
  libraryLoading: boolean;
  libraryAlbum: LibraryAlbum | null;
  libraryQuery: AlbumFailureQuery;
  releaseDetailsQuery: AlbumFailureQuery;
}): AlbumFailureQuery | null {
  if (!params.albumRef || params.libraryLoading || params.libraryAlbum) return null;
  if (params.albumRef.kind === "library") return params.libraryQuery;
  return params.releaseDetailsQuery;
}

function shouldRenderAlbumError(
  albumRef: AlbumRef,
  failed: AlbumFailureQuery | null,
  title: string,
  tracksError: unknown,
) {
  if (!albumRef) return true;
  if (!failed) return false;
  if (albumRef.kind === "library") return true;
  return failed.isError && (!title || Boolean(tracksError));
}

function getAlbumErrorMessage(
  albumRef: AlbumRef,
  notFound: boolean,
  failed: AlbumFailureQuery | null,
) {
  if (!albumRef) return "This album link is not valid.";
  if (notFound) {
    return albumRef.kind === "library"
      ? "This item is no longer in the Library."
      : "This album doesn’t exist on MusicBrainz.";
  }
  return getApiErrorMessage(failed?.error, "The server didn’t respond. Try again in a moment.");
}

function AlbumErrorState({
  albumRef,
  failed,
}: {
  albumRef: AlbumRef;
  failed: AlbumFailureQuery | null;
}) {
  const status = asApiError(failed?.error)?.response?.status;
  const notFound = !failed?.isError || status === 404 || status === 400;
  const retry = () =>
    void queryClient.refetchQueries({
      type: "active",
      predicate: (query) => query.state.status === "error",
    });

  return (
    <Suspense fallback={null}>
      <StatePanel
        role="alert"
        icon={<AlertCircle />}
        heading="h1"
        title={notFound ? "Not found" : "Couldn’t load this album"}
        message={getAlbumErrorMessage(albumRef, notFound, failed)}
        onRetry={notFound ? undefined : retry}
        retrying={failed?.isFetching}
      />
    </Suspense>
  );
}

function AlbumHeaderMeta({
  headerPending,
  albumFriend,
  meta,
  editionSelect,
  unmonitored,
}: {
  headerPending: boolean;
  albumFriend: FriendInfo;
  meta: AlbumMetaSegment[];
  editionSelect: ReactNode;
  unmonitored: boolean;
}) {
  if (headerPending) return <SkeletonText width="11em" />;
  return (
    <>
      {albumFriend ? (
        <span className="native-library-detail__meta-item friend-header-source">
          <FriendDot colorSlot={albumFriend.colorSlot} />
          <span>From @{albumFriend.handle}</span>
        </span>
      ) : null}
      {meta.map((segment, index) => (
        <Fragment key={segment.edition ? "edition" : segment.text}>
          {index || albumFriend ? " · " : null}
          <span className="native-library-detail__meta-item">
            {segment.edition ? editionSelect : segment.text}
            {segment.partial && <span className="sr-only"> available</span>}
            {unmonitored && index === meta.length - 1 ? (
              <>
                {" · "}
                <AlbumUnmonitoredIcon />
              </>
            ) : null}
          </span>
        </Fragment>
      ))}
      {meta.length === 0 && unmonitored ? <AlbumUnmonitoredIcon /> : null}
    </>
  );
}

function AlbumLabelFooter({ rel }: { rel: ReturnType<typeof useAlbumReleaseData> }) {
  const visible = (
    rel.editions.viewing?.labels ??
    rel.releaseDetailsQuery.data?.labels ??
    []
  ).filter((label) => label.name);
  if (visible.length === 0) return null;
  return (
    <footer className="album-label-footer">
      {visible.map((label, index) => (
        <Fragment key={label.id ?? `${label.name}-${index}`}>
          {index > 0 ? <span className="album-label-footer__sep">, </span> : null}
          {label.id ? (
            <RouteLink to={`/label/${label.id}`} className="album-label-footer__link">
              {label.name}
            </RouteLink>
          ) : (
            <span>{label.name}</span>
          )}
          {label.catalogNumber ? (
            <span className="album-label-footer__catno"> · {label.catalogNumber}</span>
          ) : null}
        </Fragment>
      ))}
    </footer>
  );
}

function AlbumHeaderStatus({
  rescan,
  showStatus,
  libraryAlbum,
  libraryArtist,
  canManage,
  editionNote,
  awaitingRelease,
  awaitingReleaseDate,
  onChanged,
  onSettled,
}: {
  rescan: ReturnType<typeof useLibraryRescan>;
  showStatus: boolean;
  libraryAlbum: LibraryAlbum | null;
  libraryArtist: LibraryArtist | null;
  canManage: boolean;
  editionNote: AlbumEditionNoteData;
  awaitingRelease: boolean;
  awaitingReleaseDate: string | null | undefined;
  onChanged: () => void;
  onSettled: () => Promise<void>;
}) {
  if (rescan) return <LibraryScanProgress status={rescan.status} subject={rescan.label} />;
  if (showStatus && libraryAlbum) {
    return (
      <AlbumDownloadStatus
        key={libraryAlbum.id}
        album={libraryAlbum}
        artist={libraryArtist}
        canManage={canManage}
        edition={editionNote}
        onChanged={onChanged}
        onSettled={onSettled}
      />
    );
  }
  if (editionNote) return <AlbumEditionNote edition={editionNote} />;
  if (awaitingRelease) {
    return (
      <div className="native-library-album-status" data-tone="scheduled">
        <p className="native-library-album-status__label">
          {formatReleaseWait(awaitingReleaseDate)}
        </p>
      </div>
    );
  }
  return null;
}

function buildAlbumPlayButtonProps(params: {
  albumPlayable: boolean;
  title: string;
  albumIsCurrent: boolean;
  isShuffleEnabled: boolean;
  libraryResolving: boolean;
  albumTracks: LibraryTrack[];
  actions: LibraryActions;
  preview: ReleasePreviewQueue;
}) {
  if (params.albumPlayable) {
    if (params.preview.hasPreviews)
      return {
        label: params.title || "album",
        isPlaying: params.preview.isListPlaying,
        isShuffleEnabled: params.preview.isShuffleEnabled,
        firstTrack: params.preview.firstTrack,
        onPlay: params.preview.handlePlayAll,
        onShuffle: params.preview.handleShufflePlay,
      };
    return {
      label: params.title || "album",
      isPlaying: params.albumIsCurrent && params.actions.isRunning,
      isShuffleEnabled: params.albumIsCurrent && params.isShuffleEnabled,
      onPlay: () =>
        params.albumIsCurrent
          ? params.actions.togglePlayPause()
          : params.actions.playTracks(params.albumTracks),
      onShuffle: () => params.actions.playTracks(params.albumTracks, null, true),
    };
  }
  return {
    label: params.title || "Release",
    previewOnly: !params.libraryResolving,
    disabled: params.libraryResolving || params.preview.disabled,
    isPlaying: params.preview.isListPlaying,
    firstTrack: params.preview.firstTrack,
    onPlay: params.preview.handlePlayAll,
  };
}

function AlbumCopyFromFriendButton({
  libraryAlbum,
  albumCopyFriend,
  canAddTracks,
  title,
  albumCopyBusy,
  copyFromFriend,
}: {
  libraryAlbum: LibraryAlbum | null;
  albumCopyFriend: FriendInfo;
  canAddTracks: boolean;
  title: string;
  albumCopyBusy: boolean;
  copyFromFriend: ReturnType<typeof useCopyFromFriend>["copyFromFriend"];
}) {
  if (!libraryAlbum || !albumCopyFriend || !canAddTracks) return null;
  const label = title || "album";
  return (
    <TooltipButton
      className="btn btn-ghost btn-icon friend-copy-btn"
      data-slot={albumCopyFriend.colorSlot}
      label={`Copy from @${albumCopyFriend.handle}`}
      aria-label={`Copy ${label} from @${albumCopyFriend.handle}`}
      disabled={albumCopyBusy}
      onClick={() =>
        void copyFromFriend({
          albumId: libraryAlbum.id,
          friendLibraryId: albumCopyFriend.id,
          label,
        })
      }
    >
      {albumCopyBusy ? <DotLoader size="sm" label={null} /> : <DownloadCloud aria-hidden="true" />}
    </TooltipButton>
  );
}

function AlbumHeaderActions({
  title,
  releaseGroupMbid,
  artistName,
  artistMbid,
  libraryAlbum,
  albumTracks,
  albumPlayable,
  albumIsCurrent,
  isShuffleEnabled,
  libraryResolving,
  preview,
  actions,
  albumCopyFriend,
  albumCopyBusy,
  copyFromFriend,
  awaitingRelease,
  awaitingReleaseDate,
  showDownload,
  albumAddAction,
  downloadAlbum,
  downloadBusy,
  showLibraryPill,
  libraryDisplayLabel,
  menuItems,
}: {
  title: string;
  releaseGroupMbid: string | null;
  artistName: string;
  artistMbid: string | null;
  libraryAlbum: LibraryAlbum | null;
  albumTracks: LibraryTrack[];
  albumPlayable: boolean;
  albumIsCurrent: boolean;
  isShuffleEnabled: boolean;
  libraryResolving: boolean;
  preview: ReleasePreviewQueue;
  actions: LibraryActions;
  albumCopyFriend: FriendInfo;
  albumCopyBusy: boolean;
  copyFromFriend: ReturnType<typeof useCopyFromFriend>["copyFromFriend"];
  awaitingRelease: boolean;
  awaitingReleaseDate: string | null | undefined;
  showDownload: boolean;
  albumAddAction: ReturnType<typeof buildAlbumAddAction>;
  downloadAlbum: () => Promise<void>;
  downloadBusy: boolean;
  showLibraryPill: boolean;
  libraryDisplayLabel: string | null;
  menuItems: LibraryMenuItem[];
}) {
  const playProps = buildAlbumPlayButtonProps({
    albumPlayable,
    title,
    albumIsCurrent,
    isShuffleEnabled,
    libraryResolving,
    albumTracks,
    actions,
    preview,
  });

  return (
    <>
      <CollectionPlayButtons {...playProps} />
      {libraryAlbum ? (
        <FavoriteButton label={title || "album"} {...actions.favoriteFor("album", libraryAlbum)} />
      ) : (
        <AlbumFavoriteButton
          id={releaseGroupMbid}
          name={title}
          artistId={artistMbid}
          artistName={artistName}
        />
      )}
      <AlbumCopyFromFriendButton
        libraryAlbum={libraryAlbum}
        albumCopyFriend={albumCopyFriend}
        canAddTracks={actions.canAddTracks}
        title={title}
        albumCopyBusy={albumCopyBusy}
        copyFromFriend={copyFromFriend}
      />
      <AlbumDownloadTrigger
        awaitingRelease={awaitingRelease}
        awaitingReleaseDate={awaitingReleaseDate}
        showDownload={showDownload}
        albumAddAction={albumAddAction}
        downloadAlbum={downloadAlbum}
        downloadBusy={downloadBusy}
      />
      {showLibraryPill && libraryDisplayLabel ? (
        <Tooltip content={libraryDisplayLabel}>
          <span className="release-page__library-status">
            <span>{libraryDisplayLabel}</span>
          </span>
        </Tooltip>
      ) : null}
      <LibraryItemMenu
        label={title || "Album"}
        onMenuOpen={actions.loadStaticPlaylists}
        items={menuItems}
      />
    </>
  );
}

function AlbumDownloadTrigger({
  awaitingRelease,
  awaitingReleaseDate,
  showDownload,
  albumAddAction,
  downloadAlbum,
  downloadBusy,
}: {
  awaitingRelease: boolean;
  awaitingReleaseDate: string | null | undefined;
  showDownload: boolean;
  albumAddAction: ReturnType<typeof buildAlbumAddAction>;
  downloadAlbum: () => Promise<void>;
  downloadBusy: boolean;
}) {
  if (awaitingRelease) return <ReleaseWaitBadge releaseDate={awaitingReleaseDate} />;
  if (!showDownload) return null;
  return (
    <TooltipButton
      label={downloadBusy ? "Downloading" : albumAddAction.label}
      className="btn btn-add-action"
      disabled={downloadBusy}
      onClick={(event) => {
        event.stopPropagation();
        void downloadAlbum();
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") event.stopPropagation();
      }}
    >
      <span className="btn-add-action__icon">
        {downloadBusy ? (
          <DotLoader size="sm" label={null} />
        ) : (
          <albumAddAction.icon aria-hidden="true" />
        )}
      </span>
    </TooltipButton>
  );
}

function AlbumTracksSection({
  rows,
  title,
  highlightKey,
  loading,
  selectionMenu,
}: {
  rows: TrackListRow[];
  title: string;
  highlightKey: string | null;
  loading: boolean;
  selectionMenu: ComponentProps<typeof TrackList>["selectionMenu"];
}) {
  if (rows.length) {
    return (
      <TrackList
        label={`${title || "Album"} tracks`}
        rows={rows}
        variant="release"
        highlightKey={highlightKey}
        selectionMenu={selectionMenu}
      />
    );
  }
  if (loading) {
    return (
      <SkeletonStatus label="Loading tracks">
        <SkeletonTrackList count={12} variant="release" />
      </SkeletonStatus>
    );
  }
  return (
    <div className="native-library-state">
      <span>No tracks available</span>
    </div>
  );
}

function hasCompleteLibraryTracks(page: unknown) {
  return Boolean(page && typeof page === "object" && "hasMore" in page && page.hasMore === false);
}

function resolveLookupLibraryInfo<T extends { inLibrary?: boolean }>(
  lookupData: Record<string, T> | undefined,
  routeMbid: string | null,
  libraryAlbum: LibraryAlbum | null,
) {
  if (libraryAlbum || !routeMbid) return null;
  const entry = lookupData?.[routeMbid];
  return entry?.inLibrary ? entry : null;
}

function useAlbumLibraryContext(
  routeRef: string | undefined,
  forcePreview: boolean,
  previewQuery: string,
) {
  const navigate = useNavigate();
  const albumRef = parseAlbumRef(routeRef);
  const routeReleaseGroupMbid = albumRef?.kind === "release" ? albumRef.releaseGroupMbid : null;
  const canQueryLibrary = Boolean(albumRef) && !forcePreview;

  const libraryQueryOptions = useMemo(
    () => libraryViewQueryOptions({ preview: forcePreview, albumId: routeRef || "none" }),
    [forcePreview, routeRef],
  );
  const libraryQuery = useQuery({ ...libraryQueryOptions, enabled: canQueryLibrary });
  const queryData = libraryQuery.data;
  const { isPreviewLibrary, library, favoriteIds } = useLibraryViewData(queryData, forcePreview);
  const libraryLoading = canQueryLibrary && libraryQuery.isPending;
  const libraryAlbum = findLibraryAlbum(library.albums, albumRef, routeReleaseGroupMbid);

  const albumLookupQuery = useQuery({
    ...libraryAlbumLookupQueryOptions(routeReleaseGroupMbid),
    enabled: Boolean(routeReleaseGroupMbid) && !libraryLoading && !libraryAlbum,
  });
  const libraryInfo = resolveLookupLibraryInfo(
    albumLookupQuery.data,
    routeReleaseGroupMbid,
    libraryAlbum,
  );

  const handleLibraryEntityRemoved = useCallback(
    (removal: LibraryRemoval) => {
      if (removal.kind === "album" && String(removal.entity.id) === String(libraryAlbum?.id)) {
        navigate("/library/albums" + previewQuery);
      }
    },
    [libraryAlbum?.id, navigate, previewQuery],
  );

  const actions = useLibraryActions({
    libraryQueryKey: libraryQueryOptions.queryKey,
    library,
    favoriteIds,
    isPreviewLibrary,
    forcePreview,
    onRemoved: handleLibraryEntityRemoved,
  });
  const libraryArtist = libraryAlbum ? actions.getArtistForAlbum(libraryAlbum) || null : null;
  const albumState = useLibraryAlbumState({
    libraryAlbum,
    actions,
    isPreviewLibrary,
    tracksLoaded: hasCompleteLibraryTracks(queryData?.page),
  });

  return {
    albumRef,
    routeReleaseGroupMbid,
    libraryQueryOptions,
    libraryQuery,
    isPreviewLibrary,
    libraryLoading,
    libraryAlbum,
    albumLookupQuery,
    libraryInfo,
    actions,
    libraryArtist,
    albumState,
  };
}

function resolveAlbumArtistIdentity(params: {
  locationState: AlbumRouteState;
  libraryArtist: LibraryArtist | null;
  libraryAlbum: LibraryAlbum | null;
  routeSeed: AlbumRouteState["seed"] | null;
  creditedArtist: ReleaseCredit | null;
}) {
  const artistMbid =
    firstNonEmpty(
      params.locationState.artistMbid,
      params.libraryArtist?.mbid,
      params.creditedArtist?.artist.id,
    ) || null;
  const artistName = firstNonEmpty(
    params.libraryArtist?.name,
    params.locationState.artistName,
    params.creditedArtist?.name,
    params.routeSeed?.artistName,
    params.libraryAlbum?.albumArtist,
  );
  return { artistMbid, artistName };
}

function optionalStringId(value: string | number | null | undefined) {
  return value ? String(value) : undefined;
}

function useAlbumReleaseData(params: {
  libraryAlbum: LibraryAlbum | null;
  libraryArtist: LibraryArtist | null;
  libraryLoading: boolean;
  routeReleaseGroupMbid: string | null;
  locationState: AlbumRouteState;
  afterPaint: boolean;
  canAddAlbum: boolean;
  libraryQueryKey: readonly unknown[];
  reloadLibraryAlbumTracks: () => Promise<void>;
}) {
  const releaseGroupMbid = params.libraryAlbum
    ? params.libraryAlbum.releaseGroupMbid || null
    : params.routeReleaseGroupMbid;
  const routeSeed = params.locationState.seed ?? null;
  const focusRelease = params.locationState.focusReleaseGroup;
  const baseRelease = useMemo<ReleaseGroup>(
    () => buildBaseRelease(releaseGroupMbid, focusRelease, params.libraryAlbum),
    [focusRelease, params.libraryAlbum, releaseGroupMbid],
  );
  const releaseDetailsQuery = useQuery(releaseGroupDetailsQueryOptions(releaseGroupMbid));
  const release = useMemo(
    () => mergeReleaseDetails(baseRelease, releaseDetailsQuery.data),
    [baseRelease, releaseDetailsQuery.data],
  );
  const creditedArtist = resolveCreditedArtist(
    releaseDetailsQuery.data?.["artist-credit"],
    params.locationState.artistMbid,
  );
  const { artistMbid, artistName } = resolveAlbumArtistIdentity({
    locationState: params.locationState,
    libraryArtist: params.libraryArtist,
    libraryAlbum: params.libraryAlbum,
    routeSeed,
    creditedArtist,
  });
  const editions = useAlbumEditions({
    releaseGroupMbid,
    libraryAlbumId: params.libraryAlbum?.id ?? null,
    enabled: params.afterPaint && !params.libraryLoading,
    canChoose: params.canAddAlbum,
    onChosen: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: params.libraryQueryKey }),
        params.reloadLibraryAlbumTracks(),
      ]),
  });
  const tracksQuery = useReleaseGroupTracks(releaseGroupMbid, {
    artistMbid: optionalStringId(params.locationState.artistMbid),
    deezerAlbumId: optionalStringId(focusRelease?.deezerAlbumId),
    release: editions.previewRelease,
  });
  const title = resolveAlbumTitle({
    previewRelease: editions.previewRelease,
    releaseTitle: release.title,
    libraryTitle: params.libraryAlbum?.title,
    seedTitle: routeSeed?.title,
  });

  return {
    releaseGroupMbid,
    routeSeed,
    releaseDetailsQuery,
    release,
    artistMbid,
    artistName,
    editions,
    tracksQuery,
    title,
  };
}

function useAlbumFriendContext(
  isPreviewLibrary: boolean,
  libraryAlbum: LibraryAlbum | null,
  albumTracks: LibraryTrack[],
) {
  const { byId: connectedFriendsById } = useConnectedFriendLibraries(!isPreviewLibrary);
  const { busyKey: friendCopyBusyKey, copyFromFriend } = useCopyFromFriend();
  const albumFriend = resolveEntityFriend(libraryAlbum, connectedFriendsById);
  const albumCopyFriend = useMemo(() => {
    if (albumFriend) return albumFriend;
    for (const track of albumTracks) {
      const friend = resolveTrackFriend(track, libraryAlbum?.id ?? null, connectedFriendsById);
      if (friend) return friend;
    }
    return null;
  }, [albumFriend, albumTracks, connectedFriendsById, libraryAlbum?.id]);
  const albumCopyBusy = libraryAlbum != null && friendCopyBusyKey === String(libraryAlbum.id);
  return { connectedFriendsById, copyFromFriend, albumFriend, albumCopyFriend, albumCopyBusy };
}

function buildAwaitingReleaseInput(
  libraryAlbum: LibraryAlbum | null,
  albumMonitored: boolean | null | undefined,
  libraryFileCount: number,
  libraryInfo: ReturnType<typeof useAlbumLibraryContext>["libraryInfo"],
) {
  if (!libraryAlbum) return libraryInfo ?? {};
  return {
    managed: libraryAlbum.managed,
    monitored: albumMonitored,
    releaseDate: libraryAlbum.releaseDate,
    trackFileCount: libraryFileCount,
  };
}

function resolveAlbumDownloadVisibility(params: {
  libraryAlbum: LibraryAlbum | null;
  albumState: ReturnType<typeof useLibraryAlbumState>;
  hasMissingTracks: boolean;
  canAddAlbum: boolean;
  releaseGroupMbid: string | null;
  isComplete: boolean;
  libraryResolving: boolean;
  releaseDownloading: boolean;
  downloadStatePending: boolean;
  previewingLibraryEdition: boolean;
}) {
  const waitingForState = !params.releaseDownloading && params.downloadStatePending;
  if (params.libraryResolving || params.previewingLibraryEdition || waitingForState) {
    return false;
  }
  if (params.libraryAlbum) {
    return params.albumState.canDownloadLibraryAlbum(params.hasMissingTracks);
  }
  return params.canAddAlbum && Boolean(params.releaseGroupMbid) && !params.isComplete;
}

function shouldShowLibraryPill(params: {
  showStatus: boolean;
  label: string | null;
  kind: string | null;
  isComplete: boolean;
  hasLibraryAlbum: boolean;
}) {
  return ![
    params.showStatus,
    !params.label,
    params.kind === "incomplete",
    params.hasLibraryAlbum && params.isComplete,
  ].some(Boolean);
}

function resolveAlbumAvailabilityState(params: {
  libraryAlbum: LibraryAlbum | null;
  libraryInfo: ReturnType<typeof useAlbumLibraryContext>["libraryInfo"];
  albumTracks: LibraryTrack[];
  actions: LibraryActions;
  albumState: ReturnType<typeof useLibraryAlbumState>;
  releaseGroupMbid: string | null;
  releaseTrackCount: number;
  isPreviewLibrary: boolean;
  libraryLoading: boolean;
  lookupLoading: boolean;
  previewingLibraryEdition: boolean;
  hasMissingTracks: boolean;
  canAddAlbum: boolean;
}) {
  const libraryDisplay = resolveReleaseLibraryDisplay(
    countReleaseTracks(params.libraryInfo, params.releaseTrackCount),
  );
  const releaseDownloading =
    !libraryDisplay.isComplete && params.actions.isAlbumDownloading(params.releaseGroupMbid);
  const availability = params.libraryAlbum
    ? params.actions.albumAvailability(params.libraryAlbum)
    : null;
  const libraryFileCount = Math.max(
    params.albumTracks.filter((track) => firstAvailableFile(track)).length,
    Number(availability?.available || 0),
  );
  const awaitingRelease =
    !libraryDisplay.isComplete &&
    Boolean(
      isAwaitingRelease(
        buildAwaitingReleaseInput(
          params.libraryAlbum,
          params.albumState.albumMonitored,
          libraryFileCount,
          params.libraryInfo,
        ),
      ),
    );
  const awaitingReleaseDate = params.libraryAlbum?.releaseDate ?? params.libraryInfo?.releaseDate;
  const showStatus = [
    params.libraryAlbum,
    params.albumState.albumMonitoring.monitored,
    !params.isPreviewLibrary,
  ].every(Boolean);
  const showLibraryPill = shouldShowLibraryPill({
    showStatus,
    label: libraryDisplay.label,
    kind: libraryDisplay.kind,
    isComplete: libraryDisplay.isComplete,
    hasLibraryAlbum: Boolean(params.libraryAlbum),
  });
  const libraryResolving = params.libraryLoading || (!params.libraryAlbum && params.lookupLoading);
  const showDownload = resolveAlbumDownloadVisibility({
    libraryAlbum: params.libraryAlbum,
    albumState: params.albumState,
    hasMissingTracks: params.hasMissingTracks,
    canAddAlbum: params.canAddAlbum,
    releaseGroupMbid: params.releaseGroupMbid,
    isComplete: libraryDisplay.isComplete,
    libraryResolving,
    releaseDownloading,
    downloadStatePending: params.actions.isAlbumStatePending(params.releaseGroupMbid),
    previewingLibraryEdition: params.previewingLibraryEdition,
  });

  return {
    libraryDisplay,
    releaseDownloading,
    availability,
    libraryFileCount,
    awaitingRelease,
    awaitingReleaseDate,
    showStatus,
    showLibraryPill,
    libraryResolving,
    showDownload,
  };
}

function splitMergedEntries(merged: AlbumEntry[], splitEditions: boolean) {
  const listed = splitEditions ? merged.filter((entry) => entry.releaseTrack) : merged;
  const extras = splitEditions
    ? merged.filter((entry) => !entry.releaseTrack && firstAvailableFile(entry.libraryTrack))
    : [];
  const entries = [...listed, ...extras];
  const hasMissingTracks = merged.some(
    (entry) => !entry.libraryTrack || !firstAvailableFile(entry.libraryTrack),
  );
  const sections = [
    ...albumDiscHeadings(listed),
    ...extras.map((_, index) => (index ? null : "From other editions")),
  ];
  return { listed, entries, hasMissingTracks, sections };
}

function collectOwnedTrackMbids(
  libraryInfo: ReturnType<typeof useAlbumLibraryContext>["libraryInfo"],
  merged: AlbumEntry[],
) {
  const fromEntries = merged.flatMap((entry) => {
    if (!entry.releaseTrack || !entry.libraryTrack || !firstAvailableFile(entry.libraryTrack)) {
      return [];
    }
    return [entry.releaseTrack.mbid, entry.releaseTrack.id].filter(
      (id): id is string => typeof id === "string" && id.length > 0,
    );
  });
  return [...(libraryInfo?.ownedTrackMbids || []), ...fromEntries];
}

function AlbumUnmonitoredIcon() {
  return (
    <Tooltip content="Not watching">
      <span
        className="native-library-detail__manager"
        data-unmonitored
        role="img"
        aria-label="Not watching"
      >
        <EyeOff aria-hidden="true" />
      </span>
    </Tooltip>
  );
}

function AlbumHeaderCover({
  artwork,
  headerPending,
  title,
  libraryCover,
  onError,
  onOpen,
}: {
  artwork: string;
  headerPending: boolean;
  title: string;
  libraryCover: string;
  onError: () => void;
  onOpen: () => void;
}) {
  if (!artwork && headerPending) return <SkeletonShape className="skeleton-fill" />;
  return (
    <Cover
      src={artwork}
      label={title}
      thumbnail={false}
      loading="eager"
      onError={libraryCover ? undefined : onError}
      onOpen={onOpen}
    />
  );
}

function buildAlbumHeaderMetadata(params: {
  listed: AlbumEntry[];
  editions: AlbumEditions;
  release: ReleaseGroup;
  libraryAlbum: LibraryAlbum | null;
  libraryInfo: ReturnType<typeof useAlbumLibraryContext>["libraryInfo"];
  status: ReturnType<typeof resolveAlbumAvailabilityState>;
}) {
  const trackCount = Math.max(
    params.listed.length,
    params.editions.previewRelease ? 0 : Number(params.status.availability?.total || 0),
  );
  const durationMs = params.listed.reduce(
    (total, entry) => total + computeEntryDurationMs(entry),
    0,
  );
  const availableCount = resolveAvailableCount(
    params.libraryAlbum,
    params.status.libraryFileCount,
    params.libraryInfo,
  );
  return buildAlbumHeaderMeta({
    release: params.editions.previewRelease
      ? { ...params.release, "first-release-date": params.editions.viewing?.date ?? "" }
      : params.release,
    libraryAlbum: params.libraryAlbum,
    trackCount,
    availableCount: params.editions.previewRelease ? null : availableCount,
    durationMs,
    edition: params.editions.select ? params.editions.viewing?.name : null,
  });
}

function useAlbumPresentation(params: {
  lib: ReturnType<typeof useAlbumLibraryContext>;
  rel: ReturnType<typeof useAlbumReleaseData>;
  canAddAlbum: boolean;
  trackParam: string;
  getQueueItems: ReturnType<typeof useQueueTrackActions>;
}) {
  const { lib, rel } = params;
  const albumTracks = lib.albumState.albumTracks;
  const {
    tracks: releaseTracks,
    isPending: tracksLoading,
    isPlaceholderData: tracksPlaceholder,
    error: tracksError,
  } = rel.tracksQuery;

  const editionNote = rel.editions.note(
    [tracksPlaceholder, tracksLoading, Boolean(tracksError)].some(Boolean),
  );
  const headerPending = !rel.title && (lib.libraryLoading || rel.releaseDetailsQuery.isPending);

  const merged = useMemo(
    () =>
      mergeAlbumTracks({
        libraryTracks: albumTracks,
        releaseTracks,
        libraryAlbumId: lib.libraryAlbum?.id ?? null,
        releaseKey: rel.releaseGroupMbid || "release",
      }),
    [albumTracks, lib.libraryAlbum?.id, rel.releaseGroupMbid, releaseTracks],
  );
  const splitEditions = rel.editions.visible && releaseTracks.length > 0;
  const { listed, entries, hasMissingTracks, sections } = useMemo(
    () => splitMergedEntries(merged, splitEditions),
    [merged, splitEditions],
  );
  const albumGroups = useAlbumGroups(lib.libraryAlbum, entries);

  const status = resolveAlbumAvailabilityState({
    libraryAlbum: lib.libraryAlbum,
    libraryInfo: lib.libraryInfo,
    albumTracks,
    actions: lib.actions,
    albumState: lib.albumState,
    releaseGroupMbid: rel.releaseGroupMbid,
    releaseTrackCount: releaseTracks.length,
    isPreviewLibrary: lib.isPreviewLibrary,
    libraryLoading: lib.libraryLoading,
    lookupLoading: lib.albumLookupQuery.isLoading,
    previewingLibraryEdition: Boolean(editionNote),
    hasMissingTracks,
    canAddAlbum: params.canAddAlbum,
  });

  const libraryCover = lib.libraryAlbum?.coverUrl || "";
  const cover = useReleaseCover({
    releaseGroupMbid: rel.releaseGroupMbid,
    seedUrl: firstNonEmpty(rel.release._coverUrl, rel.routeSeed?.coverUrl),
    artistName: rel.artistName,
    albumTitle: rel.release.title,
    enabled: !lib.libraryLoading && !libraryCover,
  });
  const artwork = libraryCover || cover.src;
  const playbackSource = useMemo(
    () => ({
      type: "release",
      id: firstNonEmpty(rel.releaseGroupMbid, String(lib.libraryAlbum?.id || "")),
      label: rel.title || "Release",
    }),
    [lib.libraryAlbum?.id, rel.releaseGroupMbid, rel.title],
  );
  const creditFor = useCallback(
    (track: ReleaseGroupTrack) => {
      const text = track.credits?.length ? formatArtistCredit(track.credits) : "";
      return text && text.toLowerCase() !== rel.artistName.toLowerCase() ? text : null;
    },
    [rel.artistName],
  );
  const ownedTrackMbids = useMemo(
    () => collectOwnedTrackMbids(lib.libraryInfo, merged),
    [lib.libraryInfo, merged],
  );
  const preview = useReleasePreviewQueue({
    release: rel.release,
    trackKey: rel.releaseGroupMbid || undefined,
    entries,
    libraryAlbum: lib.libraryAlbum,
    libraryArtist: lib.libraryArtist,
    artistName: rel.artistName,
    artistMbid: rel.artistMbid,
    artwork,
    playbackSource,
    ownedTrackMbids,
    awaitingRelease: status.awaitingRelease,
    creditFor,
  });
  const releaseRows = useReleaseTracks({
    release: rel.release,
    artistName: rel.artistName,
    artistMbid: rel.artistMbid,
    preview,
    playbackSource,
    playlists: lib.actions,
  });
  const friendCtx = useAlbumFriendContext(lib.isPreviewLibrary, lib.libraryAlbum, albumTracks);
  const rows = groupAlbumEntries(entries, sections, albumGroups.groups, computeEntryDurationMs, {
    pluginId: albumGroups.pluginId,
    isPlayable: (entry) => Boolean(entry.libraryTrack && firstAvailableFile(entry.libraryTrack)),
    onPlayGroup: (groupEntries) => {
      const tracks = groupEntries.flatMap((entry) =>
        entry.libraryTrack && firstAvailableFile(entry.libraryTrack) ? [entry.libraryTrack] : [],
      );
      if (tracks.length) lib.actions.playTracks(tracks);
    },
  }).map(({ entry, section, override }) => ({
    ...buildAlbumTrackRow({
      entry,
      section,
      libraryAlbum: lib.libraryAlbum,
      libraryArtist: lib.libraryArtist,
      albumTracks,
      albumFriend: friendCtx.albumFriend,
      connectedFriendsById: friendCtx.connectedFriendsById,
      actions: lib.actions,
      preview,
      releaseRows,
      getQueueItems: params.getQueueItems,
      playbackSource,
      previewRelease: rel.editions.previewRelease,
      tracksPlaceholder,
      splitEditions,
      creditFor,
    }),
    ...override,
  }));

  return {
    albumTracks,
    releaseTracks,
    tracksLoading,
    tracksError,
    editionNote,
    headerPending,
    meta: buildAlbumHeaderMetadata({
      listed,
      editions: rel.editions,
      release: rel.release,
      libraryAlbum: lib.libraryAlbum,
      libraryInfo: lib.libraryInfo,
      status,
    }),
    status,
    unwatched: isUnwatched(lib.albumState.albumMonitored, hasMissingTracks),
    libraryCover,
    cover,
    artwork,
    playbackSource,
    preview,
    friendCtx,
    rows,
    selectionMenu: releaseRows.selectionMenu(entries),
    addToPlaylistItem: releaseRows.albumPlaylistItem(entries),
    groupTabs: albumGroups.tabs,
    highlightKey: findHighlightKey(entries, params.trackParam),
  };
}

function albumPluginTarget(
  libraryAlbum: { id?: string | number } | null,
  rel: { releaseGroupMbid?: string | null; title?: string | null; artistName?: string | null },
) {
  return {
    albumId: libraryAlbum?.id,
    releaseGroupMbid: rel.releaseGroupMbid,
    albumTitle: rel.title,
    artistName: rel.artistName,
  };
}

const albumNativeTitle = (
  libraryAlbum: LibraryAlbum | null,
  details: { nativeTitle?: string } | undefined,
) => nativeTitleOf(libraryAlbum) || details?.nativeTitle;

function useCatalogAlbumPluginItems(rel: {
  releaseGroupMbid?: string | null;
  title?: string | null;
  artistName?: string | null;
}) {
  const { hasFeature } = useAuth();
  const pluginActions = usePluginActions();
  const { releaseGroupMbid, title, artistName } = rel;
  if (!releaseGroupMbid || !title || !hasFeature("pluginCatalogAlbumActions")) return [];
  return pluginActions("album", {
    releaseGroupMbid,
    albumTitle: title,
    artistName: artistName || undefined,
  });
}

function renderAlbumHeaderTitle(headerPending: boolean, title: string) {
  if (headerPending) return <SkeletonText width="8em" />;
  return title || "Unknown Album";
}

function AlbumPage() {
  const { ref: routeRef } = useParams();
  const afterPaint = useAfterPaint();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const locationState = useMemo(() => readAlbumRouteState(location.state), [location.state]);
  const { hasPermission } = useAuth();
  const { showError } = useToast();
  const share = useShareAction();
  const { isShuffleEnabled } = useAudioQueue();
  const getQueueItems = useQueueTrackActions();
  const { isDiscoverSectionActive } = useDiscoverRecent();
  const rescan = useLibraryRescan();
  const [lightboxOpen, setLightboxOpen] = useState(false);

  const canAddAlbum = hasPermission("addAlbum");
  const forcePreview = import.meta.env.DEV && searchParams.get("preview") === "1";

  useFriendLibrariesRefresh();

  const lib = useAlbumLibraryContext(routeRef, forcePreview, forcePreview ? "?preview=1" : "");
  const rel = useAlbumReleaseData({
    libraryAlbum: lib.libraryAlbum,
    libraryArtist: lib.libraryArtist,
    libraryLoading: lib.libraryLoading,
    routeReleaseGroupMbid: lib.routeReleaseGroupMbid,
    locationState,
    afterPaint,
    canAddAlbum: lib.libraryAlbum ? hasPermission("editAlbumMetadata") : canAddAlbum,
    libraryQueryKey: lib.libraryQueryOptions.queryKey,
    reloadLibraryAlbumTracks: lib.albumState.reloadLibraryAlbumTracks,
  });
  const pluginItems = useCatalogAlbumPluginItems(rel);
  const view = useAlbumPresentation({
    lib,
    rel,
    canAddAlbum,
    trackParam: searchParams.get("track") || "",
    getQueueItems,
  });
  const { downloadAlbum, requesting } = useAlbumDownload({
    releaseGroupMbid: rel.releaseGroupMbid,
    albumTitle: rel.title,
    artistMbid: rel.artistMbid,
    artistName: rel.artistName,
    libraryAlbum: lib.libraryAlbum,
    libraryArtist: lib.libraryArtist,
    releaseMbid: rel.editions.previewRelease,
    onLibraryAlbumRequested: lib.albumState.markAlbumRequested,
  });

  useEffect(() => {
    if (view.tracksError && !view.albumTracks.length && !rel.releaseDetailsQuery.isError) {
      showError("Failed to load tracks");
    }
  }, [rel.releaseDetailsQuery.isError, showError, view.albumTracks.length, view.tracksError]);

  useDocumentTitle(formatAlbumDocumentTitle(rel.title, rel.artistName));

  const albumPlayable = view.albumTracks.some((track) => firstAvailableFile(track));
  const albumIsCurrent =
    lib.actions.matchesSource(LIBRARY_SOURCE) &&
    view.albumTracks.some((track) => String(track.id) === String(lib.actions.currentTrack?.id));
  const loadAlbumDetail = async () => ({ tracks: view.albumTracks, lookup: null });
  const downloadBusy =
    requesting ||
    Boolean(
      lib.libraryAlbum ? lib.albumState.libraryAlbumDownloading : view.status.releaseDownloading,
    );
  const pageTitle = renderAlbumHeaderTitle(view.headerPending, rel.title);

  const failed = resolveAlbumFailure({
    albumRef: lib.albumRef,
    libraryLoading: lib.libraryLoading,
    libraryAlbum: lib.libraryAlbum,
    libraryQuery: lib.libraryQuery,
    releaseDetailsQuery: rel.releaseDetailsQuery,
  });
  if (shouldRenderAlbumError(lib.albumRef, failed, rel.title, view.tracksError)) {
    return <AlbumErrorState albumRef={lib.albumRef} failed={failed} />;
  }

  return (
    <CollectionPage tintSrc={view.artwork}>
      {lib.actions.renderModals()}
      {lib.albumState.albumMonitoring.dialog}
      <CollectionHeader
        cover={
          <AlbumHeaderCover
            artwork={view.artwork}
            headerPending={view.headerPending}
            title={rel.title}
            libraryCover={view.libraryCover}
            onError={view.cover.onError}
            onOpen={() => setLightboxOpen(true)}
          />
        }
        title={pageTitle}
        nativeTitle={albumNativeTitle(lib.libraryAlbum, rel.releaseDetailsQuery.data)}
        subtitle={resolveArtistSubtitle({
          libraryArtist: lib.libraryArtist,
          libraryContext: !isDiscoverSectionActive,
          artistMbid: rel.artistMbid,
          artistName: rel.artistName,
          headerPending: view.headerPending,
          locationState,
          actions: lib.actions,
        })}
        meta={
          <AlbumHeaderMeta
            headerPending={view.headerPending}
            albumFriend={view.friendCtx.albumFriend}
            meta={view.meta}
            editionSelect={rel.editions.select}
            unmonitored={view.unwatched}
          />
        }
        status={
          <AlbumHeaderStatus
            rescan={rescan}
            showStatus={view.status.showStatus}
            libraryAlbum={lib.libraryAlbum}
            libraryArtist={lib.libraryArtist}
            canManage={lib.actions.canAddTracks}
            editionNote={view.editionNote}
            awaitingRelease={view.status.awaitingRelease}
            awaitingReleaseDate={view.status.awaitingReleaseDate}
            onChanged={refreshActiveDownloads}
            onSettled={lib.albumState.reloadLibraryAlbumTracks}
          />
        }
        actions={
          <AlbumHeaderActions
            releaseGroupMbid={rel.releaseGroupMbid}
            artistName={rel.artistName}
            artistMbid={rel.artistMbid}
            title={rel.title}
            libraryAlbum={lib.libraryAlbum}
            albumTracks={view.albumTracks}
            albumPlayable={albumPlayable}
            albumIsCurrent={albumIsCurrent}
            isShuffleEnabled={isShuffleEnabled}
            libraryResolving={view.status.libraryResolving}
            preview={view.preview}
            actions={lib.actions}
            albumCopyFriend={view.friendCtx.albumCopyFriend}
            albumCopyBusy={view.friendCtx.albumCopyBusy}
            copyFromFriend={view.friendCtx.copyFromFriend}
            awaitingRelease={view.status.awaitingRelease}
            awaitingReleaseDate={view.status.awaitingReleaseDate}
            showDownload={view.status.showDownload}
            albumAddAction={buildAlbumAddAction(rel.release["first-release-date"])}
            downloadAlbum={downloadAlbum}
            downloadBusy={downloadBusy}
            showLibraryPill={view.status.showLibraryPill}
            libraryDisplayLabel={view.status.libraryDisplay.label}
            menuItems={buildAlbumMenuItems({
              libraryAlbum: lib.libraryAlbum,
              libraryArtist: lib.libraryArtist,
              albumPlayable,
              albumMonitoringMenuItem: lib.albumState.albumMonitoring.menuItem,
              loadAlbumDetail,
              actions: lib.actions,
              getQueueItems,
              preview: view.preview,
              playbackSource: view.playbackSource,
              share,
              releaseGroupMbid: rel.releaseGroupMbid,
              artistMbid: rel.artistMbid,
              title: rel.title,
              artistName: rel.artistName,
              releaseTracks: view.releaseTracks,
              addToPlaylistItem: view.addToPlaylistItem,
              pluginItems,
            })}
          />
        }
      />
      <AlbumGroupTabs tabs={view.groupTabs} />
      <AlbumTracksSection
        rows={view.rows}
        title={rel.title}
        highlightKey={view.highlightKey}
        loading={lib.libraryLoading || view.tracksLoading}
        selectionMenu={view.selectionMenu}
      />
      <AlbumLinerNotes details={rel.releaseDetailsQuery.data} />
      <AlbumLabelFooter rel={rel} />
      <PluginContextualSections
        placement="album"
        target={albumPluginTarget(lib.libraryAlbum, rel)}
      />
      {lightboxOpen ? (
        <Suspense fallback={null}>
          <ArtworkLightbox
            open
            src={view.artwork}
            alt={rel.title}
            onClose={() => setLightboxOpen(false)}
          />
        </Suspense>
      ) : null}
    </CollectionPage>
  );
}

export default AlbumPage;
