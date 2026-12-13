import { useCallback, useMemo } from "react";
import { Download, Plus } from "../../components/icons";
import { DotLoader, DownloadingIcon } from "../../components/DotLoader";
import SearchLibraryCheck from "../../components/SearchLibraryCheck";
import TooltipButton from "../../components/TooltipButton";
import type { TrackListRow } from "../../components/TrackList";
import { useAudioQueue } from "../../contexts/audioQueueContext";
import { useToast } from "../../contexts/ToastContext";
import { useActiveDownloads } from "../../hooks/useActiveDownloads";
import { useAddTrackToLibrary } from "../../hooks/useAddTrackToLibrary";
import {
  useAlbumTrackListToolbar,
  type PlaybackSource,
} from "../../hooks/useAlbumTrackListToolbar";
import { useQueueTrackActions } from "../../hooks/useQueueTrackActions";
import type { ReleaseGroupTrack } from "../../utils/api/endpoints/artists.ts";
import { normalizePreviewTrack } from "../../utils/audioQueue";
import { type ReleaseGroup } from "../ArtistDetails/utils";
import { formatDuration } from "../library/libraryShared.tsx";
import { trackAddLabel } from "../../utils/trackDownloadLabel.ts";
import { firstAvailableFile, type LibraryTrack } from "../../utils/libraryPageData.ts";
import { releaseTrackId, type MergedAlbumTrack } from "./mergeAlbumTracks.ts";
import type { useLibraryActions } from "../library/useLibraryActions.tsx";
import {
  TrackPlaylistPickerContent,
  type PlaylistSelection,
} from "../../components/TrackPlaylistMenu";
import { groupMenuItems, type LibraryMenuItem } from "../../components/LibraryItemMenu";
import type { MusicMenu } from "../../components/MusicItemMenu";
import { trackCountLabel } from "../../utils/playlistTrackChanges.ts";
import {
  buildStaticPlaylistTrackPayload,
  reserveUniquePlaylistName,
} from "../../utils/staticPlaylists.ts";
import { albumTrackArtist, formatArtistCredit } from "../../../../lib/artistCredit.ts";

export function OwnedTrackMark() {
  return (
    <span className="native-library-track__owned">
      <SearchLibraryCheck size="discover" />
    </span>
  );
}

const hasTrackId = (ids: ReadonlySet<string> | undefined, track: ReleaseGroupTrack) => {
  if (!ids) return false;
  return [track.mbid, track.id].some((id) => Boolean(id) && ids.has(String(id)));
};

const releaseMetadataFields = (release: ReleaseGroup | null | undefined) => ({
  albumName: release?.title || "",
  albumMbid: release?.id || "",
  releaseYear: String(release?.["first-release-date"] || "").slice(0, 4),
});

export const releaseTrackPayload = (
  release: ReleaseGroup | null | undefined,
  track: ReleaseGroupTrack,
  artistName: string,
  artistMbid: string | null | undefined,
) =>
  buildStaticPlaylistTrackPayload({
    ...releaseMetadataFields(release),
    artistName: artistName || "",
    trackName: track.trackName || track.title || "",
    artistMbid: artistMbid || "",
    releaseMbid: track.releaseMbid,
    trackMbid: track.mbid || track.id || "",
    durationMs: track.length,
    trackNumber: track.trackNumber,
    discNumber: track.discNumber,
    reason: null,
  });

function buildPreviewDownloadPayload(params: {
  awaitingRelease: boolean;
  owned: boolean;
  release: ReleaseGroup | null | undefined;
  track: ReleaseGroupTrack;
  artistName: string;
  artistMbid: string | null | undefined;
}) {
  if (params.awaitingRelease || params.owned) return null;
  return releaseTrackPayload(params.release, params.track, params.artistName, params.artistMbid);
}

function ReleaseTrackTrailing({
  isOwned,
  canDownload,
  busy,
  downloadLabel,
  title,
  onDownload,
}: {
  isOwned: boolean;
  canDownload: boolean;
  busy: boolean;
  downloadLabel: string;
  title: string;
  onDownload: () => void;
}) {
  if (isOwned) return <OwnedTrackMark />;
  if (!canDownload) return null;
  return (
    <TooltipButton
      className="native-library-track__download"
      onClick={onDownload}
      disabled={busy}
      label={downloadLabel}
      aria-label={`${downloadLabel}: ${title}`}
    >
      {busy ? <DotLoader size="sm" label={null} /> : <Download aria-hidden="true" />}
    </TooltipButton>
  );
}

export function useReleasePreviewQueue({
  release,
  trackKey,
  tracks,
  artistName,
  artistMbid,
  artwork,
  playbackSource,
  ownedTrackMbids,
  awaitingRelease = false,
  creditFor = () => null,
}: {
  release: ReleaseGroup | null | undefined;
  trackKey: string | undefined;
  tracks: ReleaseGroupTrack[];
  artistName: string;
  artistMbid: string | null | undefined;
  artwork: string | null | undefined;
  playbackSource: PlaybackSource | null;
  ownedTrackMbids?: readonly string[];
  awaitingRelease?: boolean;
  creditFor?: (track: ReleaseGroupTrack) => string | null;
}) {
  const ownedIds = useMemo(() => new Set((ownedTrackMbids || []).map(String)), [ownedTrackMbids]);
  const isOwned = useCallback(
    (track: ReleaseGroupTrack) => hasTrackId(ownedIds, track),
    [ownedIds],
  );
  const normalizeTrack = useCallback(
    (track: ReleaseGroupTrack, index: number) => {
      const releaseMeta = releaseMetadataFields(release);
      return normalizePreviewTrack(
        {
          id: releaseTrackId(track, trackKey, index),
          title: track.title || track.trackName,
          preview_url: track.preview_url,
        },
        creditFor(track) || artistName,
        {
          album: releaseMeta.albumName,
          artwork: artwork || null,
          artistMbid: artistMbid || undefined,
          albumMbid: releaseMeta.albumMbid,
          trackMbid: track.mbid || null,
          durationMs: track.length ?? null,
          download: buildPreviewDownloadPayload({
            awaitingRelease,
            owned: isOwned(track),
            release,
            track,
            artistName,
            artistMbid,
          }),
        },
      );
    },
    [artistMbid, artistName, artwork, awaitingRelease, creditFor, isOwned, release, trackKey],
  );
  const getQueueTracks = useCallback(
    () =>
      tracks
        .map((track, index) => (track.preview_url ? normalizeTrack(track, index) : null))
        .filter((track) => track !== null),
    [normalizeTrack, tracks],
  );
  const toolbar = useAlbumTrackListToolbar({ getQueueTracks, playbackSource });
  const { currentTrack, isPlaying, isLoading, isStarting, playTrack, togglePlayPause } =
    useAudioQueue();
  const previewTrack = useCallback(
    (track: ReleaseGroupTrack, index: number) => {
      const normalized = normalizeTrack(track, index);
      if (!normalized.src) return;
      if (currentTrack?.id === normalized.id) {
        togglePlayPause();
        return;
      }
      playTrack(normalized, { source: playbackSource, queue: getQueueTracks() });
    },
    [currentTrack?.id, getQueueTracks, normalizeTrack, playTrack, playbackSource, togglePlayPause],
  );
  const previewPlayback = (track: ReleaseGroupTrack, index: number) => {
    const isCurrent = currentTrack?.id === releaseTrackId(track, trackKey, index);
    return {
      active: isCurrent,
      playing: isCurrent && (isPlaying || isStarting),
      loading: isCurrent && isLoading,
      onPlay: track.preview_url ? () => previewTrack(track, index) : null,
      previewOnly: Boolean(track.preview_url) || !awaitingRelease,
    };
  };
  return {
    ...toolbar,
    trackKey,
    normalizeTrack,
    getQueueTracks,
    previewTrack,
    previewPlayback,
    isOwned,
    awaitingRelease,
    creditFor,
  };
}

export function useReleaseTracks({
  release,
  artistName,
  artistMbid,
  preview,
  playbackSource,
  albumDownloading,
  playlists,
}: {
  release: ReleaseGroup;
  artistName: string;
  artistMbid: string | null;
  preview: ReturnType<typeof useReleasePreviewQueue>;
  playbackSource: PlaybackSource;
  albumDownloading: boolean;
  playlists: ReturnType<typeof useLibraryActions>;
}) {
  const { awaitingRelease, isOwned: isOwnedReleaseTrack } = preview;
  const { showError } = useToast();
  const { isTrackDownloading } = useActiveDownloads();
  const getQueueItems = useQueueTrackActions();
  const { savingKeys, addTrackToLibrary } = useAddTrackToLibrary();

  const defaultPlaylistName = reserveUniquePlaylistName(
    playlists.staticPlaylists,
    `${artistName || "Artist"} Picks`,
  );

  const playlistTrackFor = (track: ReleaseGroupTrack) => {
    const membershipTrack = releaseTrackPayload(release, track, artistName, artistMbid);
    const creditText = track.credits?.length ? formatArtistCredit(track.credits) : null;
    return {
      membershipTrack,
      playlistTrack: {
        ...membershipTrack,
        artistName: albumTrackArtist(artistName, artistMbid, creditText),
      },
    };
  };

  const addToPlaylistItem = (
    tracks: ReturnType<typeof releaseTrackPayload>[],
    { key, label }: { key: string; label: string },
  ): LibraryMenuItem | null => {
    if (!playlists.canUsePlaylists) return null;
    return {
      id: "add-to-playlist",
      label: "Add to playlist",
      icon: Plus,
      submenuContent: ({ closeMenu }) => (
        <TrackPlaylistPickerContent
          track={tracks.length === 1 ? tracks[0] : null}
          playlists={playlists.staticPlaylists}
          loading={playlists.playlistsLoading}
          saving={playlists.playlistSavingKey === key}
          error={playlists.playlistsError}
          defaultNewPlaylistName={defaultPlaylistName}
          onSelect={async (target: PlaylistSelection) => {
            const complete = tracks.filter((track) => track.artistName && track.trackName);
            if (!complete.length) {
              showError("Track details are incomplete");
              return;
            }
            await playlists.savePlaylistTracks(complete, target, {
              key,
              label,
              defaultName: defaultPlaylistName,
            });
            closeMenu();
          }}
        />
      ),
    };
  };

  const previewQueueItems = (entries: { track: ReleaseGroupTrack; index: number }[]) =>
    getQueueItems(
      entries.flatMap(({ track, index }) =>
        track.preview_url ? [preview.normalizeTrack(track, index)] : [],
      ),
      { source: playbackSource },
    );

  const buildMenuItems = (params: {
    track: ReleaseGroupTrack;
    index: number;
    id: string;
    isOwned: boolean;
    downloading: boolean;
    busy: boolean;
    downloadLabel: string;
    membershipTrack: ReturnType<typeof releaseTrackPayload>;
    playlistTrack: ReturnType<typeof releaseTrackPayload>;
  }) =>
    groupMenuItems(previewQueueItems([params]), [
      addToPlaylistItem([params.playlistTrack], { key: params.id, label: "Track" }),
      !params.isOwned && !awaitingRelease && playlists.canAddTracks
        ? {
            id: "add-library",
            label: params.downloadLabel,
            icon: params.downloading ? DownloadingIcon : Download,
            disabled: params.busy,
            onSelect: () => addTrackToLibrary(params.membershipTrack, params.id),
          }
        : null,
    ]);

  const selectionMenu =
    (entries: MergedAlbumTrack<LibraryTrack, ReleaseGroupTrack>[]) =>
    (keys: TrackListRow["key"][]): MusicMenu | null => {
      const wanted = new Set(keys.map(String));
      const picked = entries.filter((entry) => wanted.has(entry.key));
      if (!picked.length) return null;
      const playable = picked.flatMap(({ libraryTrack }) =>
        libraryTrack && firstAvailableFile(libraryTrack) ? [libraryTrack] : [],
      );
      if (playable.length === picked.length) return playlists.playableSelectionMenu(playable);
      const tracks = picked.flatMap(({ libraryTrack, releaseTrack }) => {
        if (libraryTrack) return [playlists.libraryPlaylistTrack(libraryTrack)];
        return releaseTrack ? [playlistTrackFor(releaseTrack).playlistTrack] : [];
      });
      const playlistItem = addToPlaylistItem(tracks, {
        key: "selection",
        label: trackCountLabel(tracks.length),
      });
      if (playable.length) return playlists.playableSelectionMenu(playable, playlistItem);
      const previews = picked.flatMap(({ releaseTrack, releaseIndex }) =>
        releaseTrack ? [{ track: releaseTrack, index: releaseIndex }] : [],
      );
      return {
        items: groupMenuItems(previewQueueItems(previews), [playlistItem]),
        onMenuOpen: playlists.loadStaticPlaylists,
      };
    };

  const buildReleaseTrackRow = (
    track: ReleaseGroupTrack,
    index: number,
    { key, number }: { key: string; number: number },
  ): TrackListRow => {
    const id = releaseTrackId(track, preview.trackKey, index);
    const title = track.title || track.trackName || "Unknown Track";
    const isOwned = isOwnedReleaseTrack(track);
    const { membershipTrack, playlistTrack } = playlistTrackFor(track);
    const isActiveTrackDownload =
      albumDownloading || isTrackDownloading(track) || isTrackDownloading(membershipTrack);
    const downloading = !isOwned && isActiveTrackDownload;
    const submitting = savingKeys.has(id);
    const busy = downloading || submitting;
    const downloadLabel = trackAddLabel(downloading, submitting);
    const items = buildMenuItems({
      track,
      index,
      id,
      isOwned,
      downloading,
      busy,
      downloadLabel,
      membershipTrack,
      playlistTrack,
    });
    return {
      key,
      number,
      title,
      subtitle: preview.creditFor(track),
      time: formatDuration(track.length) || "—",
      missing: !isOwned,
      ...preview.previewPlayback(track, index),
      trailing: (
        <ReleaseTrackTrailing
          isOwned={isOwned}
          canDownload={!awaitingRelease && playlists.canAddTracks}
          busy={busy}
          downloadLabel={downloadLabel}
          title={title}
          onDownload={() => void addTrackToLibrary(membershipTrack, id)}
        />
      ),
      menu: items.length ? { items, onMenuOpen: playlists.loadStaticPlaylists } : undefined,
    };
  };

  return { buildReleaseTrackRow, selectionMenu };
}
