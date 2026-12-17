import { useState, type ReactNode } from "react";
import { useArtistMonitoring } from "../../components/ArtistMonitoringButtons";
import { isFriendOnlySources } from "../../hooks/useFriendLibraries.ts";
import { Info, SlidersHorizontal, Trash2, User } from "../../components/icons";
import { groupMenuItems, type LibraryMenuItem } from "../../components/LibraryItemMenu";
import { MusicCard } from "../../components/MusicCard";
import { ReleaseCoverImage } from "../../components/ReleaseCoverImage";
import type { CatalogPlayback } from "../../hooks/useCatalogPlayback";
import type { LibraryAlbum, LibraryArtist } from "../../utils/libraryPageData";
import type { LibraryActions } from "./useLibraryActions";

type CardProps = {
  actions: LibraryActions;
  playbackFor: CatalogPlayback;
  detail: ReactNode;
  row: boolean;
};

export const canRemoveLibraryArtist = (artist: LibraryArtist) =>
  Boolean(artist.mbid) || artist.sources.includes("aurral");

export function libraryArtistItems(
  artist: LibraryArtist,
  actions: LibraryActions,
  matchItems: LibraryMenuItem[],
  { playable, detail }: { playable: boolean; detail: boolean },
) {
  const name = artist.name || "Artist";
  const load = () => actions.loadArtistTracks(artist);
  const target = { kind: "artist", entity: artist } as const;
  return {
    queue: playable
      ? actions.collectionQueueItems(load, false, {
          seed: { artists: [{ id: String(artist.id) }] },
          label: name,
        })
      : [],
    collection: groupMenuItems([
      playable &&
        actions.collectionAddToPlaylistItem({
          key: "artist:" + artist.id,
          label: name,
          defaultName: name + " Picks",
          load,
        }),
      actions.shareMenuItem(target),
      {
        id: "info",
        label: "View info",
        icon: Info,
        onSelect: () => actions.openLibraryInfo(target),
      },
    ]),
    manage: [
      ...matchItems,
      ...actions.refreshArtistTagsMenuItem(artist),
      ...(detail ? actions.rescanMenuItem({ artistId: artist.id }, artist) : []),
    ],
    extra: groupMenuItems(actions.pluginMenuItems("artist", { artistId: artist.id }), [
      actions.canDeleteArtist &&
        canRemoveLibraryArtist(artist) && {
          id: "delete",
          label: "Delete artist…",
          icon: Trash2,
          danger: true,
          onSelect: () => actions.openLibraryRemoval(target),
        },
    ]),
  };
}

function artistItems(
  artist: LibraryArtist,
  actions: LibraryActions,
  matchItems: LibraryMenuItem[],
  monitoringItems: LibraryMenuItem[],
) {
  const items = libraryArtistItems(artist, actions, matchItems, { playable: true, detail: false });
  const manage = groupMenuItems(items.manage, monitoringItems);
  return groupMenuItems(
    items.queue,
    items.collection,
    [
      manage.length > 0 && {
        id: "manage",
        label: "Manage",
        icon: SlidersHorizontal,
        submenuItems: manage,
      },
    ],
    items.extra,
  );
}

export function libraryArtistPlayback(
  artist: LibraryArtist,
  actions: LibraryActions,
  playbackFor: CatalogPlayback,
) {
  return playbackFor({
    kind: "library-artist",
    id: artist.mbid || String(artist.id),
    name: artist.name || "Unknown artist",
    href: actions.libraryArtistPath(artist),
    load: () => actions.loadPlayableCollection(() => actions.loadArtistTracks(artist)),
  });
}

export function LibraryArtistCard({
  artist,
  actions,
  playbackFor,
  detail,
  row,
  matchItems = [],
}: CardProps & {
  artist: LibraryArtist;
  matchItems?: LibraryMenuItem[];
}) {
  const name = artist.name || "Unknown artist";
  const [opened, setOpened] = useState(false);
  const canChange = actions.canFollowArtist && !isFriendOnlySources(artist.sources);
  const monitoring = useArtistMonitoring({
    mbid: opened && canChange ? artist.mbid : null,
    artistName: name,
    canChange,
    onChanged: actions.artistMonitoringChanged,
  });
  return (
    <>
      <MusicCard
        kind="artist"
        row={row}
        name={name}
        link={{ to: actions.libraryArtistPath(artist) }}
        artwork={<ReleaseCoverImage src={artist.coverUrl} alt="" loading="lazy" />}
        detail={detail}
        favorite={actions.favoriteFor("artist", artist)}
        playback={libraryArtistPlayback(artist, actions, playbackFor)}
        menu={{
          onMenuOpen: () => {
            setOpened(true);
            actions.loadStaticPlaylists();
          },
          items: artistItems(artist, actions, matchItems, monitoring.monitoringItems),
        }}
      />
      {monitoring.dialog}
    </>
  );
}

export function LibraryAlbumCard({
  album,
  actions,
  playbackFor,
  detail,
  row,
  state,
}: CardProps & {
  album: LibraryAlbum;
  state?: unknown;
}) {
  const artist = actions.getArtistForAlbum(album);
  const name = album.title || "Unknown album";
  const load = () => actions.loadAlbumCollection(album);
  const empty =
    !actions.getAlbumTracks(album).length && !album.trackCount && !album.trackIds.length;
  const items = actions.albumMenuItems(album, artist, {
    queueItems: actions.collectionQueueItems(load, empty, {
      seed: { albumIds: [String(album.id)] },
      label: name,
    }),
    addToPlaylistItem: actions.albumAddToPlaylistItem(album, load),
    monitoringItem: actions.albumMonitoringMenuItem(album),
    extra: artist
      ? [{ id: "artist", label: "Open artist", icon: User, to: actions.libraryArtistPath(artist) }]
      : [],
  });
  return (
    <MusicCard
      kind="album"
      row={row}
      name={name}
      link={{ to: actions.libraryAlbumPath(album), state }}
      artwork={<ReleaseCoverImage src={album.coverUrl} alt="" loading="lazy" />}
      detail={detail}
      favorite={actions.favoriteFor("album", album)}
      playback={
        empty
          ? null
          : playbackFor({
              kind: "library-album",
              id: album.id,
              name,
              load: () => actions.loadPlayableCollection(load),
            })
      }
      menu={{ onMenuOpen: actions.loadStaticPlaylists, items }}
    />
  );
}
