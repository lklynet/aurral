import { useState } from "react";
import { useAuth } from "../../contexts/AuthContext";
import { useArtistMonitoring } from "../../components/ArtistMonitoringButtons";
import { LibraryItemMenu, groupMenuItems } from "../../components/LibraryItemMenu";
import { Plus } from "../../components/icons";
import { useReleaseAlbumAction } from "../useReleaseAlbumAction";
import { SAVE_COPY, useBrowsePlaylistAdd } from "../useBrowsePlaylistAdd";
import { browsePlaylistQueryOptions } from "../../queryOptions";
import { playlistPath, browsePlaylistPath } from "../../navigation/playlistPaths";
import { buildAuthenticatedApiUrl } from "../../utils/api/core";
import { albumPath } from "../../../../lib/albumPath.ts";
import type { CatalogFavorite } from "../../hooks/useCatalogFavorites";

export function favoriteLink(item: CatalogFavorite) {
  switch (item.kind) {
    case "artist":
      return { to: "/artist/" + item.id, state: { artistName: item.name } };
    case "album":
      return {
        to: albumPath(item.id),
        state: {
          artistMbid: item.artistId,
          artistName: item.artistName,
          seed: { title: item.name, artistName: item.artistName },
        },
      };
    case "playlist":
      return {
        to: browsePlaylistPath(item.provider, item.id),
        state: { seed: { name: item.name, artworkUrl: item.artworkUrl } },
      };
  }
}

export function catalogArtwork(item: CatalogFavorite) {
  if (item.kind === "artist")
    return buildAuthenticatedApiUrl(`/artists/${item.id}/image`, { w: 200 });
  if (item.kind === "album")
    return buildAuthenticatedApiUrl(`/artists/release-group/${item.id}/cover/image`);
  if (item.provider === "deezer") return item.artworkUrl;
  return buildAuthenticatedApiUrl(
    `/discover/playlists/${item.provider}/${encodeURIComponent(item.id)}/cover?w=96`,
  );
}

function openItem(item: CatalogFavorite) {
  return { id: "open", label: "Open " + item.kind, ...favoriteLink(item) };
}

function PlaylistMenu({ item }: { item: Extract<CatalogFavorite, { kind: "playlist" }> }) {
  const { user, hasPermission } = useAuth();
  const { provider, id: playlistId } = item;
  const copy = SAVE_COPY[provider];
  const { adding, savedPlaylistId, handleAdd } = useBrowsePlaylistAdd({
    provider,
    playlistId,
    copy,
    queryKey: browsePlaylistQueryOptions(user?.id, provider, playlistId).queryKey,
  });
  const add = savedPlaylistId
    ? { id: "saved", label: copy.open, to: playlistPath(savedPlaylistId) }
    : { id: "add", label: copy.add, icon: Plus, disabled: adding, onSelect: handleAdd };
  return (
    <LibraryItemMenu
      label={item.name}
      items={groupMenuItems([openItem(item), hasPermission("accessPlaylists") && add])}
    />
  );
}

function ArtistMenu({ item }: { item: Extract<CatalogFavorite, { kind: "artist" }> }) {
  const { hasPermission } = useAuth();
  const [opened, setOpened] = useState(false);
  const canAdd = hasPermission("addArtist");
  const canChange = hasPermission("changeMonitoring");
  const monitoring = useArtistMonitoring({
    mbid: opened && (canAdd || canChange) ? item.id : null,
    artistName: item.name,
    canAdd,
    canChange,
  });
  return (
    <>
      <LibraryItemMenu
        label={item.name}
        onMenuOpen={() => setOpened(true)}
        items={groupMenuItems([openItem(item)], monitoring.monitoringItems)}
      />
      {monitoring.dialog}
    </>
  );
}

function AlbumMenu({ item }: { item: Extract<CatalogFavorite, { kind: "album" }> }) {
  const action = useReleaseAlbumAction();
  const album = {
    releaseGroupMbid: item.id,
    artistMbid: item.artistId ?? null,
    artistName: item.artistName,
    title: item.name,
  };
  const add = {
    id: "add",
    label: "Add to Library",
    icon: Plus,
    disabled: action.isPending(album),
    onSelect: () => action.onAlbumAction(album),
  };
  return (
    <LibraryItemMenu
      label={item.name}
      items={groupMenuItems([
        openItem(item),
        Boolean(item.artistId) && action.canAddAlbum && add,
        item.artistId
          ? { id: "artist", label: "Open artist", to: "/artist/" + item.artistId }
          : null,
      ])}
    />
  );
}

export function CatalogMenu({ item }: { item: CatalogFavorite }) {
  switch (item.kind) {
    case "artist":
      return <ArtistMenu item={item} />;
    case "album":
      return <AlbumMenu item={item} />;
    case "playlist":
      return <PlaylistMenu item={item} />;
  }
}
