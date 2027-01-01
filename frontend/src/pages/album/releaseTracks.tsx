import { useTasteMenuItem } from "../../hooks/useTasteMenuItem";
import { useShareMenuItem } from "../../hooks/useShareAction";
import { TrackDownloadButton } from "../../components/TrackDownloadStatus";
import { useCallback, useMemo } from "react";
import SearchLibraryCheck from "../../components/SearchLibraryCheck";
import { playlistMenuItems, trackMenuItems } from "../../components/TrackActions";
import type { TrackListRow } from "../../components/TrackList";
import { useTrackPlayback } from "../../hooks/useTrackPlayback";
import { useToast } from "../../contexts/ToastContext";
import { useTrackDownload, type TrackDownloadAction } from "../../hooks/useTrackDownload";
import { useAddTrackToLibrary } from "../../hooks/useAddTrackToLibrary";
import {
  useAlbumTrackListToolbar,
  type PlaybackSource,
} from "../../hooks/useAlbumTrackListToolbar";
import { useQueueTrackActions } from "../../hooks/useQueueTrackActions";
import type { ReleaseGroupTrack } from "../../utils/api/endpoints/artists.ts";
import { buildPlayableLibraryTrack } from "../library/albumPlayback.ts";
import { normalizeQueueTrack, normalizePreviewTrack } from "../../utils/audioQueue";
import { type ReleaseGroup } from "../ArtistDetails/utils";
import { formatDuration } from "../library/libraryShared.tsx";
import {
  firstAvailableFile,
  type LibraryAlbum,
  type LibraryArtist,
  type LibraryTrack,
} from "../../utils/libraryPageData.ts";
import { releaseTrackId, type MergedAlbumTrack } from "./mergeAlbumTracks.ts";
import type { useLibraryActions } from "../library/useLibraryActions.tsx";
import type { PlaylistSelection } from "../../components/TrackPlaylistMenu";
import { groupMenuItems } from "../../components/LibraryItemMenu";
import type { MusicMenu } from "../../components/MusicItemMenu";
import { trackCountLabel } from "../../utils/playlistTrackChanges.ts";
import {
  performerMbid,
  releasePlaylistTrack,
  releaseTrackFavorite,
  releaseTrackPayload,
} from "../../utils/releasePlaylistTracks.ts";
import { reserveUniquePlaylistName } from "../../utils/staticPlaylists.ts";

function OwnedTrackMark() {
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

export function useReleasePreviewQueue({
  release,
  trackKey,
  entries,
  libraryAlbum,
  libraryArtist,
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
  entries: MergedAlbumTrack<LibraryTrack, ReleaseGroupTrack>[];
  libraryAlbum: LibraryAlbum | null;
  libraryArtist: LibraryArtist | null;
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
      return normalizePreviewTrack(
        {
          id: releaseTrackId(track, trackKey, index),
          title: track.title || track.trackName,
          preview_url: track.preview_url,
        },
        creditFor(track) || artistName,
        {
          album: release?.title || "",
          artwork: artwork || null,
          artistMbid: performerMbid(track, artistMbid),
          albumMbid: release?.id || "",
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
  const queueTracksFor = useCallback(
    (picked: MergedAlbumTrack<LibraryTrack, ReleaseGroupTrack>[]) =>
      picked.flatMap(({ libraryTrack, releaseTrack, releaseIndex }) => {
        if (libraryTrack && firstAvailableFile(libraryTrack)) {
          return [
            normalizeQueueTrack(
              buildPlayableLibraryTrack(libraryTrack, libraryAlbum, libraryArtist),
            ),
          ];
        }
        return releaseTrack && (releaseTrack.preview_url || !awaitingRelease)
          ? [normalizeTrack(releaseTrack, releaseIndex)]
          : [];
      }),
    [normalizeTrack, libraryAlbum, libraryArtist, awaitingRelease],
  );
  const queueTracks = useMemo(() => queueTracksFor(entries), [entries, queueTracksFor]);
  const getQueueTracks = useCallback(() => queueTracks, [queueTracks]);
  const toolbar = useAlbumTrackListToolbar({ getQueueTracks, playbackSource });
  const { current, row, playback } = useTrackPlayback(playbackSource, getQueueTracks);
  const previewPlayback = (track: ReleaseGroupTrack, index: number) => {
    if (awaitingRelease && !track.preview_url) return { onPlay: null, previewOnly: false };
    const active = current?.id === releaseTrackId(track, trackKey, index) && current.isPreview;
    return row({ active, previewOnly: true, resolve: () => normalizeTrack(track, index) });
  };
  return {
    ...toolbar,
    queueTracksFor,
    hasPreviews: queueTracks.some((track) => track.isPreview),
    libraryPlayback: (track: LibraryTrack) =>
      playback(normalizeQueueTrack(buildPlayableLibraryTrack(track, libraryAlbum, libraryArtist))),
    trackKey,
    normalizeTrack,
    getQueueTracks,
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
  playlists,
}: {
  release: ReleaseGroup;
  artistName: string;
  artistMbid: string | null;
  preview: ReturnType<typeof useReleasePreviewQueue>;
  playbackSource: PlaybackSource;
  playlists: ReturnType<typeof useLibraryActions>;
}) {
  const { awaitingRelease, isOwned: isOwnedReleaseTrack } = preview;
  const { showError } = useToast();
  const getDownload = useTrackDownload(release.id);
  const share = useShareMenuItem();
  const tasteItem = useTasteMenuItem();
  const getQueueItems = useQueueTrackActions();
  const addTrackToLibrary = useAddTrackToLibrary();

  const defaultPlaylistName = reserveUniquePlaylistName(
    playlists.staticPlaylists,
    `${artistName || "Artist"} Picks`,
  );

  const playlistTrackFor = (track: ReleaseGroupTrack) => ({
    membershipTrack: releaseTrackPayload(release, track, artistName, artistMbid),
    playlistTrack: releasePlaylistTrack(release, track, artistName, artistMbid),
  });

  const playlistPickerFor = (
    tracks: ReturnType<typeof releaseTrackPayload>[],
    {
      key,
      label,
      defaultName = defaultPlaylistName,
    }: { key: string; label: string; defaultName?: string },
  ) =>
    playlists.canUsePlaylists
      ? {
          track: tracks.length === 1 ? tracks[0] : null,
          playlists: playlists.staticPlaylists,
          loading: playlists.playlistsLoading,
          saving: playlists.playlistSavingKey === key,
          error: playlists.playlistsError,
          defaultNewPlaylistName: defaultName,
          onAddTrackToPlaylist: async (target: PlaylistSelection) => {
            const complete = tracks.filter((track) => track.artistName && track.trackName);
            if (!complete.length) {
              showError("Track details are incomplete");
              return;
            }
            await playlists.savePlaylistTracks(complete, target, {
              key,
              label,
              defaultName,
            });
          },
        }
      : null;

  const buildMenuItems = (params: {
    track: ReleaseGroupTrack;
    index: number;
    id: string;
    download?: TrackDownloadAction;
    playlistTrack: ReturnType<typeof releaseTrackPayload>;
  }) =>
    groupMenuItems(
      params.track.preview_url || !awaitingRelease
        ? getQueueItems([preview.normalizeTrack(params.track, params.index)], {
            source: playbackSource,
          })
        : [],
      trackMenuItems({
        track: params.playlistTrack,
        share,
        tasteItem,
        picker: playlistPickerFor([params.playlistTrack], { key: params.id, label: "Track" }),
        download: params.download,
      }),
    );

  const albumPlaylistItem = (entries: MergedAlbumTrack<LibraryTrack, ReleaseGroupTrack>[]) => {
    const tracks = entries.flatMap(({ releaseTrack }) =>
      releaseTrack ? [playlistTrackFor(releaseTrack).playlistTrack] : [],
    );
    if (!tracks.length) return null;
    const picker = playlistPickerFor(tracks, {
      key: "album",
      label: trackCountLabel(tracks.length),
      defaultName: reserveUniquePlaylistName(playlists.staticPlaylists, release.title || "Album"),
    });
    return picker ? (playlistMenuItems(picker)[0] ?? null) : null;
  };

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
      const picker = playlistPickerFor(tracks, {
        key: "selection",
        label: trackCountLabel(tracks.length),
      });
      const playlistItem = picker ? (playlistMenuItems(picker)[0] ?? null) : null;
      const queueTracks = preview.queueTracksFor(picked);
      if (playable.length)
        return playlists.playableSelectionMenu(playable, playlistItem, queueTracks);
      return {
        items: groupMenuItems(getQueueItems(queueTracks, { source: playbackSource }), [
          playlistItem,
        ]),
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
    const download =
      !isOwned && !awaitingRelease && playlists.canAddTracks
        ? getDownload(membershipTrack, () => void addTrackToLibrary(membershipTrack))
        : undefined;
    const items = buildMenuItems({
      track,
      index,
      id,
      download,
      playlistTrack,
    });
    return {
      key,
      number,
      title,
      nativeTitle: track.nativeTitle,
      subtitle: preview.creditFor(track),
      time: formatDuration(track.length) || "—",
      missing: !isOwned,
      ...preview.previewPlayback(track, index),
      downloadStatus: download?.status,
      favoriteSong: isOwned ? null : releaseTrackFavorite(track, membershipTrack),
      trailing: isOwned ? (
        <OwnedTrackMark />
      ) : (
        download && <TrackDownloadButton title={title} download={download} />
      ),
      menu: items.length ? { items, onMenuOpen: playlists.loadStaticPlaylists } : undefined,
    };
  };

  return { buildReleaseTrackRow, selectionMenu, albumPlaylistItem };
}
