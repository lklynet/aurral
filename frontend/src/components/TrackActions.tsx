import { useTasteMenuItem } from "../hooks/useTasteMenuItem";
import { trackTasteKey } from "../../../lib/tasteProfile.ts";
import type { ComponentProps } from "react";
import type { PlaybackSource } from "../hooks/useAlbumTrackListToolbar";
import { useDeviceDownload } from "../hooks/useDeviceDownload";
import { useTrackDownload, type TrackDownloadAction } from "../hooks/useTrackDownload";
import { usePluginActions } from "../hooks/usePluginActions";
import { useQueueTrackActions } from "../hooks/useQueueTrackActions";
import { useShareMenuItem } from "../hooks/useShareAction";
import { useTrackSaveActions } from "../hooks/useTrackSaveActions";
import type { QueueEntry, QueueTrackInput } from "../utils/audioQueue";
import { getTrackAlbumLink, getTrackArtistLink } from "../utils/searchNavigation";
import { downloadMenuItem } from "./TrackDownloadStatus";
import { ListMusic, Music, Plus, User } from "./icons";
import { catalogSong } from "../utils/catalogSong";
import { groupMenuItems, type LibraryMenuItem } from "./LibraryItemMenu";
import type { MusicMenu } from "./MusicItemMenu";
import type { TrackListRow } from "./TrackList";
import {
  TrackPlaylistPickerContent,
  type PlaylistSelection,
  type PlaylistTrackIdentity,
} from "./TrackPlaylistMenu";

type Link = { to?: string | null; state?: unknown; onOpen?: (() => void) | null };
type Picker = ComponentProps<typeof TrackPlaylistPickerContent> & {
  onAddTrackToPlaylist?: ((target: PlaylistSelection) => void | Promise<void>) | null;
  onMoveTrackToPlaylist?: ((target: PlaylistSelection) => void | Promise<void>) | null;
};

function openItem(kind: "artist" | "album", link?: Link | null): LibraryMenuItem | null {
  if (!link?.to && !link?.onOpen) return null;
  return {
    id: "open-" + kind,
    label: "Open " + kind,
    icon: kind === "artist" ? User : Music,
    to: link.to || undefined,
    state: link.state,
    onSelect: link.to ? undefined : (link.onOpen ?? undefined),
  };
}

function playlistItem(picker: Picker, move: boolean): LibraryMenuItem | null {
  const { onAddTrackToPlaylist, onMoveTrackToPlaylist, ...props } = picker;
  const select = move ? onMoveTrackToPlaylist : onAddTrackToPlaylist;
  if (!select) return null;
  return {
    id: move ? "move-to-playlist" : "add-to-playlist",
    label: move ? "Move to playlist" : "Add to playlist",
    icon: move ? ListMusic : Plus,
    ...(!move && { addToPlaylist: select, excludedPlaylistIds: picker.excludedPlaylistIds }),
    submenuContent: ({ closeMenu }) => (
      <TrackPlaylistPickerContent
        {...props}
        onSelect={async (target) => {
          await select(target);
          closeMenu();
        }}
      />
    ),
  };
}

export function playlistMenuItems(picker: Picker) {
  return [playlistItem(picker, false), playlistItem(picker, true)];
}

function LazyTrackPlaylistPicker({ track, onClose }: { track: Song; onClose: () => void }) {
  const save = useTrackSaveActions();
  const addToPlaylist = save.onAddTrackToPlaylist;
  if (!addToPlaylist) return null;
  return (
    <TrackPlaylistPickerContent
      track={track}
      playlists={save.playlists}
      loading={save.playlistsLoading}
      saving={save.playlistSavingKey === track.id}
      error={save.playlistMenuError}
      defaultNewPlaylistName={save.getDefaultPlaylistName(track)}
      onSelect={async (target) => {
        await addToPlaylist(track, target);
        onClose();
      }}
    />
  );
}

export function lazyTrackPlaylistItem(track: Song): LibraryMenuItem {
  return {
    id: "add-to-playlist",
    label: "Add to playlist",
    icon: Plus,
    submenuContent: ({ closeMenu }) => (
      <LazyTrackPlaylistPicker track={track} onClose={closeMenu} />
    ),
  };
}

export function queueEntryToSong(track: QueueEntry): Song {
  return {
    id: String(track.id),
    trackName: track.title || "",
    artistName: track.artist || "",
    albumName: track.album || "",
    artistMbid: track.artistMbid || "",
    albumMbid: track.albumMbid || "",
    trackMbid: track.trackMbid || "",
    libraryTrackId: track.libraryTrackId,
    libraryAlbumId: track.libraryAlbumId,
    libraryArtistId: track.libraryArtistId,
  };
}

export function trackMenuItems({
  track,
  share,
  tasteItem,
  trackDownloadMenuItem,
  picker,
  download,
  artistLink,
  albumLink,
}: {
  track: PlaylistTrackIdentity & {
    libraryTrackId?: string | number | null;
    libraryAlbumId?: string | number | null;
    libraryOwned?: boolean;
    friendLibraryId?: string | null;
    isPreview?: boolean;
  };
  share?: ReturnType<typeof useShareMenuItem> | null;
  tasteItem?: ReturnType<typeof useTasteMenuItem> | null;
  trackDownloadMenuItem?: ReturnType<typeof useDeviceDownload>["trackDownloadMenuItem"] | null;
  picker?: Picker | null;
  download?: TrackDownloadAction | null;
  artistLink?: Link | null;
  albumLink?: Link | null;
}) {
  return [
    ...(picker ? playlistMenuItems(picker) : []),
    downloadMenuItem(download),
    openItem("artist", artistLink),
    openItem("album", albumLink),
    tasteItem?.(trackTasteKey(track.artistName, track.trackName)),
    share && track.trackName && track.artistName
      ? share(
          {
            kind: "track",
            title: track.trackName,
            artistName: track.artistName,
            albumTitle: track.albumName,
            artistMbid: track.artistMbid,
            albumMbid: track.albumMbid,
            trackMbid: track.trackMbid,
            libraryTrackId: track.libraryTrackId,
            libraryAlbumId: track.libraryAlbumId,
          },
          track.trackName,
        )
      : null,
    trackDownloadMenuItem &&
    track.libraryAlbumId &&
    track.libraryTrackId &&
    track.libraryOwned !== false &&
    !track.friendLibraryId &&
    !track.isPreview
      ? trackDownloadMenuItem(track.libraryAlbumId, track.libraryTrackId)
      : null,
  ];
}

type Song = PlaylistTrackIdentity & {
  id: string;
  trackName: string;
  artistName: string;
  artworkUrl?: string | null;
  libraryTrackId?: number | string | null;
  libraryAlbumId?: number | string | null;
  libraryArtistId?: number | string | null;
  deezerAlbumId?: number | string | null;
  libraryOwned?: boolean;
};

function playlistSong(song: Song, track?: QueueTrackInput | null) {
  return { ...song, artworkUrl: song.artworkUrl || track?.artwork || track?.artworkUrl };
}

export function songLinks(track: Song) {
  const item = {
    type: "track",
    source: track.libraryTrackId ? "library" : "catalog",
    title: track.trackName,
    albumTitle: track.albumName,
    artistName: track.artistName,
    artistMbid: track.artistMbid,
    albumMbid: track.albumMbid,
    deezerAlbumId: track.deezerAlbumId,
    libraryAlbumId: track.libraryAlbumId?.toString(),
    libraryArtistId: track.libraryArtistId?.toString(),
  };
  return { artistLink: getTrackArtistLink(item), albumLink: getTrackAlbumLink(item) };
}

export function useSongMenu(
  excludedPlaylistIds?: string[],
  downloadScopeKey?: string | number | null,
) {
  const save = useTrackSaveActions();
  const share = useShareMenuItem();
  const tasteItem = useTasteMenuItem();
  const { trackDownloadMenuItem } = useDeviceDownload();
  const queueItems = useQueueTrackActions();
  const getDownload = useTrackDownload(downloadScopeKey);
  const pluginItems = usePluginActions();
  return function songMenu(
    track: Song,
    queueTrack?: QueueTrackInput | null,
    source?: PlaybackSource,
  ) {
    const add = save.onAddTrackToLibrary;
    const canAdd = add && !track.libraryTrackId && !track.libraryOwned;
    const addToPlaylist = save.onAddTrackToPlaylist;
    const download = canAdd ? getDownload(track, () => add(track)) : undefined;
    const actions = trackMenuItems({
      track,
      share,
      tasteItem,
      trackDownloadMenuItem,
      ...songLinks(track),
      picker: addToPlaylist && {
        track,
        excludedPlaylistIds,
        playlists: save.playlists,
        loading: save.playlistsLoading,
        saving: save.playlistSavingKey === track.id,
        error: save.playlistMenuError,
        defaultNewPlaylistName: save.getDefaultPlaylistName(track),
        onAddTrackToPlaylist: (target) => addToPlaylist(playlistSong(track, queueTrack), target),
      },
      download,
    });
    return {
      downloadStatus: download?.status,
      favoriteSong: catalogSong(track),
      menu: {
        items: groupMenuItems(
          queueItems(queueTrack, { source }),
          actions,
          track.libraryTrackId ? pluginItems("track", { trackIds: [track.libraryTrackId] }) : [],
        ),
        onMenuOpen: addToPlaylist && save.onLoadPlaylists,
      },
    };
  };
}

export type SongPick = {
  key: TrackListRow["key"];
  song: Song;
  queueTrack?: QueueTrackInput | null;
};

export function useSongSelectionMenu(excludedPlaylistIds?: string[]) {
  const save = useTrackSaveActions();
  const queueItems = useQueueTrackActions();
  const pluginItems = usePluginActions();
  return (picks: readonly SongPick[], source?: PlaybackSource) =>
    (keys: TrackListRow["key"][]): MusicMenu | null => {
      const wanted = new Set(keys.map(String));
      const picked = picks.filter((pick) => wanted.has(String(pick.key)));
      const songs = picked.map((pick) => playlistSong(pick.song, pick.queueTrack));
      const [first] = songs;
      if (!first) return null;
      const add = save.onBulkAddToPlaylist;
      const trackIds = songs.flatMap((song) => song.libraryTrackId ?? []);
      return {
        items: groupMenuItems(
          queueItems(
            picked.flatMap((pick) => pick.queueTrack ?? []),
            { source },
          ),
          playlistMenuItems({
            playlists: save.playlists,
            loading: save.playlistsLoading,
            saving: save.bulkActionLoading,
            error: save.playlistMenuError,
            defaultNewPlaylistName: save.getDefaultPlaylistName(first),
            excludedPlaylistIds,
            onAddTrackToPlaylist: add ? (target) => add(songs, target) : null,
          }),
          pluginItems("track", { trackIds }),
        ),
        onMenuOpen: add && save.onLoadPlaylists,
      };
    };
}
