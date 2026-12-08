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
import { trackDownloadActionLabel } from "../../utils/trackDownloadLabel.ts";
import { releaseTrackId } from "./mergeAlbumTracks.ts";
import type { useLibraryActions } from "../library/useLibraryActions.tsx";
import { TrackPlaylistSubmenu, type PlaylistSelection } from "../../components/TrackPlaylistMenu";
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

function getReleaseTrackDownloadState(downloading: boolean, submitting: boolean) {
  if (downloading) return "downloading" as const;
  if (submitting) return "submitting" as const;
  return null;
}

function ReleaseTrackTrailing({
  isOwned,
  awaitingRelease,
  busy,
  downloadLabel,
  title,
  onDownload,
}: {
  isOwned: boolean;
  awaitingRelease: boolean;
  busy: boolean;
  downloadLabel: string;
  title: string;
  onDownload: () => void;
}) {
  if (isOwned) return <OwnedTrackMark />;
  if (awaitingRelease) return null;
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
      previewOnly: Boolean(track.preview_url),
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

  const buildMenuItems = (params: {
    track: ReleaseGroupTrack;
    index: number;
    id: string;
    isOwned: boolean;
    downloading: boolean;
    busy: boolean;
    downloadLabel: string;
    membershipTrack: ReturnType<typeof releaseTrackPayload>;
  }) => {
    const queueItems = params.track.preview_url
      ? getQueueItems(preview.normalizeTrack(params.track, params.index), {
          source: playbackSource,
        })
      : [];
    if (params.isOwned || awaitingRelease) return queueItems;
    return [
      ...queueItems,
      {
        id: "add-library",
        label: params.downloadLabel,
        icon: params.downloading ? DownloadingIcon : Download,
        separatorBefore: queueItems.length > 0,
        disabled: params.busy,
        onSelect: () => addTrackToLibrary(params.membershipTrack, params.id),
      },
    ];
  };

  const buildReleaseTrackRow = (
    track: ReleaseGroupTrack,
    index: number,
    { key, number }: { key: string; number: number },
  ): TrackListRow => {
    const id = releaseTrackId(track, preview.trackKey, index);
    const title = track.title || track.trackName || "Unknown Track";
    const isOwned = isOwnedReleaseTrack(track);
    const membershipTrack = releaseTrackPayload(release, track, artistName, artistMbid);
    const creditText = track.credits?.length ? formatArtistCredit(track.credits) : null;
    const playlistTrack = {
      ...membershipTrack,
      artistName: albumTrackArtist(artistName, artistMbid, creditText),
    };
    const isActiveTrackDownload =
      albumDownloading || isTrackDownloading(track) || isTrackDownloading(membershipTrack);
    const downloading = !isOwned && isActiveTrackDownload;
    const submitting = savingKeys.has(id);
    const busy = downloading || submitting;
    const downloadLabel = trackDownloadActionLabel(
      getReleaseTrackDownloadState(downloading, submitting),
    );
    const items = buildMenuItems({
      track,
      index,
      id,
      isOwned,
      downloading,
      busy,
      downloadLabel,
      membershipTrack,
    });
    const lastItem = items.at(-1);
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
          awaitingRelease={awaitingRelease}
          busy={busy}
          downloadLabel={downloadLabel}
          title={title}
          onDownload={() => void addTrackToLibrary(membershipTrack, id)}
        />
      ),
      menu: {
        items,
        ...(lastItem && { additionalItemsAfter: lastItem.id }),
        onMenuOpen: playlists.loadStaticPlaylists,
        renderAdditionalItems: ({ closeMenu }) => (
          <>
            {items.length ? <div className="native-library-item-menu__separator" /> : null}
            <TrackPlaylistSubmenu
              label="Add to playlist"
              icon={Plus}
              track={playlistTrack}
              playlists={playlists.staticPlaylists}
              loading={playlists.playlistsLoading}
              saving={playlists.playlistSavingKey === id}
              error={playlists.playlistsError}
              defaultNewPlaylistName={defaultPlaylistName}
              onSelect={(target: PlaylistSelection) => {
                if (!playlistTrack.artistName || !playlistTrack.trackName) {
                  showError("Track details are incomplete");
                  return;
                }
                void playlists.savePlaylistTracks([playlistTrack], target, {
                  key: id,
                  label: "Track",
                  defaultName: defaultPlaylistName,
                });
              }}
              onClose={closeMenu}
              toggleOnClick
            />
          </>
        ),
      },
    };
  };

  return { buildReleaseTrackRow };
}
