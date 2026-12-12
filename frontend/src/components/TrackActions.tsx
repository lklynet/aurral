import type { ComponentProps } from "react";
import type { PlaybackSource } from "../hooks/useAlbumTrackListToolbar";
import { useActiveDownloads } from "../hooks/useActiveDownloads";
import { usePluginActions } from "../hooks/usePluginActions";
import { useQueueTrackActions } from "../hooks/useQueueTrackActions";
import { useShareMenuItem } from "../hooks/useShareAction";
import { useTrackSaveActions } from "../hooks/useTrackSaveActions";
import type { QueueTrackInput } from "../utils/audioQueue";
import { getTrackAlbumLink, getTrackArtistLink } from "../utils/searchNavigation";
import { trackAddLabel } from "../utils/trackDownloadLabel";
import { DownloadingIcon } from "./DotLoader";
import { Download, ListMusic, Music, Plus, User } from "./icons";
import { groupMenuItems, type LibraryMenuItem } from "./LibraryItemMenu";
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

export function trackMenuItems({
  track,
  share,
  picker,
  onAdd,
  downloading,
  submitting,
  artistLink,
  albumLink,
}: {
  track: PlaylistTrackIdentity & {
    libraryTrackId?: string | number | null;
    libraryAlbumId?: string | number | null;
  };
  share: ReturnType<typeof useShareMenuItem>;
  picker?: Picker | null;
  onAdd?: (() => void) | null;
  downloading: boolean;
  submitting?: boolean;
  artistLink?: Link | null;
  albumLink?: Link | null;
}) {
  return [
    picker && playlistItem(picker, false),
    picker && playlistItem(picker, true),
    onAdd && {
      id: "add-library",
      label: trackAddLabel(downloading, submitting),
      icon: downloading ? DownloadingIcon : Download,
      disabled: submitting || downloading,
      onSelect: onAdd,
    },
    openItem("artist", artistLink),
    openItem("album", albumLink),
    track.trackName && track.artistName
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
  ];
}

type Song = PlaylistTrackIdentity & {
  id: string;
  trackName: string;
  artistName: string;
  libraryTrackId?: number | string | null;
  libraryAlbumId?: number | string | null;
  libraryArtistId?: number | string | null;
  deezerAlbumId?: number | string | null;
  libraryOwned?: boolean;
};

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

export function useSongMenu(excludedPlaylistIds?: string[]) {
  const save = useTrackSaveActions();
  const share = useShareMenuItem();
  const queueItems = useQueueTrackActions();
  const { isTrackDownloading } = useActiveDownloads();
  const pluginItems = usePluginActions();
  return function songMenu(
    track: Song,
    queueTrack?: QueueTrackInput | null,
    source?: PlaybackSource,
  ) {
    const add = save.onAddTrackToLibrary;
    const canAdd = add && !track.libraryTrackId && !track.libraryOwned;
    const addToPlaylist = save.onAddTrackToPlaylist;
    const actions = trackMenuItems({
      track,
      share,
      ...songLinks(track),
      picker: addToPlaylist && {
        track,
        excludedPlaylistIds,
        playlists: save.playlists,
        loading: save.playlistsLoading,
        saving: save.playlistSavingKey === track.id,
        error: save.playlistMenuError,
        defaultNewPlaylistName: save.getDefaultPlaylistName(track),
        onAddTrackToPlaylist: (target) => addToPlaylist(track, target),
      },
      onAdd: canAdd ? () => add(track) : null,
      downloading: !!canAdd && isTrackDownloading(track),
      submitting: save.libraryTrackSavingKeys.has(track.id),
    });
    return {
      items: groupMenuItems(
        queueItems(queueTrack, { source }),
        actions,
        track.libraryTrackId ? pluginItems("track", { trackIds: [track.libraryTrackId] }) : [],
      ),
      onMenuOpen: addToPlaylist && save.onLoadPlaylists,
    };
  };
}
