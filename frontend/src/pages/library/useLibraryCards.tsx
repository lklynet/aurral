import { lazy, Suspense, useMemo, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { Fingerprint } from "../../components/icons";
import { FriendSourceDot } from "../../components/FriendSourceDot";
import RouteLink from "../../components/RouteLink";
import { useToast } from "../../contexts/ToastContext";
import { useCatalogPlayback } from "../../hooks/useCatalogPlayback";
import {
  resolveEntityFriend,
  type useConnectedFriendLibraries,
} from "../../hooks/useFriendLibraries.ts";
import { queryKeys } from "../../queryClient.ts";
import { describeAlbumStatus, shouldPollAlbumStatuses } from "../../utils/albumStatus.ts";
import { getDownloadStatus } from "../../utils/api/endpoints/library.ts";
import {
  albumCardMeta,
  type LibraryAlbum,
  type LibraryArtist,
} from "../../utils/libraryPageData.ts";
import type { LibraryViewLibrary } from "../../utils/libraryViewQuery.ts";
import { LibraryAlbumCard } from "./LibraryCards";
import type { ArtistMatchResult } from "./MatchModal";
import type { LibraryActions } from "./useLibraryActions.tsx";

type AlbumCardOptions = { showArtist?: boolean; showType?: boolean; showTotal?: boolean };

const ArtistMatchModal = lazy(() =>
  import("./MatchModal").then((module) => ({ default: module.ArtistMatchModal })),
);
const ALBUM_CARD_DEFAULTS = {
  showArtist: true,
  showType: true,
  showTotal: true,
};

function formatArtistMbidSavedMessage(previousName: string, result: ArtistMatchResult) {
  if (result.merged) return `Merged ${previousName} into ${result.name}`;
  if (result.mbid) return `Matched ${previousName} to ${result.musicbrainzName || "MusicBrainz"}`;
  return `Removed the match from ${previousName}`;
}

function AlbumCardMetaSummary({
  meta,
  artist,
  row,
  showTotal,
  downloadStatus,
  cardStatus,
}: {
  meta: ReturnType<typeof albumCardMeta>;
  artist: ReactNode;
  row: boolean;
  showTotal: boolean;
  downloadStatus: string | undefined;
  cardStatus: ReturnType<typeof describeAlbumStatus> | null;
}) {
  const showPartial = meta.partial && downloadStatus !== "unreleased";
  const details = (!artist || row) && meta.details;
  const count = (showTotal && row) || showPartial;
  return (
    <div className="native-library-card__meta">
      {artist}
      {cardStatus && (
        <span className="native-library-card__status" data-tone={cardStatus.tone}>
          {cardStatus.label}
        </span>
      )}
      {details && <span>{details}</span>}
      {count && (
        <span className="native-library-card__status">
          {meta.count}
          {showPartial && <span className="sr-only"> available</span>}
        </span>
      )}
    </div>
  );
}

function buildAlbumLinkState(album: LibraryAlbum, artist: LibraryArtist | null | undefined) {
  return {
    artistMbid: artist?.mbid || null,
    seed: {
      title: album.title || "",
      artistName: artist?.name || album.albumArtist || "",
      coverUrl: album.coverUrl || null,
    },
  };
}

function buildAlbumCardModel(
  album: LibraryAlbum,
  artist: LibraryArtist | null | undefined,
  albumStatus: Record<string, unknown> | undefined,
) {
  const downloadState = album.managed ? describeAlbumStatus(albumStatus || {}) : null;
  const cardStatus =
    downloadState?.status === "complete" || downloadState?.status === "partial"
      ? null
      : downloadState;
  return {
    downloadState,
    cardStatus,
    albumLinkState: buildAlbumLinkState(album, artist),
  };
}

function useLibraryAlbumStatuses(
  library: LibraryViewLibrary,
  isPreviewLibrary: boolean,
  albumAvailability: LibraryActions["albumAvailability"],
) {
  const albumStatusIds = useMemo(() => {
    if (isPreviewLibrary) return [];
    return library.albums
      .filter((album) => {
        if (!album.managed) return false;
        const { total, available } = albumAvailability(album);
        return !total || available < total;
      })
      .map((album) => String(album.id))
      .sort();
  }, [albumAvailability, isPreviewLibrary, library.albums]);

  const albumStatusesQuery = useQuery({
    queryKey: queryKeys.downloadStatus(albumStatusIds),
    queryFn: ({ signal }) => getDownloadStatus(albumStatusIds, { signal, bypassCache: true }),
    enabled: albumStatusIds.length > 0,
    staleTime: 0,
    refetchInterval: (query) => (shouldPollAlbumStatuses(query.state.data) ? 4000 : false),
    refetchIntervalInBackground: false,
  });
  return albumStatusesQuery.data || {};
}

export function useLibraryCards({
  actions,
  library,
  isPreviewLibrary,
  connectedFriendsById,
  row = false,
  artistId,
}: {
  actions: LibraryActions;
  library: LibraryViewLibrary;
  isPreviewLibrary: boolean;
  connectedFriendsById: ReturnType<typeof useConnectedFriendLibraries>["byId"];
  row?: boolean;
  artistId?: string;
}) {
  const navigate = useNavigate();
  const { showSuccess } = useToast();
  const [mbidArtist, setMbidArtist] = useState<LibraryArtist | null>(null);
  const playbackFor = useCatalogPlayback();
  const albumStatuses = useLibraryAlbumStatuses(
    library,
    isPreviewLibrary,
    actions.albumAvailability,
  );
  const handleArtistMbidSaved = (result: ArtistMatchResult) => {
    const previousId = mbidArtist?.id;
    const changedMatch = mbidArtist?.mbid !== result.mbid;
    setMbidArtist(null);
    const previousName = mbidArtist?.name || "Artist";
    showSuccess(formatArtistMbidSavedMessage(previousName, result));
    if (
      artistId &&
      String(artistId) === String(previousId) &&
      (String(result.id) !== String(previousId) || changedMatch)
    ) {
      navigate(actions.libraryArtistPath(result), { replace: true });
    }
  };

  const artistMbidMenuItems = (artist: LibraryArtist) =>
    actions.canEditArtistMbid
      ? [
          {
            id: "mbid",
            label: "Match artist",
            icon: Fingerprint,
            onSelect: () => setMbidArtist(artist),
          },
        ]
      : [];

  const renderAlbumCardArtistRow = (
    album: LibraryAlbum,
    artist: LibraryArtist | null | undefined,
  ) => {
    const friend = resolveEntityFriend(album, connectedFriendsById);
    return (
      <div className="native-library-card__artist-row">
        {friend ? <FriendSourceDot handle={friend.handle} colorSlot={friend.colorSlot} /> : null}
        {artist ? (
          <RouteLink to={actions.libraryArtistPath(artist)} className="native-library-card__artist">
            {artist.name}
          </RouteLink>
        ) : (
          <span className="native-library-card__artist">
            {album.albumArtist || "Unknown Artist"}
          </span>
        )}
      </div>
    );
  };

  const renderAlbumCard = (album: LibraryAlbum, rawOptions?: AlbumCardOptions) => {
    const { showArtist, showType, showTotal } = { ...ALBUM_CARD_DEFAULTS, ...rawOptions };
    const artist = actions.getArtistForAlbum(album);

    const meta = albumCardMeta(album, actions.albumAvailability(album), { type: showType });
    const { downloadState, cardStatus, albumLinkState } = buildAlbumCardModel(
      album,
      artist,
      albumStatuses[album.id],
    );
    return (
      <LibraryAlbumCard
        key={album.id}
        album={album}
        actions={actions}
        playbackFor={playbackFor}
        row={row}
        state={albumLinkState}
        detail={
          <AlbumCardMetaSummary
            artist={showArtist && renderAlbumCardArtistRow(album, artist)}
            row={row}
            meta={meta}
            showTotal={showTotal}
            downloadStatus={downloadState?.status}
            cardStatus={cardStatus}
          />
        }
      />
    );
  };

  const modals = (
    <>
      {actions.renderModals()}
      {mbidArtist ? (
        <Suspense fallback={null}>
          <ArtistMatchModal
            key={mbidArtist.id}
            artist={mbidArtist}
            onClose={() => setMbidArtist(null)}
            onSaved={handleArtistMbidSaved}
          />
        </Suspense>
      ) : null}
    </>
  );

  return { renderAlbumCard, artistMbidMenuItems, playbackFor, modals };
}
