import { trackLibraryRescan } from "./libraryRescans.ts";
import { lazy, Suspense, useCallback, useMemo, useRef, useState } from "react";
import { parseResponse } from "hono/client";
import {
  Download,
  DownloadCloud,
  Eye,
  EyeOff,
  Fingerprint,
  ImagePlus,
  Info,
  ListEnd,
  ListStart,
  Music,
  Plus,
  Radio,
  RefreshCw,
  ScanSearch,
  Search,
  Share,
  SlidersHorizontal,
  Tag,
  Trash2,
  User,
} from "../../components/icons";
import { useAlbumListMonitoring } from "../../components/AlbumMonitoring";
import { useTrackMonitoring } from "../../components/TrackMonitoring";
import { DotLoader } from "../../components/DotLoader";
import { FriendSourceDot } from "../../components/FriendSourceDot";
import TooltipButton from "../../components/TooltipButton";
import type { TrackListRow } from "../../components/TrackList";
import { useAuth } from "../../contexts/AuthContext";
import { useAudioQueue } from "../../contexts/audioQueueContext";
import { useLounge } from "../../contexts/LoungeContext";
import type { LibraryQueueSpec } from "../../utils/audioQueue";
import { useToast } from "../../contexts/ToastContext";
import { useLibraryShareAction } from "../../hooks/useShareAction";
import { useStaticPlaylists } from "../../hooks/useStaticPlaylists";
import { useActiveDownloads } from "../../hooks/useActiveDownloads";
import {
  isFriendOnlySources,
  resolveEntityFriend,
  resolveTrackFriend,
  useConnectedFriendLibraries,
  useCopyFromFriend,
} from "../../hooks/useFriendLibraries.ts";
import { useQueueTrackActions, useStartRadio } from "../../hooks/useQueueTrackActions";
import type { RadioSeed } from "../../utils/audioQueue";
import { usePlaylistBulkActions } from "../../contexts/PlaylistBulkActions.ts";
import { libraryClient } from "../../utils/api/clients/library.ts";
import { libraryAlbumsClient } from "../../utils/api/clients/libraryAlbums.ts";
import { libraryArtistsClient } from "../../utils/api/clients/libraryArtists.ts";
import { libraryArtworkClient } from "../../utils/api/clients/libraryArtwork.ts";
import { libraryTracksClient } from "../../utils/api/clients/libraryTracks.ts";
import { staticPlaylistsClient } from "../../utils/api/clients/staticPlaylists.ts";
import {
  clearLibraryPageCache,
  getLibraryCustomArtworkUrl,
  getLibraryPage,
  downloadTrackToLibrary,
  getLibraryTrackReplacementJob,
  invalidateLibraryViews,
  refreshLibraryAlbumTags,
  refreshLibraryArtistTags,
  reSearchLibraryTrack,
  reSearchLibraryAlbum,
  updateLibraryArtist,
  updateLibraryFavorites,
  type MonitoringResult,
  type CustomArtworkResult,
} from "../../utils/api/endpoints/library.ts";
import { buildAuthenticatedApiUrl } from "../../utils/api/core.ts";
import {
  type LibraryAlbum,
  type LibraryArtist,
  type LibraryTrack,
  EMPTY_LIBRARY,
  favoriteId,
  firstAvailableFile,
  getCachedAlbumTracks,
  mergeAlbumTrackPageIntoLibrary,
  yearOf,
} from "../../utils/libraryPageData.ts";
import { groupMenuItems, type LibraryMenuItem } from "../../components/LibraryItemMenu";
import { isAwaitingRelease } from "../../utils/albumStatus.ts";
import { describeArtistMonitoringChange } from "../../utils/artistMonitoring.ts";
import { describeMonitoringError, getAlbumMonitoredState } from "../../utils/monitoring.ts";
import { libraryPreviewData, libraryPreviewFavorites } from "../../utils/libraryPreviewData";
import {
  LIBRARY_PAGE_SIZE,
  type libraryViewQueryOptions,
  type LibraryViewLibrary,
} from "../../utils/libraryViewQuery.ts";
import type { PlaylistSelection as PlaylistTarget } from "../../components/TrackPlaylistMenu";
import type { ManualSearchJob } from "../activity/ManualMissingSearchModal.tsx";
import { queryClient, queryKeys } from "../../queryClient.ts";

const TrackPlaylistPickerContent = lazy(() =>
  import("../../components/TrackPlaylistMenu").then((module) => ({
    default: module.TrackPlaylistPickerContent,
  })),
);

const ArtworkEditorModal = lazy(() => import("../../components/ArtworkEditorModal.tsx"));
const DeleteAlbumModal = lazy(() =>
  import("../ArtistDetails/components/DeleteAlbumModal").then((module) => ({
    default: module.DeleteAlbumModal,
  })),
);
const DeleteArtistModal = lazy(() =>
  import("../ArtistDetails/components/DeleteArtistModal").then((module) => ({
    default: module.DeleteArtistModal,
  })),
);
const DeleteTrackModal = lazy(() =>
  import("../ArtistDetails/components/DeleteTrackModal").then((module) => ({
    default: module.DeleteTrackModal,
  })),
);
const LibraryInfoModal = lazy(() => import("../LibraryInfoModal"));
const AlbumMatchModal = lazy(() =>
  import("./MatchModal").then((module) => ({ default: module.AlbumMatchModal })),
);
const TrackMatchModal = lazy(() =>
  import("./MatchModal").then((module) => ({ default: module.TrackMatchModal })),
);
const ManualMissingSearchModal = lazy(() => import("../activity/ManualMissingSearchModal.tsx"));
import { usePluginActions } from "../../hooks/usePluginActions.ts";
import { showFavoriteRemoved } from "../../utils/favoriteUndo.ts";
import { libraryAlbumPath as albumLink } from "../../../../lib/albumPath.ts";
import { albumTrackArtist } from "../../../../lib/artistCredit.ts";
import {
  type LibraryPageTrack,
  type LibraryRemoval,
  type LibraryTarget,
  type TrackDownloadState,
  formatDuration,
  TRACK_DOWNLOAD_ACTIVE_STATUSES,
  trackDownloadIdentity,
  trackDurationMs,
  waitForLibraryScan,
} from "./libraryShared.tsx";
import { resolveTrackArtistIdentity, resolveTrackArtistLink } from "./trackArtistLink.ts";
import { getApiErrorMessage, getApiErrorText } from "../../utils/api/errors.ts";
import {
  buildStaticPlaylistTrackPayload,
  reserveUniquePlaylistName,
} from "../../utils/staticPlaylists.ts";
import { trackDownloadActionLabel } from "../../utils/trackDownloadLabel.ts";

type LibraryInfoState = LibraryTarget & {
  artist?: LibraryArtist | null;
  album?: LibraryAlbum | null;
  trackNumber?: number | null;
};

type ArtworkEditorState = {
  kind: "album" | "track";
  id: string | number;
  title: string;
  currentArtwork: string;
  hasCustomArtwork: boolean;
  fallbackArtwork: string;
};

type LibraryLookup = {
  albumsById: Map<string, LibraryAlbum>;
  artistsById: Map<string, LibraryArtist>;
};

export type LibraryCollection = { tracks: LibraryPageTrack[]; lookup: LibraryLookup | null };

type LibraryPageResult = Awaited<ReturnType<typeof getLibraryPage>>;

type PlaylistRemoveTarget = { playlistId?: string; jobId?: string };

type SaveTracksOptions = {
  key: string;
  label: string;
  defaultName: string;
  lookup?: LibraryLookup | null;
};

const trackArtistMbid = (
  track: LibraryTrack,
  album: LibraryAlbum | null | undefined,
  artist: LibraryArtist | null | undefined,
) => resolveTrackArtistIdentity(track, album, artist).artistMbid;

const trackLibraryArtistId = (
  track: LibraryTrack,
  album: LibraryAlbum | null | undefined,
  artist: LibraryArtist | null | undefined,
) => resolveTrackArtistIdentity(track, album, artist).libraryArtistId;

const hasAurralTrackFile = (track: LibraryTrack) =>
  track.files.some((file) => file.source === "aurral");

const hasDeletableTrackFile = (track: LibraryTrack) =>
  track.files.some((file) => file.available && file.source !== "readonly");

const firstAvailableAurralFile = (track: LibraryTrack) =>
  track.files.find((file) => file.source === "aurral" && file.available) || null;

const parseNumericTrackId = (trackId: string | number) =>
  /^\d+$/.test(String(trackId)) ? Number(trackId) : null;

const resolveTrackCommonMeta = (
  track: LibraryPageTrack,
  album: LibraryAlbum | null | undefined,
  artist: LibraryArtist | null | undefined,
) => ({
  artistName: albumTrackArtist(artist?.name, artist?.mbid, track.artistName),
  trackName: track.title || "",
  artistMbid: trackArtistMbid(track, album, artist) || "",
  albumMbid: album?.releaseGroupMbid || album?.mbid || "",
  trackMbid: track.mbid || "",
  releaseYear: yearOf(album?.releaseDate),
  durationMs: trackDurationMs(track),
});

const buildPlaylistPayloadForTrack = (
  track: LibraryPageTrack,
  album: LibraryAlbum | null | undefined,
  artist: LibraryArtist | null | undefined,
) =>
  buildStaticPlaylistTrackPayload({
    ...resolveTrackCommonMeta(track, album, artist),
    albumName: album?.title || "",
    libraryTrackId: parseNumericTrackId(track.id),
    libraryAlbumId: album?.id ?? null,
  });

const resolveTrackRelation = (track: LibraryPageTrack, album: LibraryAlbum | null | undefined) =>
  track.albums.find((entry) => String(entry.albumId) === String(album?.id));

const buildTrackDownloadPayload = (
  track: LibraryPageTrack,
  album: LibraryAlbum | null | undefined,
  artist: LibraryArtist | null | undefined,
) => {
  const relation = resolveTrackRelation(track, album);
  const numericId = parseNumericTrackId(track.id);
  return {
    ...resolveTrackCommonMeta(track, album, artist),
    albumName: album?.title || track.albumName || "",
    trackNumber: relation?.trackNumber || null,
    discNumber: relation?.discNumber || null,
    libraryTrackId: numericId != null ? String(numericId) : null,
  };
};

async function deleteRemoteLibraryEntity(removal: LibraryRemoval, deleteFiles: boolean) {
  if (removal.kind === "artist") {
    const deleted = await parseResponse(
      libraryArtistsClient.artists[":mbid"].$delete({
        param: { mbid: encodeURIComponent(removal.entity.mbid || removal.entity.id) },
        query: { deleteFiles: String(deleteFiles) },
      }),
    );
    return deleted.remains;
  }
  if (removal.kind === "album") {
    await parseResponse(
      libraryAlbumsClient.albums[":albumId"].$delete({
        param: { albumId: encodeURIComponent(removal.entity.id) },
        query: { deleteFiles: String(deleteFiles) },
      }),
    );
    return false;
  }
  await parseResponse(
    libraryTracksClient.tracks[":id"].$delete({
      param: { id: encodeURIComponent(removal.entity.id) },
    }),
  );
  return false;
}

function formatRemovalSuccessMessage(
  removal: LibraryRemoval,
  artistRemains: boolean,
  trackHasFile: boolean,
) {
  if (removal.kind === "artist") {
    if (artistRemains) {
      return `${removal.entity.name} stays in the Library. Its music is in a read-only folder.`;
    }
    return "Artist deleted";
  }
  if (removal.kind === "album") return "Album deleted";
  return trackHasFile ? "Track deleted" : "Track removed from library";
}

function formatTrackDownloadMessage(
  trackName: string,
  result: { alreadyOwned?: boolean; queued?: boolean },
) {
  if (result.alreadyOwned) return `${trackName} is already in your library`;
  if (result.queued) return `Queued ${trackName} for your library`;
  return `Added ${trackName} to your library`;
}

function resolveLibraryStreamUrl(
  file: ReturnType<typeof firstAvailableFile>,
  album: LibraryAlbum | null | undefined,
  trackId: string | number,
) {
  if (file?.previewUrl) return file.previewUrl;
  if (!file || !album) return "";
  return buildAuthenticatedApiUrl(
    `/library/stream/${encodeURIComponent(album.id)}/${encodeURIComponent(trackId)}`,
  );
}

function buildPlayableTrackIdentity(
  track: LibraryPageTrack,
  album: LibraryAlbum | null | undefined,
  artist: LibraryArtist | null | undefined,
  file: ReturnType<typeof firstAvailableFile>,
) {
  const hasStreamRef = Boolean(file && album);
  return {
    artistMbid: trackArtistMbid(track, album, artist),
    albumMbid: album?.releaseGroupMbid || album?.mbid || null,
    trackMbid: track.mbid || null,
    libraryTrackId: hasStreamRef ? track.id : null,
    libraryAlbumId: hasStreamRef && album ? album.id : null,
    libraryArtistId: trackLibraryArtistId(track, album, artist),
  };
}

function resolvePlayableDisplayMeta(
  track: LibraryPageTrack,
  album: LibraryAlbum | null | undefined,
  artist: LibraryArtist | null | undefined,
) {
  return {
    artist: track.artistName || artist?.name || "Unknown Artist",
    album: album?.title || track.albumName || "Unknown Album",
    artwork: track.artworkUrl || album?.coverUrl || "",
    artworkSource: track.artworkUrl ? "track" : "album",
  };
}

function buildPlayableLibraryTrack(
  track: LibraryPageTrack,
  album: LibraryAlbum | null | undefined,
  artist: LibraryArtist | null | undefined,
) {
  const file = firstAvailableFile(track, album?.id);
  return {
    id: track.id,
    title: track.title,
    ...resolvePlayableDisplayMeta(track, album, artist),
    src: resolveLibraryStreamUrl(file, album, track.id),
    streamFormat: file?.format || null,
    quality: file?.quality || null,
    ...buildPlayableTrackIdentity(track, album, artist, file),
    durationMs: Number(track.durationMs || file?.durationMs || 0) || null,
    recordHistory: true,
  };
}

function applyFavoriteSetChange(current: Set<string>, ids: string[], starred: boolean) {
  const next = new Set(current);
  for (const favorite of ids) {
    if (starred) next.add(favorite);
    else next.delete(favorite);
  }
  return next;
}

function formatFavoriteErrorMessage(nextStarred: boolean, name: string, requestError: unknown) {
  const verb = nextStarred ? "add" : "remove";
  const prep = nextStarred ? "to" : "from";
  const detail = getApiErrorText(requestError, "message") || "Try again.";
  return `Could not ${verb} ${name || "this item"} ${prep} favorites. Nothing changed. ${detail}`;
}

function formatAlbumMatchMessage(
  albumTitle: string | null | undefined,
  result: {
    merged?: boolean;
    title?: string;
    releaseGroupMbid?: string | null;
    musicbrainzTitle?: string | null;
  },
) {
  const label = albumTitle || "Album";
  if (result.merged) return `Merged ${label} into ${result.title}`;
  if (result.releaseGroupMbid) {
    return `Matched ${label} to ${result.musicbrainzTitle || "MusicBrainz"}`;
  }
  return `Removed the match from ${label}`;
}

function buildAlbumShareInput(
  entity: LibraryAlbum,
  artist: LibraryArtist | null,
  album: LibraryAlbum | null,
) {
  return {
    payload: {
      kind: "album" as const,
      libraryAlbumId: entity.id,
      albumMbid: entity.releaseGroupMbid,
      artistMbid: artist?.mbid,
      title: entity.title,
      artistName: artist?.name || entity.albumArtist || album?.albumArtist,
    },
    label: entity.title,
  };
}

function buildTrackShareInput(
  entity: LibraryPageTrack,
  artist: LibraryArtist | null,
  album: LibraryAlbum | null,
) {
  return {
    payload: {
      kind: "track" as const,
      libraryTrackId: entity.id,
      libraryAlbumId: album?.id,
      trackMbid: entity.mbid,
      albumMbid: album?.releaseGroupMbid,
      artistMbid: trackArtistMbid(entity, album, artist),
      title: entity.title,
      artistName: entity.artistName || artist?.name || album?.albumArtist,
      albumTitle: album?.title,
    },
    label: entity.title,
  };
}

function buildLibraryShareInput(
  target: LibraryTarget,
  artist: LibraryArtist | null,
  album: LibraryAlbum | null,
) {
  if (target.kind === "artist") {
    const { entity } = target;
    return {
      payload: {
        kind: target.kind,
        libraryArtistId: entity.id,
        artistMbid: entity.mbid,
        artistName: entity.name,
      },
      label: entity.name,
    };
  }
  if (target.kind === "album") return buildAlbumShareInput(target.entity, artist, album);
  return buildTrackShareInput(target.entity, artist, album);
}

type LibraryData = LibraryViewLibrary;

type LibraryViewQueryKey = ReturnType<typeof libraryViewQueryOptions>["queryKey"];

const pageSize = LIBRARY_PAGE_SIZE;

type PlaylistTrackPayload = ReturnType<typeof buildStaticPlaylistTrackPayload>;

export const LIBRARY_SOURCE = { type: "native-library", id: "library", label: "Library" };

export type LibraryActions = ReturnType<typeof useLibraryActions>;

export function useLibraryActions({
  libraryQueryKey,
  library,
  favoriteIds,
  isPreviewLibrary,
  forcePreview = false,
  onRemoved,
}: {
  libraryQueryKey: LibraryViewQueryKey;
  library: LibraryData;
  favoriteIds: Set<string>;
  isPreviewLibrary: boolean;
  forcePreview?: boolean;
  onRemoved?: (removal: LibraryRemoval) => void;
}) {
  const previewQuery = forcePreview ? "?preview=1" : "";
  const { hasPermission, user } = useAuth();
  const toast = useToast();
  const shareLibrary = useLibraryShareAction();
  const pluginActions = usePluginActions();
  const pluginMenuItems: typeof pluginActions = (target, input) =>
    isPreviewLibrary ? [] : pluginActions(target, input);
  const { showError, showInfo, showSuccess } = toast;
  const {
    staticPlaylists,
    setStaticPlaylists,
    playlistsLoading,
    playlistsError,
    setPlaylistsError,
    loadStaticPlaylists,
  } = useStaticPlaylists();
  const {
    playQueue,
    startLibraryQueue,
    queueNext,
    addToQueue,
    currentTrack,
    isPlaying,
    isLoading,
    isStarting,
    isShuffleEnabled,
    togglePlayPause,
    matchesSource,
    updateQueueArtwork,
  } = useAudioQueue();
  const { lounge, role: loungeRole } = useLounge();
  const isRunning = isPlaying || isStarting;
  const getQueueItems = useQueueTrackActions();
  const startRadio = useStartRadio();
  const { byId: connectedFriendsById } = useConnectedFriendLibraries(!isPreviewLibrary);
  const { busyKey: friendCopyBusyKey, copyFromFriend } = useCopyFromFriend();

  const [pendingFavorite, setPendingFavorite] = useState<string | null>(null);
  const favoriteMutationInFlightRef = useRef(false);

  const [playlistSavingKey, setPlaylistSavingKey] = useState("");
  const [trackDownloadStates, setTrackDownloadStates] = useState<
    Record<string, TrackDownloadState>
  >({});
  const [albumResearchStates, setAlbumResearchStates] = useState<Record<string, boolean>>({});
  const [albumTagRefreshStates, setAlbumTagRefreshStates] = useState<Record<string, boolean>>({});
  const [artistTagRefreshStates, setArtistTagRefreshStates] = useState<Record<string, boolean>>({});
  const [trackResearchStates, setTrackResearchStates] = useState<Record<string, boolean>>({});
  const [manualReplacement, setManualReplacement] = useState<ManualSearchJob | null>(null);
  const [libraryRemoval, setLibraryRemoval] = useState<LibraryRemoval | null>(null);
  const [libraryInfo, setLibraryInfo] = useState<LibraryInfoState | null>(null);
  const [artworkEditor, setArtworkEditor] = useState<ArtworkEditorState | null>(null);
  const [matchAlbum, setMatchAlbum] = useState<{
    album: LibraryAlbum;
    artist: LibraryArtist | null;
  } | null>(null);
  const [matchTrack, setMatchTrack] = useState<{
    track: LibraryTrack;
    album: LibraryAlbum;
  } | null>(null);

  const [deleteFiles, setDeleteFiles] = useState(false);
  const [deletingLibraryEntity, setDeletingLibraryEntity] = useState(false);

  const setLibrary = useCallback(
    (updater: LibraryData | ((current: LibraryData) => LibraryData)) => {
      queryClient.setQueryData(libraryQueryKey, (current) => {
        if (!current && !forcePreview) return current;
        const previous = current?.library || (forcePreview ? libraryPreviewData : EMPTY_LIBRARY);
        const next = typeof updater === "function" ? updater(previous) : updater;
        if (current && next === previous) return current;
        return { ...(current || {}), library: next };
      });
    },
    [forcePreview, libraryQueryKey],
  );
  const setFavoriteIds = useCallback(
    (updater: Set<string> | ((current: Set<string>) => Set<string>)) => {
      queryClient.setQueryData(libraryQueryKey, (current) => {
        if (!current && !forcePreview) return current;
        const previous =
          current?.favoriteIds ||
          (forcePreview ? new Set(libraryPreviewFavorites) : new Set<string>());
        const next = typeof updater === "function" ? updater(previous) : updater;
        if (current && next === previous) return current;
        return { ...(current || {}), favoriteIds: next };
      });
    },
    [forcePreview, libraryQueryKey],
  );

  const artistsById = useMemo(
    () => new Map(library.artists.map((artist) => [String(artist.id), artist])),
    [library.artists],
  );
  const albumsById = useMemo(
    () => new Map(library.albums.map((album) => [String(album.id), album])),
    [library.albums],
  );
  const tracksById = useMemo(
    () => new Map(library.tracks.map((track) => [String(track.id), track])),
    [library.tracks],
  );

  const getAlbumTracks = useCallback(
    (album: LibraryAlbum | null | undefined) => getCachedAlbumTracks(album, tracksById),
    [tracksById],
  );

  const loadAlbumTracks = useCallback(
    async (album: LibraryAlbum | null | undefined) => {
      if (!album?.id) return [];
      const releaseGroupMbid = album.releaseGroupMbid || null;
      const result = await queryClient.fetchQuery({
        queryKey: queryKeys.libraryAlbumTracks(String(album.id), releaseGroupMbid),
        queryFn: async ({ signal }) => {
          const pages = [];
          for (let number = 1; ; number += 1) {
            const page = await getLibraryPage(
              {
                kind: "tracks",
                albumId: album.id,
                page: number,
                pageSize,
                availableOnly: false,
              },
              { signal },
            );
            pages.push(page);
            if (!page.hasMore || !page.tracks.length) break;
          }
          return {
            tracks: pages.flatMap((page) => (Array.isArray(page.tracks) ? page.tracks : [])),
            page: {
              ...pages[0],
              artists: pages.flatMap((page) => page.artists),
              albums: pages.flatMap((page) => page.albums),
            },
          };
        },
        staleTime: 5 * 60 * 1000,
      });
      const tracks = result.tracks;
      const page = result.page;
      setLibrary((current) => mergeAlbumTrackPageIntoLibrary(current, page, album.id, tracks));
      return tracks;
    },
    [setLibrary],
  );

  const getAlbumForTrack = useCallback(
    (track: LibraryPageTrack, albums = albumsById) => {
      const fileAlbumId = firstAvailableFile(track)?.albumId;
      const relation =
        track.albums.find((entry) => entry.albumId === fileAlbumId) || track.albums[0];
      return relation ? albums.get(String(relation.albumId)) : null;
    },
    [albumsById],
  );

  const getArtistForAlbum = useCallback(
    (album: LibraryAlbum | null | undefined, artists = artistsById) =>
      album ? artists.get(String(album.artistId)) : null,
    [artistsById],
  );

  const lookupWithPages = useCallback(
    (pages: LibraryPageResult[]) => ({
      albumsById: new Map<string, LibraryAlbum>([
        ...albumsById,
        ...pages.flatMap((page) => page.albums).map((album) => [String(album.id), album] as const),
      ]),
      artistsById: new Map<string, LibraryArtist>([
        ...artistsById,
        ...pages
          .flatMap((page) => page.artists)
          .map((artist) => [String(artist.id), artist] as const),
      ]),
    }),
    [albumsById, artistsById],
  );

  const getDefaultTrackPlaylistName = useCallback(
    (track: LibraryPageTrack) =>
      reserveUniquePlaylistName(
        staticPlaylists,
        `${track.artistName || getArtistForAlbum(getAlbumForTrack(track))?.name || "Artist"} Picks`,
      ),
    [getAlbumForTrack, getArtistForAlbum, staticPlaylists],
  );

  const savePlaylistTracks = useCallback(
    async (
      payloads: PlaylistTrackPayload[],
      target: PlaylistTarget,
      { key, label, defaultName }: Omit<SaveTracksOptions, "lookup">,
    ) => {
      setPlaylistSavingKey(key);
      setPlaylistsError("");
      try {
        if (target.mode === "new") {
          const name = String(target.name || "").trim() || defaultName;
          await parseResponse(
            staticPlaylistsClient["static-playlists"].$post({ json: { name, tracks: payloads } }),
          );
          showSuccess(`${label} saved to ${name}`);
        } else {
          const playlist = staticPlaylists.find((candidate) => candidate.id === target.playlistId);
          await parseResponse(
            staticPlaylistsClient["static-playlists"][":playlistId"].tracks.$post({
              param: { playlistId: encodeURIComponent(target.playlistId) },
              json: { tracks: payloads },
            }),
          );
          showSuccess(`${label} added to ${playlist?.name || "playlist"}`);
        }
        const nextPlaylists = await loadStaticPlaylists();
        if (nextPlaylists) setStaticPlaylists(nextPlaylists);
      } catch (requestError) {
        const message = getApiErrorMessage(requestError, "Failed to save to playlist");
        setPlaylistsError(message);
        showError(message);
      } finally {
        setPlaylistSavingKey("");
      }
    },
    [
      loadStaticPlaylists,
      setPlaylistsError,
      setStaticPlaylists,
      staticPlaylists,
      showError,
      showSuccess,
    ],
  );

  const saveLibraryTracksToPlaylist = useCallback(
    async (
      tracks: LibraryPageTrack[],
      target: PlaylistTarget,
      { lookup = null, ...options }: SaveTracksOptions,
    ) => {
      const payloads = tracks
        .map((track) => {
          const album = getAlbumForTrack(track, lookup?.albumsById);
          const artist = getArtistForAlbum(album, lookup?.artistsById);
          return buildPlaylistPayloadForTrack(track, album, artist);
        })
        .filter((payload) => payload.artistName && payload.trackName);
      if (!payloads.length) {
        showError(
          tracks.length === 1 ? "Track details are incomplete" : "No Library tracks to add",
        );
        return;
      }
      await savePlaylistTracks(payloads, target, options);
    },
    [getAlbumForTrack, getArtistForAlbum, savePlaylistTracks, showError],
  );

  const addLibraryTrackToPlaylist = useCallback(
    (track: LibraryPageTrack, target: PlaylistTarget) =>
      saveLibraryTracksToPlaylist([track], target, {
        key: String(track.id || ""),
        label: "Track",
        defaultName: getDefaultTrackPlaylistName(track),
      }),
    [getDefaultTrackPlaylistName, saveLibraryTracksToPlaylist],
  );

  const { removeTracks: removePlaylistTracks } = usePlaylistBulkActions();

  const removeLibraryTrackFromPlaylist = useCallback(
    (track: LibraryPageTrack, target: PlaylistRemoveTarget | null | undefined) => {
      if (!target?.playlistId || !target.jobId) return;
      const playlist = staticPlaylists.find((candidate) => candidate.id === target.playlistId);
      removePlaylistTracks({ id: target.playlistId, name: playlist?.name }, [
        { id: target.jobId, trackName: track.title },
      ]);
    },
    [removePlaylistTracks, staticPlaylists],
  );

  const canDeleteArtist = hasPermission("deleteArtist");
  const canDeleteAlbum = hasPermission("deleteAlbum");
  const canDeleteTrack = hasPermission("deleteTrack") || canDeleteAlbum;
  const canAddTracks = hasPermission("addAlbum");
  const canSearchManually = canAddTracks && hasPermission("accessPlaylists");
  const canChangeMonitoring = hasPermission("changeMonitoring");
  const canEditArtwork = !isPreviewLibrary && (canAddTracks || canChangeMonitoring);
  const { isAlbumDownloading, isTrackDownloading } = useActiveDownloads();
  const canEditArtistMbid = hasPermission("addArtist");
  const canMatchAlbum = !isPreviewLibrary && canAddTracks;

  const openArtworkEditor = useCallback(
    (
      kind: "album" | "track",
      entity: LibraryAlbum | LibraryPageTrack,
      currentArtwork: string | null | undefined,
      fallbackArtwork = "",
    ) => {
      setArtworkEditor({
        kind,
        id: entity.id,
        title: entity.title,
        currentArtwork: currentArtwork || "",
        hasCustomArtwork: Boolean(entity.customArtworkUrl),
        fallbackArtwork,
      });
    },
    [],
  );

  const handleArtworkSaved = useCallback(
    async (result: CustomArtworkResult) => {
      const editor = artworkEditor;
      if (editor) {
        const artwork = result.updatedAt
          ? getLibraryCustomArtworkUrl(editor.kind, editor.id, result.updatedAt)
          : editor.fallbackArtwork || null;
        updateQueueArtwork(
          editor.kind === "album" ? { libraryAlbumId: editor.id } : { libraryTrackId: editor.id },
          artwork,
          editor.kind === "track" && result.updatedAt ? "track" : "album",
        );
      }
      await invalidateLibraryViews();
      showSuccess("Artwork updated");
    },
    [artworkEditor, showSuccess, updateQueueArtwork],
  );

  const openLibraryRemoval = useCallback((target: LibraryTarget) => {
    setDeleteFiles(false);
    setLibraryRemoval(target);
  }, []);

  const removeLocalLibraryEntity = useCallback(
    (removal: LibraryRemoval) => {
      const entityId = String(removal.entity.id);
      setLibrary((current) => {
        if (removal.kind === "artist") {
          const removedAlbumIds = new Set(
            current.albums
              .filter((album) => String(album.artistId) === entityId)
              .map((album) => String(album.id)),
          );
          return {
            ...current,
            artists: current.artists.filter((artist) => String(artist.id) !== entityId),
            albums: current.albums.filter((album) => !removedAlbumIds.has(String(album.id))),
            tracks: current.tracks.filter(
              (track) =>
                !track.albums.some((relation) => removedAlbumIds.has(String(relation.albumId))),
            ),
          };
        }
        if (removal.kind === "album") {
          return {
            ...current,
            albums: current.albums.filter((album) => String(album.id) !== entityId),
            tracks: current.tracks.filter(
              (track) => !track.albums.some((relation) => String(relation.albumId) === entityId),
            ),
          };
        }
        return {
          ...current,
          tracks: current.tracks.filter((track) => String(track.id) !== entityId),
        };
      });
      void invalidateLibraryViews();
    },
    [setLibrary],
  );

  const handleLibraryRemovalConfirm = useCallback(async () => {
    if (!libraryRemoval || deletingLibraryEntity) return;
    const removal = libraryRemoval;
    const trackHasFile = removal.kind === "track" && Boolean(firstAvailableFile(removal.entity));
    setDeletingLibraryEntity(true);
    try {
      const artistRemains = isPreviewLibrary
        ? false
        : await deleteRemoteLibraryEntity(removal, deleteFiles);
      if (artistRemains) void invalidateLibraryViews();
      else removeLocalLibraryEntity(removal);
      setLibraryRemoval(null);
      showSuccess(formatRemovalSuccessMessage(removal, artistRemains, trackHasFile));
      onRemoved?.(removal);
    } catch (requestError) {
      showError(getApiErrorMessage(requestError, "Failed to update library"));
    } finally {
      setDeletingLibraryEntity(false);
    }
  }, [
    deleteFiles,
    deletingLibraryEntity,
    isPreviewLibrary,
    libraryRemoval,
    onRemoved,
    removeLocalLibraryEntity,
    showError,
    showSuccess,
  ]);

  const downloadMissingTrack = useCallback(
    async (track: LibraryPageTrack) => {
      if (firstAvailableFile(track) || isPreviewLibrary) return null;
      const album = getAlbumForTrack(track);
      const artist = getArtistForAlbum(album);
      const payload = buildTrackDownloadPayload(track, album, artist);
      if (!payload.artistName || !payload.trackName) {
        showError("Track details are incomplete");
        return null;
      }
      const key = trackDownloadIdentity(track, payload.trackName);
      setTrackDownloadStates((current) => ({
        ...current,
        [key]: { jobId: null, status: "submitting" },
      }));
      try {
        const result = await downloadTrackToLibrary(payload);
        if (result.alreadyOwned) {
          setTrackDownloadStates(({ [key]: _, ...rest }) => rest);
        } else {
          const status = "reused" in result && result.reused ? "moving" : "searching";
          setTrackDownloadStates((current) => ({
            ...current,
            [key]: { jobId: result.jobId || null, status },
          }));
        }
        showSuccess(formatTrackDownloadMessage(payload.trackName, result));
        return result;
      } catch (requestError) {
        setTrackDownloadStates(({ [key]: _, ...rest }) => rest);
        showError(getApiErrorMessage(requestError, "Failed to add track to library"));
        return null;
      }
    },
    [getAlbumForTrack, getArtistForAlbum, isPreviewLibrary, showError, showSuccess],
  );

  const handleReSearchLibraryTrack = useCallback(
    async (track: LibraryPageTrack, album: LibraryAlbum, { manual = false } = {}) => {
      if (!track.id || !album.id || isPreviewLibrary || !canAddTracks) return;
      const key = `${track.id}:${album.id}`;
      setTrackResearchStates((current) => ({ ...current, [key]: true }));
      try {
        if (manual) {
          setManualReplacement(
            await getLibraryTrackReplacementJob(track.id, { albumId: album.id }),
          );
        } else {
          await reSearchLibraryTrack(track.id, { albumId: album.id });
          showSuccess(`Queued a replacement search for ${track.title || "track"}`);
        }
      } catch (requestError) {
        showError(
          getApiErrorMessage(
            requestError,
            manual ? "Failed to start a manual search" : "Failed to queue a replacement search",
          ),
        );
      } finally {
        setTrackResearchStates((current) => {
          const { [key]: _, ...rest } = current;
          return rest;
        });
      }
    },
    [canAddTracks, isPreviewLibrary, showError, showSuccess],
  );

  const handleReSearchLibraryAlbum = async (album: LibraryAlbum) => {
    if (isPreviewLibrary || !canAddTracks) return;
    setAlbumResearchStates((current) => ({ ...current, [album.id]: true }));
    try {
      const result = await reSearchLibraryAlbum(album.id);
      showSuccess(
        result.queued
          ? `Queued replacement searches for ${album.title || "album"}`
          : "No tracks have a known source to re-search",
      );
    } catch (requestError) {
      showError(getApiErrorMessage(requestError, "Failed to queue album replacement searches"));
    } finally {
      setAlbumResearchStates(({ [album.id]: _, ...rest }) => rest);
    }
  };

  const reportTagRefresh = (
    retag: { updated: number; unchanged: string[]; failed: string[] },
    albums = 1,
  ) => {
    if (retag.updated > 0) {
      const tracks = `${retag.updated} track${retag.updated === 1 ? "" : "s"}`;
      const scope = albums > 1 ? ` across ${albums} albums` : "";
      const failures = retag.failed.length ? ` (${retag.failed.length} failed)` : "";
      showSuccess(`Updated tags on ${tracks}${scope}${failures}`);
      return;
    }
    if (retag.failed.length > 0) {
      showError(
        `Could not update tags on ${retag.failed.length} track${retag.failed.length === 1 ? "" : "s"}`,
      );
      return;
    }
    showInfo("No writable matched tracks needed tag updates");
  };

  const invalidateAfterTagRefresh = () => {
    clearLibraryPageCache();
    void invalidateLibraryViews();
    void queryClient.invalidateQueries({ queryKey: queryKeys.libraryAlbumTracksPrefix });
  };

  const handleRefreshAlbumTags = async (album: LibraryAlbum) => {
    if (isPreviewLibrary || !canAddTracks || !album.releaseGroupMbid) return;
    setAlbumTagRefreshStates((current) => ({ ...current, [album.id]: true }));
    try {
      const result = await refreshLibraryAlbumTags(album.id);
      invalidateAfterTagRefresh();
      reportTagRefresh(result.retag);
    } catch (requestError) {
      showError(getApiErrorMessage(requestError, "Failed to refresh album tags"));
    } finally {
      setAlbumTagRefreshStates(({ [album.id]: _, ...rest }) => rest);
    }
  };

  const handleRefreshArtistTags = async (artist: LibraryArtist) => {
    if (isPreviewLibrary || !canEditArtistMbid) return;
    setArtistTagRefreshStates((current) => ({ ...current, [artist.id]: true }));
    try {
      const result = await refreshLibraryArtistTags(artist.id);
      invalidateAfterTagRefresh();
      reportTagRefresh(result.retag, result.albums);
    } catch (requestError) {
      showError(getApiErrorMessage(requestError, "Failed to refresh artist tags"));
    } finally {
      setArtistTagRefreshStates(({ [artist.id]: _, ...rest }) => rest);
    }
  };

  const refreshArtistTagsMenuItem = (artist: LibraryArtist): LibraryMenuItem[] =>
    canEditArtistMbid &&
    !isPreviewLibrary &&
    artist.sources.includes("aurral") &&
    !isFriendOnlySources(artist.sources)
      ? [
          {
            id: "refresh-tags",
            label: "Refresh tags",
            icon: Tag,
            disabled: artistTagRefreshStates[artist.id] === true,
            onSelect: () => void handleRefreshArtistTags(artist),
          },
        ]
      : [];

  const albumAvailability = useCallback(
    (album: LibraryAlbum | null | undefined) => {
      const tracks = getAlbumTracks(album);
      const total = album?.trackCount || tracks.length || (album?.trackIds || []).length;
      const available =
        album?.availableTrackCount != null && tracks.length !== total
          ? album.availableTrackCount
          : tracks.filter((track) => firstAvailableFile(track)).length;
      return { total, available };
    },
    [getAlbumTracks],
  );

  const activityQueryKey = useMemo(() => queryKeys.libraryActivityRequests(user?.id), [user?.id]);

  const refreshLibraryActivity = useCallback(
    () => queryClient.invalidateQueries({ queryKey: activityQueryKey }),
    [activityQueryKey],
  );

  const patchLibraryTrack = useCallback(
    (trackId: string | number, patch: Partial<LibraryTrack>) => {
      const mark = (track: LibraryTrack) =>
        String(track.id) === String(trackId) ? { ...track, ...patch } : track;
      setLibrary((current) => ({ ...current, tracks: current.tracks.map(mark) }));
      queryClient.setQueriesData({ queryKey: queryKeys.libraryAlbumTracksPrefix }, (data) => {
        if (
          !data ||
          typeof data !== "object" ||
          !("tracks" in data) ||
          !Array.isArray(data.tracks)
        ) {
          return data;
        }
        return { ...data, tracks: data.tracks.map(mark) };
      });
      clearLibraryPageCache();
      void queryClient.invalidateQueries({ queryKey: queryKeys.libraryViewPrefix });
      refreshLibraryActivity();
    },
    [refreshLibraryActivity, setLibrary],
  );
  const updateTrackMonitoringState = useCallback(
    (trackId: string | number, result: MonitoringResult) =>
      patchLibraryTrack(trackId, { monitored: result.monitored !== false }),
    [patchLibraryTrack],
  );
  const trackMonitoring = useTrackMonitoring({
    canChange: canChangeMonitoring,
    onChanged: updateTrackMonitoringState,
  });
  const updateAlbumMonitoringState = useCallback(
    (albumId: string | number, result: MonitoringResult) => {
      const monitored = result.monitored === true;
      setLibrary((current) => ({
        ...current,
        albums: current.albums.map((entry) =>
          String(entry.id) === String(albumId)
            ? { ...entry, monitored, monitorMode: monitored ? "monitored" : "unmonitored" }
            : entry,
        ),
      }));
      clearLibraryPageCache();
      void invalidateLibraryViews();
      refreshLibraryActivity();
    },
    [refreshLibraryActivity, setLibrary],
  );
  const albumMonitoring = useAlbumListMonitoring({
    enabled: !isPreviewLibrary,
    canChange: canChangeMonitoring,
    onChanged: updateAlbumMonitoringState,
  });
  const [pendingArtistMonitoring, setPendingArtistMonitoring] = useState<{
    id: string | number;
    monitored: boolean;
  } | null>(null);
  const toggleArtistMonitoring = async (artist: LibraryArtist, nextMonitored: boolean) => {
    if (!artist.mbid || pendingArtistMonitoring) return;
    const name = artist.name || "this artist";
    const request = { monitoring: { monitored: nextMonitored } };
    setPendingArtistMonitoring({ id: artist.id, monitored: nextMonitored });
    try {
      const response = await updateLibraryArtist(artist.mbid, { ...request, artistName: name });
      showSuccess(describeArtistMonitoringChange({ name, request, response }));
      setLibrary((current) => ({
        ...current,
        artists: current.artists.map((entry) =>
          String(entry.id) === String(artist.id)
            ? {
                ...entry,
                managed: true,
                monitored: nextMonitored,
                metadata: { ...(entry.metadata ?? {}), monitored: nextMonitored },
              }
            : entry,
        ),
      }));
      clearLibraryPageCache();
      void queryClient.invalidateQueries({ queryKey: queryKeys.artistMonitoring(artist.mbid) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.libraryArtist(artist.mbid) });
      void invalidateLibraryViews();
      refreshLibraryActivity();
    } catch (error) {
      showError(
        `Could not change monitoring for ${name}. Nothing changed. ${describeMonitoringError(error, "Try again.")}`,
      );
    } finally {
      setPendingArtistMonitoring(null);
    }
  };
  const albumMonitoringMenuItem = (album: LibraryAlbum): LibraryMenuItem | null => {
    if (isFriendOnlySources(album.sources)) return null;
    return albumMonitoring.getMenuItem(album);
  };
  const artistMonitoringMenuItem = (artist: LibraryArtist): LibraryMenuItem | null => {
    if (
      isPreviewLibrary ||
      !canChangeMonitoring ||
      !artist.mbid ||
      isFriendOnlySources(artist.sources)
    ) {
      return null;
    }
    const savedMonitored = Boolean(
      artist.managed &&
      ("monitored" in artist ? artist.monitored === true : artist.metadata?.monitored === true),
    );
    const monitored =
      pendingArtistMonitoring && String(pendingArtistMonitoring.id) === String(artist.id)
        ? pendingArtistMonitoring.monitored
        : savedMonitored;
    return {
      id: "monitoring",
      label: monitored ? "Stop monitoring artist" : "Monitor artist",
      icon: monitored ? EyeOff : Eye,
      separatorBefore: true,
      disabled: pendingArtistMonitoring !== null,
      closeBeforeSelect: true,
      onSelect: () => void toggleArtistMonitoring(artist, !monitored),
    };
  };

  const buildPlayableTrack = useCallback(
    (track: LibraryPageTrack, lookup: LibraryLookup | null = null) => {
      const album = getAlbumForTrack(track, lookup?.albumsById);
      const artist = getArtistForAlbum(album, lookup?.artistsById);
      return buildPlayableLibraryTrack(track, album, artist);
    },
    [getAlbumForTrack, getArtistForAlbum],
  );

  const playableTracks = useCallback(
    (tracks: LibraryPageTrack[], lookup: LibraryLookup | null = null) => {
      const playable = tracks
        .map((track) => buildPlayableTrack(track, lookup))
        .filter((track) => track.src);
      if (!playable.length) showError("No playable tracks in this selection.");
      return playable;
    },
    [buildPlayableTrack, showError],
  );

  const playTracks = useCallback(
    (
      tracks: LibraryPageTrack[],
      startTrack: LibraryPageTrack | null = null,
      shuffle = false,
      lookup: LibraryLookup | null = null,
    ) => {
      const playable = playableTracks(tracks, lookup);
      if (!playable.length) return;
      playQueue(playable, {
        startTrackId: startTrack?.id ?? null,
        shuffle,
        source: LIBRARY_SOURCE,
      });
    },
    [playQueue, playableTracks],
  );

  const startServerLibraryQueue = useCallback(
    async (
      spec: LibraryQueueSpec,
      label: string,
      tracks: LibraryPageTrack[],
      playableStart: ReturnType<typeof buildPlayableTrack> | null,
      shuffle: boolean,
    ) => {
      const shouldShuffle = shuffle || isShuffleEnabled;
      const initialTracks = tracks
        .map((track) => buildPlayableTrack(track))
        .filter((track) => track.src);
      try {
        const started = await startLibraryQueue(spec, {
          label,
          shuffle: shouldShuffle,
          first: shouldShuffle && spec.partial ? playableStart : null,
          initialTracks,
          startTrackId: playableStart?.id ?? null,
        });
        if (!started) showError("No playable tracks in this selection.");
      } catch (requestError) {
        showError(getApiErrorText(requestError, "message") || "Failed to load tracks");
      }
    },
    [buildPlayableTrack, isShuffleEnabled, showError, startLibraryQueue],
  );

  const playLibraryQueue = useCallback(
    async (
      spec: LibraryQueueSpec,
      rawOptions: {
        label: string;
        tracks?: LibraryPageTrack[];
        shuffle?: boolean;
        startTrack?: LibraryPageTrack | null;
      },
    ) => {
      const tracks = rawOptions.tracks ?? [];
      const shuffle = rawOptions.shuffle ?? false;
      const startTrack = rawOptions.startTrack ?? null;
      if (isPreviewLibrary) {
        playTracks(tracks, startTrack, shuffle);
        return;
      }
      const playableStart = startTrack ? buildPlayableTrack(startTrack) : null;
      if (startTrack && !playableStart?.src) return;
      await startServerLibraryQueue(spec, rawOptions.label, tracks, playableStart, shuffle);
    },
    [buildPlayableTrack, isPreviewLibrary, playTracks, startServerLibraryQueue],
  );

  const loadArtistTracks = useCallback(
    async (artist: LibraryArtist) => {
      if (isPreviewLibrary) {
        return {
          tracks: library.albums
            .filter((album) => String(album.artistId) === String(artist.id))
            .flatMap(getAlbumTracks),
          lookup: null,
        };
      }
      const pages = [];
      for (let page = 1; ; page += 1) {
        const result = await getLibraryPage({
          kind: "tracks",
          artistId: artist.id,
          page,
          pageSize: LIBRARY_PAGE_SIZE,
          availableOnly: true,
        });
        pages.push(result);
        if (!result.hasMore) break;
      }
      const lookup = lookupWithPages(pages);
      const position = (track: LibraryTrack) => {
        const album = getAlbumForTrack(track, lookup.albumsById);
        const relation = track.albums.find((entry) => String(entry.albumId) === String(album?.id));
        return {
          released: album?.releaseDate || "",
          album: album?.title || "",
          disc: Number(relation?.discNumber || 0),
          number: Number(relation?.trackNumber || 0),
        };
      };
      const tracks = pages
        .flatMap((page) => (Array.isArray(page.tracks) ? page.tracks : []))
        .map((track) => ({ track, position: position(track) }))
        .sort(
          (left, right) =>
            left.position.released.localeCompare(right.position.released) ||
            left.position.album.localeCompare(right.position.album) ||
            left.position.disc - right.position.disc ||
            left.position.number - right.position.number,
        )
        .map(({ track }) => track);
      return { tracks, lookup };
    },
    [getAlbumForTrack, getAlbumTracks, isPreviewLibrary, library.albums, lookupWithPages],
  );

  const loadAlbumCollection = useCallback(
    async (album: LibraryAlbum) => ({ tracks: await loadAlbumTracks(album), lookup: null }),
    [loadAlbumTracks],
  );

  const withCollection = useCallback(
    async (
      load: () => Promise<LibraryCollection>,
      action: (collection: LibraryCollection) => unknown,
    ) => {
      let collection;
      try {
        collection = await load();
      } catch (requestError) {
        showError(getApiErrorText(requestError, "message") || "Failed to load tracks");
        return;
      }
      await action(collection);
    },
    [showError],
  );

  const playCollection = useCallback(
    (load: () => Promise<LibraryCollection>, shuffle = false) =>
      withCollection(load, ({ tracks, lookup }) => playTracks(tracks, null, shuffle, lookup)),
    [playTracks, withCollection],
  );

  const queueCollection = useCallback(
    (load: () => Promise<LibraryCollection>, position: "next" | "end") =>
      withCollection(load, ({ tracks, lookup }) => {
        const playable = playableTracks(tracks, lookup);
        if (!playable.length) return;
        const insert = position === "next" ? queueNext : addToQueue;
        if (insert(playable, { source: LIBRARY_SOURCE }) === "queued") {
          showSuccess(position === "next" ? "Playing next" : "Added to queue");
        }
      }),
    [addToQueue, playableTracks, queueNext, showSuccess, withCollection],
  );

  const toggleFavorite = useCallback(
    async (
      kind: "artist" | "album" | "song",
      entity: LibraryArtist | LibraryAlbum | LibraryPageTrack,
    ) => {
      const id = favoriteId(kind, entity);
      if (!id || id.endsWith(":") || favoriteMutationInFlightRef.current) return;
      const nextStarred = !favoriteIds.has(id);
      const applyFavorite = (ids: string[], starred: boolean) =>
        setFavoriteIds((current) => applyFavoriteSetChange(current, ids, starred));
      if (isPreviewLibrary) {
        applyFavorite([id], nextStarred);
        return;
      }
      const previous = favoriteIds;
      favoriteMutationInFlightRef.current = true;
      setPendingFavorite(id);
      applyFavorite([id], nextStarred);
      const name = "name" in entity ? entity.name : entity.title;
      try {
        const result = await updateLibraryFavorites([id], nextStarred);
        const changedIds = Array.isArray(result.changedIds) ? result.changedIds : [];
        applyFavorite(changedIds, nextStarred);
        if (!nextStarred) {
          showFavoriteRemoved(toast, {
            name,
            removed: result.removed,
            restore: () => applyFavorite(changedIds, true),
            revert: () => applyFavorite(changedIds, false),
            onRestored: () =>
              queryClient.invalidateQueries({ queryKey: queryKeys.libraryViewPrefix }),
          });
        }
      } catch (requestError) {
        setFavoriteIds(previous);
        showError(formatFavoriteErrorMessage(nextStarred, name, requestError));
      } finally {
        favoriteMutationInFlightRef.current = false;
        setPendingFavorite(null);
      }
    },
    [favoriteIds, isPreviewLibrary, setFavoriteIds, showError, toast],
  );

  const playTrack = useCallback(
    (
      track: LibraryPageTrack,
      context?: LibraryPageTrack[] | null,
      libraryQueue?: { spec: LibraryQueueSpec; label: string },
    ) => {
      const playable = buildPlayableTrack(track);
      if (!playable.src) return;
      if (String(currentTrack?.id) === String(playable.id) && matchesSource(LIBRARY_SOURCE)) {
        togglePlayPause();
        return;
      }
      if (libraryQueue) {
        void playLibraryQueue(libraryQueue.spec, {
          label: libraryQueue.label,
          tracks: context || [track],
          startTrack: track,
        });
        return;
      }
      playTracks(context || [track], track);
    },
    [
      buildPlayableTrack,
      currentTrack?.id,
      matchesSource,
      playLibraryQueue,
      playTracks,
      togglePlayPause,
    ],
  );

  function libraryArtistPath(artist: Pick<LibraryArtist, "id">): string;
  function libraryArtistPath(artist: Pick<LibraryArtist, "id"> | null | undefined): string | null;
  function libraryArtistPath(artist: Pick<LibraryArtist, "id"> | null | undefined) {
    return artist?.id ? "/library/artist/" + encodeURIComponent(artist.id) + previewQuery : null;
  }
  function libraryAlbumPath(album: LibraryAlbum): string;
  function libraryAlbumPath(album: LibraryAlbum | null | undefined): string | null;
  function libraryAlbumPath(album: LibraryAlbum | null | undefined) {
    return album?.id != null ? albumLink(album) + previewQuery : null;
  }

  const shareLibraryItem = (
    target: LibraryTarget,
    context?: { artist?: LibraryArtist | null; album?: LibraryAlbum | null },
  ) => {
    const { payload, label } = buildLibraryShareInput(
      target,
      context?.artist ?? null,
      context?.album ?? null,
    );
    shareLibrary(payload, label);
  };

  const shareMenuItem = (
    target: LibraryTarget,
    context?: { artist?: LibraryArtist | null; album?: LibraryAlbum | null },
  ) => ({
    id: "share",
    label: "Share",
    icon: Share,
    onSelect: () => shareLibraryItem(target, context),
    disabled: isPreviewLibrary,
  });

  const rescanMenuItem = (
    scope: { albumId: number } | { artistId: number },
    item: { title?: string | null; name?: string | null; sources?: string[] },
  ): LibraryMenuItem[] => {
    if (isPreviewLibrary) return [];
    if (!item.sources?.some((source) => source === "aurral" || source === "readonly")) return [];
    const label = item.title || item.name || "files";
    return [
      {
        id: "rescan",
        label: "Rescan files",
        icon: ScanSearch,
        closeBeforeSelect: true,
        onSelect: async () => {
          const rescan = trackLibraryRescan(label);
          try {
            const queued = await parseResponse(libraryClient.refresh.$post({ json: scope }));
            if (await waitForLibraryScan(queued.jobId, undefined, rescan.update))
              showSuccess(`Rescanned ${label}`);
          } catch (requestError) {
            showError(getApiErrorMessage(requestError, `Could not rescan ${label}`));
          } finally {
            rescan.end();
          }
        },
      },
    ];
  };

  const buildAlbumFriendCopyItems = (album: LibraryAlbum): LibraryMenuItem[] => {
    const friend = resolveEntityFriend(album, connectedFriendsById);
    if (!friend || !canAddTracks) return [];
    return [
      {
        id: "copy-from-friend",
        label: `Copy from @${friend.handle}`,
        icon: DownloadCloud,
        disabled: friendCopyBusyKey === String(album.id),
        onSelect: () =>
          void copyFromFriend({
            albumId: album.id,
            friendLibraryId: friend.id,
            label: album.title || "album",
          }),
      },
    ];
  };

  const buildAlbumManageItems = (
    album: LibraryAlbum,
    artist: LibraryArtist | null | undefined,
    friendOnly: boolean,
  ): LibraryMenuItem[] => {
    if (friendOnly) return [];
    return [
      ...(canEditArtwork
        ? [
            {
              id: "artwork",
              label: "Change artwork",
              icon: ImagePlus,
              onSelect: () =>
                openArtworkEditor(
                  "album",
                  album,
                  album.coverUrl || "",
                  album.defaultCoverUrl || "",
                ),
            },
          ]
        : []),
      ...(canMatchAlbum && !album.releaseTagged
        ? [
            {
              id: "match",
              label: "Match album",
              icon: Fingerprint,
              onSelect: () => setMatchAlbum({ album, artist: artist ?? null }),
            },
          ]
        : []),
      ...(canAddTracks &&
      !isPreviewLibrary &&
      album.sources.includes("aurral") &&
      Boolean(album.releaseGroupMbid)
        ? [
            {
              id: "refresh-tags",
              label: "Refresh tags",
              icon: Tag,
              disabled: albumTagRefreshStates[album.id] === true,
              onSelect: () => void handleRefreshAlbumTags(album),
            },
          ]
        : []),
      ...(canAddTracks && !isPreviewLibrary && album.sources.includes("aurral")
        ? [
            {
              id: "research",
              label: "Re-search",
              icon: RefreshCw,
              disabled: albumResearchStates[album.id] === true,
              onSelect: () => handleReSearchLibraryAlbum(album),
            },
          ]
        : []),
      ...rescanMenuItem({ albumId: album.id }, album),
    ];
  };

  const albumMenuItems = (
    album: LibraryAlbum,
    artist: LibraryArtist | null | undefined,
    {
      queueItems = [] as LibraryMenuItem[],
      addToPlaylistItem = null as LibraryMenuItem | null,
      monitoringItem = null as LibraryMenuItem | null,
      extra = [] as LibraryMenuItem[],
    } = {},
  ): LibraryMenuItem[] => {
    const friendOnly = isFriendOnlySources(album.sources);
    const manageItems = groupMenuItems(buildAlbumManageItems(album, artist, friendOnly), [
      monitoringItem,
    ]);
    const deleteItem: LibraryMenuItem | null =
      canDeleteAlbum && album.managed && !friendOnly
        ? {
            id: "delete",
            label: "Delete album…",
            icon: Trash2,
            danger: true,
            onSelect: () => openLibraryRemoval({ kind: "album", entity: album }),
          }
        : null;
    return groupMenuItems(
      queueItems,
      [
        addToPlaylistItem,
        ...buildAlbumFriendCopyItems(album),
        !friendOnly ? shareMenuItem({ kind: "album", entity: album }, { artist }) : null,
        {
          id: "info",
          label: "View info",
          icon: Info,
          onSelect: () => openLibraryInfo({ kind: "album", entity: album }, { artist }),
        },
        ...extra,
      ],
      [
        manageItems.length > 0
          ? {
              id: "manage",
              label: "Manage",
              icon: SlidersHorizontal,
              submenuItems: manageItems,
            }
          : null,
        ...pluginMenuItems("album", { albumId: album.id }),
        deleteItem,
      ],
    );
  };

  const collectionQueueItems = (
    load: () => Promise<LibraryCollection>,
    disabled = false,
    radio?: { seed: RadioSeed; label: string },
  ) =>
    loungeRole === "listener"
      ? [
          {
            id: "queue-add",
            label: "Add to Lounge",
            icon: ListEnd,
            disabled: disabled || !lounge?.guestQueueEnabled,
            onSelect: () => queueCollection(load, "end"),
          },
        ]
      : [
          {
            id: "queue-next",
            label: "Play next",
            icon: ListStart,
            disabled,
            onSelect: () => queueCollection(load, "next"),
          },
          {
            id: "queue-add",
            label: "Add to queue",
            icon: ListEnd,
            disabled,
            onSelect: () => queueCollection(load, "end"),
          },
          ...(radio
            ? [
                {
                  id: "radio",
                  label: "Start radio",
                  icon: Radio,
                  disabled,
                  onSelect: () => startRadio(radio.seed, { label: radio.label }),
                },
              ]
            : []),
        ];

  const collectionAddToPlaylistItem = ({
    key,
    label,
    defaultName,
    load,
  }: {
    key: string;
    label: string;
    defaultName: string;
    load: () => Promise<LibraryCollection>;
  }): LibraryMenuItem => ({
    id: "add-to-playlist",
    label: "Add to playlist",
    icon: Plus,
    submenuContent: ({ closeMenu }) => (
      <Suspense fallback={null}>
        <TrackPlaylistPickerContent
          playlists={staticPlaylists}
          loading={playlistsLoading}
          saving={playlistSavingKey === key}
          error={playlistsError}
          defaultNewPlaylistName={reserveUniquePlaylistName(staticPlaylists, defaultName)}
          onSelect={async (target: PlaylistTarget) => {
            await withCollection(load, ({ tracks, lookup }) =>
              saveLibraryTracksToPlaylist(
                tracks.filter((track) => firstAvailableFile(track)),
                target,
                { key, label, defaultName, lookup },
              ),
            );
            closeMenu();
          }}
        />
      </Suspense>
    ),
  });

  const albumAddToPlaylistItem = (album: LibraryAlbum, load: () => Promise<LibraryCollection>) =>
    collectionAddToPlaylistItem({
      key: "album:" + album.id,
      label: album.title || "Album",
      defaultName: album.title || "Album",
      load,
    });

  const openLibraryInfo = (
    target: LibraryTarget,
    context: Omit<LibraryInfoState, "kind" | "entity"> = {},
  ) => {
    setLibraryInfo({ ...target, ...context });
  };

  const discoverArtistState = (artist: LibraryArtist) => ({
    artistName: artist.name,
    inLibrary: true,
    libraryArtist: artist,
  });

  const resolveTrackResearchContext = (track: LibraryPageTrack) => {
    const researchFile = firstAvailableAurralFile(track);
    const relation = track.albums.find(
      (entry) => String(entry.albumId) === String(researchFile?.albumId),
    );
    const researchAlbum = relation ? albumsById.get(String(relation.albumId)) : null;
    const researchDisabled =
      isPreviewLibrary ||
      (researchAlbum != null && trackResearchStates[`${track.id}:${researchAlbum.id}`] === true);
    return { researchFile, researchAlbum, researchDisabled };
  };

  const isTrackAwaitingRelease = (
    album: LibraryAlbum | null | undefined,
    file: ReturnType<typeof firstAvailableFile>,
  ) =>
    !file &&
    Boolean(
      isAwaitingRelease({
        managed: album?.managed,
        monitored: getAlbumMonitoredState(album ?? null),
        releaseDate: album?.releaseDate,
      }),
    );

  const resolveTrackDownloadContext = (
    track: LibraryPageTrack,
    album: LibraryAlbum | null | undefined,
    artist: LibraryArtist | null | undefined,
    file: ReturnType<typeof firstAvailableFile>,
  ) => {
    const awaitingRelease = isTrackAwaitingRelease(album, file);
    const status = trackDownloadStates[trackDownloadIdentity(track)]?.status ?? "";
    const backgroundDownload =
      !file && isTrackDownloading({ ...track, artistName: artist?.name || track.artistName });
    const downloadPending = TRACK_DOWNLOAD_ACTIVE_STATUSES.has(status) || backgroundDownload;
    const downloadLabel = trackDownloadActionLabel(
      status || (backgroundDownload ? "downloading" : null),
    );
    return { awaitingRelease, downloadPending, downloadLabel };
  };

  const buildTrackResearchItems = (
    track: LibraryPageTrack,
    researchAlbum: LibraryAlbum | null | undefined,
    researchFile: ReturnType<typeof firstAvailableAurralFile>,
    researchDisabled: boolean,
  ): LibraryMenuItem[] => {
    if (!researchAlbum?.id || !researchFile || !canAddTracks) return [];
    if (canSearchManually) {
      return [
        {
          id: "research",
          label: "Re-search",
          icon: RefreshCw,
          disabled: researchDisabled,
          onSelect: () => handleReSearchLibraryTrack(track, researchAlbum),
        },
        {
          id: "research-manual",
          label: "Find a file manually",
          icon: Search,
          disabled: researchDisabled,
          onSelect: () => handleReSearchLibraryTrack(track, researchAlbum, { manual: true }),
        },
      ];
    }
    return [
      {
        id: "research",
        label: "Re-search",
        icon: RefreshCw,
        disabled: researchDisabled,
        onSelect: () => handleReSearchLibraryTrack(track, researchAlbum),
      },
    ];
  };

  const buildTrackFriendCopyItem = (
    track: LibraryPageTrack,
    album: LibraryAlbum | null | undefined,
    trackFriend: ReturnType<typeof resolveTrackFriend>,
    numericTrackId: number,
    friendCopyBusy: boolean,
  ): LibraryMenuItem[] => {
    if (!trackFriend || !album?.id || !canAddTracks || !Number.isSafeInteger(numericTrackId)) {
      return [];
    }
    return [
      {
        id: "copy-from-friend",
        label: `Copy from @${trackFriend.handle}`,
        icon: DownloadCloud,
        disabled: friendCopyBusy,
        onSelect: () =>
          void copyFromFriend({
            albumId: album.id,
            trackId: numericTrackId,
            friendLibraryId: trackFriend.id,
            label: track.title || "track",
          }),
      },
    ];
  };

  const buildTrackEditItems = (
    track: LibraryPageTrack,
    album: LibraryAlbum | null | undefined,
    trackFriend: ReturnType<typeof resolveTrackFriend>,
    researchAlbum: LibraryAlbum | null | undefined,
  ): LibraryMenuItem[] => [
    ...(canEditArtwork && !trackFriend
      ? [
          {
            id: "artwork",
            label: "Change artwork",
            icon: ImagePlus,
            onSelect: () =>
              openArtworkEditor(
                "track",
                track,
                track.artworkUrl || album?.coverUrl || "",
                album?.coverUrl || "",
              ),
          },
        ]
      : []),
    ...(canMatchAlbum && researchAlbum?.releaseGroupMbid
      ? [
          {
            id: "match",
            label: "Match track",
            icon: Fingerprint,
            onSelect: () => setMatchTrack({ track, album: researchAlbum }),
          },
        ]
      : []),
  ];

  const buildTrackDeleteItem = (
    track: LibraryPageTrack,
    file: ReturnType<typeof firstAvailableFile>,
  ): LibraryMenuItem | null => {
    if (!canDeleteTrack || (!hasDeletableTrackFile(track) && !hasAurralTrackFile(track))) {
      return null;
    }
    return {
      id: "delete",
      label: file ? "Delete track file…" : "Remove track from library…",
      icon: Trash2,
      danger: true,
      onSelect: () => openLibraryRemoval({ kind: "track", entity: track }),
    };
  };

  const buildFriendCopyButton = (
    track: LibraryPageTrack,
    album: LibraryAlbum | null | undefined,
    trackFriend: NonNullable<ReturnType<typeof resolveTrackFriend>>,
    numericTrackId: number,
    friendCopyBusy: boolean,
  ) => {
    if (!album?.id || !canAddTracks || !Number.isSafeInteger(numericTrackId)) return null;
    const label = track.title || "track";
    return (
      <TooltipButton
        className="native-library-track__download friend-copy-btn"
        data-slot={trackFriend.colorSlot}
        onClick={() =>
          void copyFromFriend({
            albumId: album.id,
            trackId: numericTrackId,
            friendLibraryId: trackFriend.id,
            label,
          })
        }
        disabled={friendCopyBusy}
        label={`Copy from @${trackFriend.handle}`}
        aria-label={`Copy ${label} from @${trackFriend.handle}`}
      >
        {friendCopyBusy ? (
          <DotLoader size="sm" label={null} />
        ) : (
          <DownloadCloud aria-hidden="true" />
        )}
      </TooltipButton>
    );
  };

  const buildTrackRowTrailing = ({
    track,
    album,
    file,
    awaitingRelease,
    downloadPending,
    downloadLabel,
    downloadTrack,
    trackFriend,
    hideFriendDot,
    numericTrackId,
    friendCopyBusy,
  }: {
    track: LibraryPageTrack;
    album: LibraryAlbum | null | undefined;
    file: ReturnType<typeof firstAvailableFile>;
    awaitingRelease: boolean;
    downloadPending: boolean;
    downloadLabel: string;
    downloadTrack: () => Promise<void>;
    trackFriend: ReturnType<typeof resolveTrackFriend>;
    hideFriendDot: boolean;
    numericTrackId: number;
    friendCopyBusy: boolean;
  }) => {
    if (!file && !awaitingRelease) {
      return (
        <TooltipButton
          className="native-library-track__download"
          onClick={downloadTrack}
          disabled={downloadPending}
          label={downloadLabel}
          aria-label={downloadLabel}
        >
          {downloadPending ? <DotLoader size="sm" label={null} /> : <Download aria-hidden="true" />}
        </TooltipButton>
      );
    }
    if (!trackFriend) return null;
    return (
      <span className="friend-track-trailing">
        {!hideFriendDot ? (
          <FriendSourceDot handle={trackFriend.handle} colorSlot={trackFriend.colorSlot} />
        ) : null}
        {buildFriendCopyButton(track, album, trackFriend, numericTrackId, friendCopyBusy)}
      </span>
    );
  };

  const buildTrackAddToPlaylistItem = (track: LibraryPageTrack): LibraryMenuItem => ({
    id: "add-to-playlist",
    label: "Add to playlist",
    icon: Plus,
    submenuContent: ({ closeMenu }) => (
      <Suspense fallback={null}>
        <TrackPlaylistPickerContent
          track={track}
          playlists={staticPlaylists}
          loading={playlistsLoading}
          saving={playlistSavingKey === String(track.id)}
          error={playlistsError}
          defaultNewPlaylistName={getDefaultTrackPlaylistName(track)}
          onSelect={async (target: PlaylistTarget) => {
            await addLibraryTrackToPlaylist(track, target);
            closeMenu();
          }}
          onRemove={async (target: PlaylistRemoveTarget) => {
            await removeLibraryTrackFromPlaylist(track, target);
            closeMenu();
          }}
        />
      </Suspense>
    ),
  });

  const buildTrackMonitoringItems = (
    track: LibraryPageTrack,
    album: LibraryAlbum | null | undefined,
    file: ReturnType<typeof firstAvailableFile>,
    downloadPending: boolean,
  ): LibraryMenuItem[] => {
    const aurral =
      (album?.managed && (!file || hasDeletableTrackFile(track))) ||
      hasAurralTrackFile(track) ||
      downloadPending;
    const item = trackMonitoring.getMenuItem(track, {
      aurral,
      hasFile: Boolean(file),
      downloadPending,
    });
    return item ? [item] : [];
  };

  const buildTrackDownloadMenuItems = (
    file: ReturnType<typeof firstAvailableFile>,
    awaitingRelease: boolean,
    downloadLabel: string,
    downloadPending: boolean,
    downloadTrack: () => Promise<void>,
  ): LibraryMenuItem[] => {
    if (file || awaitingRelease) return [];
    return [
      {
        id: "download",
        label: downloadLabel,
        icon: Download,
        onSelect: downloadTrack,
        disabled: isPreviewLibrary || downloadPending,
      },
    ];
  };

  const buildTrackRowMenuItems = ({
    track,
    album,
    artist,
    file,
    queueItems,
    trackFriend,
    numericTrackId,
    friendCopyBusy,
    trackNumber,
    artistLink,
    albumPath,
    researchAlbum,
    researchFile,
    researchDisabled,
    awaitingRelease,
    downloadLabel,
    downloadPending,
    downloadTrack,
  }: {
    track: LibraryPageTrack;
    album: LibraryAlbum | null | undefined;
    artist: LibraryArtist | null | undefined;
    file: ReturnType<typeof firstAvailableFile>;
    queueItems: LibraryMenuItem[];
    trackFriend: ReturnType<typeof resolveTrackFriend>;
    numericTrackId: number;
    friendCopyBusy: boolean;
    trackNumber: number | null | undefined;
    artistLink: string | null;
    albumPath: string | null;
    researchAlbum: LibraryAlbum | null | undefined;
    researchFile: ReturnType<typeof firstAvailableAurralFile>;
    researchDisabled: boolean;
    awaitingRelease: boolean;
    downloadLabel: string;
    downloadPending: boolean;
    downloadTrack: () => Promise<void>;
  }): LibraryMenuItem[] => {
    const manageItems = groupMenuItems(
      [
        ...buildTrackEditItems(track, album, trackFriend, researchAlbum),
        ...buildTrackResearchItems(track, researchAlbum, researchFile, researchDisabled),
      ],
      buildTrackMonitoringItems(track, album, file, downloadPending),
    );
    return groupMenuItems(
      queueItems,
      [
        buildTrackAddToPlaylistItem(track),
        ...buildTrackFriendCopyItem(track, album, trackFriend, numericTrackId, friendCopyBusy),
        ...buildTrackDownloadMenuItems(
          file,
          awaitingRelease,
          downloadLabel,
          downloadPending,
          downloadTrack,
        ),
        artistLink
          ? {
              id: "go-to-artist",
              label: "Go to artist",
              icon: User,
              to: artistLink,
            }
          : null,
        albumPath
          ? {
              id: "go-to-album",
              label: "Go to album",
              icon: Music,
              to: albumPath,
            }
          : null,
        !trackFriend ? shareMenuItem({ kind: "track", entity: track }, { artist, album }) : null,
        {
          id: "info",
          label: "View info",
          icon: Info,
          onSelect: () =>
            openLibraryInfo({ kind: "track", entity: track }, { artist, album, trackNumber }),
        },
      ],
      [
        manageItems.length > 0
          ? {
              id: "manage",
              label: "Manage",
              icon: SlidersHorizontal,
              submenuItems: manageItems,
            }
          : null,
        ...pluginMenuItems("track", { trackIds: [track.id] }),
        buildTrackDeleteItem(track, file),
      ],
    );
  };

  const resolveTrackRowContext = (track: LibraryPageTrack) => {
    const album = getAlbumForTrack(track);
    const artist = getArtistForAlbum(album);
    const file = firstAvailableFile(track);
    const trackFriend = resolveTrackFriend(track, album?.id ?? null, connectedFriendsById);
    const numericTrackId = typeof track.id === "number" ? track.id : Number(track.id);
    const friendCopyBusy =
      Boolean(album?.id && Number.isSafeInteger(numericTrackId)) &&
      friendCopyBusyKey === `${album?.id}:${numericTrackId}`;
    return { album, artist, file, trackFriend, numericTrackId, friendCopyBusy };
  };

  const resolveTrackRowNames = (
    track: LibraryPageTrack,
    album: LibraryAlbum | null | undefined,
    artist: LibraryArtist | null | undefined,
  ) => ({
    title: track.title || "Unknown Track",
    artistName: track.artistName || artist?.name || "Unknown Artist",
    albumName: album?.title || track.albumName || "Unknown Album",
    coverSrc: track.artworkUrl || album?.coverUrl || "",
  });

  const resolveTrackRowDisplay = (
    track: LibraryPageTrack,
    album: LibraryAlbum | null | undefined,
    artist: LibraryArtist | null | undefined,
    awaitingRelease: boolean,
  ) => {
    const names = resolveTrackRowNames(track, album, artist);
    const trackNumber = resolveTrackRelation(track, album)?.trackNumber;
    const albumPath = libraryAlbumPath(album);
    const artistLink = resolveTrackArtistLink(track, album, artist, libraryArtistPath);
    const time = formatDuration(trackDurationMs(track)) || (awaitingRelease ? "—" : "Unavailable");
    return { ...names, trackNumber, albumPath, artistLink, time };
  };

  const buildTrackRowBadge = (
    track: LibraryPageTrack,
    trackFriend: ReturnType<typeof resolveTrackFriend>,
  ) => {
    if (trackFriend || trackMonitoring.isMonitored(track)) return null;
    return (
      <span className="native-library-track__unmonitored" role="img" aria-label="Not monitored">
        <EyeOff aria-hidden="true" />
      </span>
    );
  };

  const buildLibraryTrackRow = (
    track: LibraryPageTrack,
    index: number,
    tracks: LibraryPageTrack[],
    libraryQueue?: { spec: LibraryQueueSpec; label: string },
    options?: { hideFriendDot?: boolean },
  ): TrackListRow => {
    const { album, artist, file, trackFriend, numericTrackId, friendCopyBusy } =
      resolveTrackRowContext(track);
    const { researchFile, researchAlbum, researchDisabled } = resolveTrackResearchContext(track);
    const { awaitingRelease, downloadPending, downloadLabel } = resolveTrackDownloadContext(
      track,
      album,
      artist,
      file,
    );
    const display = resolveTrackRowDisplay(track, album, artist, awaitingRelease);
    const active = String(currentTrack?.id) === String(track.id) && matchesSource(LIBRARY_SOURCE);
    const downloadTrack = () =>
      downloadMissingTrack(track).then((result) => {
        if (result?.monitored) updateTrackMonitoringState(track.id, result);
      });
    const queueItems = file
      ? getQueueItems(buildPlayableTrack(track), { source: LIBRARY_SOURCE })
      : [];
    const trackMenuItems = buildTrackRowMenuItems({
      track,
      album,
      artist,
      file,
      queueItems,
      trackFriend,
      numericTrackId,
      friendCopyBusy,
      trackNumber: display.trackNumber,
      artistLink: display.artistLink,
      albumPath: display.albumPath,
      researchAlbum,
      researchFile,
      researchDisabled,
      awaitingRelease,
      downloadLabel,
      downloadPending,
      downloadTrack,
    });
    return {
      key: track.id,
      number: index + 1,
      title: display.title,
      badge: buildTrackRowBadge(track, trackFriend),
      subtitle: display.artistName,
      artist: { label: display.artistName, to: display.artistLink },
      album: { label: display.albumName, to: display.albumPath },
      cover: { src: display.coverSrc, label: display.albumName, to: display.albumPath },
      time: display.time,
      timeMissing: !file,
      active,
      playing: active && isRunning,
      loading: active && isLoading,
      missing: !file,
      onPlay: file ? () => playTrack(track, tracks, libraryQueue) : null,
      trailing: buildTrackRowTrailing({
        track,
        album,
        file,
        awaitingRelease,
        downloadPending,
        downloadLabel,
        downloadTrack,
        trackFriend,
        hideFriendDot: options?.hideFriendDot ?? false,
        numericTrackId,
        friendCopyBusy,
      }),
      menu: {
        items: trackMenuItems,
        onMenuOpen: loadStaticPlaylists,
      },
      favorite: {
        active: favoriteIds.has(favoriteId("song", track)),
        pending: Boolean(pendingFavorite),
        onToggle: () => toggleFavorite("song", track),
      },
    };
  };

  const renderRemovalModal = () => {
    if (!libraryRemoval) return null;
    if (libraryRemoval.kind === "artist") {
      return (
        <Suspense fallback={null}>
          <DeleteArtistModal
            show
            artistName={libraryRemoval.entity.name}
            sources={libraryRemoval.entity.sources}
            deleteFiles={deleteFiles}
            onDeleteFilesChange={setDeleteFiles}
            onCancel={() => setLibraryRemoval(null)}
            onConfirm={handleLibraryRemovalConfirm}
            deleting={deletingLibraryEntity}
          />
        </Suspense>
      );
    }
    if (libraryRemoval.kind === "album") {
      return (
        <Suspense fallback={null}>
          <DeleteAlbumModal
            show
            title={libraryRemoval.entity.title}
            deleteFiles={deleteFiles}
            onDeleteFilesChange={setDeleteFiles}
            onCancel={() => setLibraryRemoval(null)}
            onConfirm={handleLibraryRemovalConfirm}
            removing={deletingLibraryEntity}
          />
        </Suspense>
      );
    }
    return (
      <Suspense fallback={null}>
        <DeleteTrackModal
          show
          title={libraryRemoval.entity.title}
          hasFile={Boolean(firstAvailableFile(libraryRemoval.entity))}
          onCancel={() => setLibraryRemoval(null)}
          onConfirm={handleLibraryRemovalConfirm}
          deleting={deletingLibraryEntity}
        />
      </Suspense>
    );
  };

  const renderArtworkEditorModal = () => {
    if (!artworkEditor) return null;
    const param = {
      kind: artworkEditor.kind,
      id: encodeURIComponent(artworkEditor.id),
    };
    return (
      <Suspense fallback={null}>
        <ArtworkEditorModal
          open
          title={artworkEditor.title || "Library item"}
          currentArtwork={artworkEditor.currentArtwork}
          hasCustomArtwork={artworkEditor.hasCustomArtwork}
          onClose={() => setArtworkEditor(null)}
          onUpload={(file) =>
            parseResponse(
              libraryArtworkClient.artwork[":kind"][":id"].$put(
                { param },
                {
                  init: { body: file },
                  headers: { "Content-Type": file.type || "application/octet-stream" },
                },
              ),
            )
          }
          onSaveUrl={(url) =>
            parseResponse(
              libraryArtworkClient.artwork[":kind"][":id"].url.$put({ param, json: { url } }),
            )
          }
          onRemove={() =>
            parseResponse(libraryArtworkClient.artwork[":kind"][":id"].$delete({ param }))
          }
          onSaved={handleArtworkSaved}
        />
      </Suspense>
    );
  };

  const renderMatchModals = () => (
    <>
      {matchAlbum ? (
        <Suspense fallback={null}>
          <AlbumMatchModal
            key={matchAlbum.album.id}
            album={matchAlbum.album}
            artist={matchAlbum.artist}
            onClose={() => setMatchAlbum(null)}
            onSaved={(result) => {
              setMatchAlbum(null);
              void invalidateLibraryViews();
              showSuccess(formatAlbumMatchMessage(matchAlbum.album.title, result));
            }}
          />
        </Suspense>
      ) : null}
      {matchTrack ? (
        <Suspense fallback={null}>
          <TrackMatchModal
            key={matchTrack.track.id}
            track={matchTrack.track}
            album={matchTrack.album}
            onClose={() => setMatchTrack(null)}
            onSaved={(result) => {
              setMatchTrack(null);
              void invalidateLibraryViews();
              showSuccess(`Matched ${matchTrack.track.title || "Track"} to ${result.title}`);
            }}
          />
        </Suspense>
      ) : null}
    </>
  );

  const renderModals = () => (
    <>
      {trackMonitoring.dialog}
      {albumMonitoring.dialog}
      {manualReplacement ? (
        <Suspense fallback={null}>
          <ManualMissingSearchModal
            job={manualReplacement}
            mode="replacement"
            onClose={() => setManualReplacement(null)}
            onQueued={(job) => {
              showSuccess(`Replacing ${job.trackName || "selected track"}`);
              refreshLibraryActivity();
            }}
          />
        </Suspense>
      ) : null}
      {renderRemovalModal()}
      {libraryInfo ? (
        <Suspense fallback={null}>
          <LibraryInfoModal item={libraryInfo} onClose={() => setLibraryInfo(null)} />
        </Suspense>
      ) : null}
      {renderArtworkEditorModal()}
      {renderMatchModals()}
    </>
  );

  return {
    setLibrary,
    artistsById,
    albumsById,
    getAlbumTracks,
    loadAlbumTracks,
    getAlbumForTrack,
    getArtistForAlbum,
    lookupWithPages,
    albumAvailability,
    staticPlaylists,
    playlistsLoading,
    playlistsError,
    loadStaticPlaylists,
    playlistSavingKey,
    savePlaylistTracks,
    canDeleteArtist,
    canAddTracks,
    canChangeMonitoring,
    canEditArtistMbid,
    isAlbumDownloading,
    openLibraryRemoval,
    openLibraryInfo,
    trackDownloadStates,
    setTrackDownloadStates,
    activityQueryKey,
    refreshLibraryActivity,
    currentTrack,
    isRunning,
    isShuffleEnabled,
    togglePlayPause,
    matchesSource,
    playTracks,
    playLibraryQueue,
    loadAlbumCollection,
    loadArtistTracks,
    playCollection,
    pendingFavorite,
    toggleFavorite,
    libraryArtistPath,
    libraryAlbumPath,
    shareMenuItem,
    pluginMenuItems,
    rescanMenuItem,
    refreshArtistTagsMenuItem,
    albumMenuItems,
    albumMonitoringMenuItem,
    artistMonitoringMenuItem,
    collectionQueueItems,
    collectionAddToPlaylistItem,
    albumAddToPlaylistItem,
    discoverArtistState,
    buildLibraryTrackRow,
    renderModals,
  };
}
