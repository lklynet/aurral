import { GUEST } from "../../utils/server.ts";
import { browseCoverPath } from "../../../../lib/browsePlaylists.ts";
import type { SyncedPlaylist } from "../usePlaylistShelf";
import { buildAuthenticatedApiUrl, resolveAuthenticatedApiAssetUrl } from "../../utils/api/core";
import type { CatalogFavorite } from "../../hooks/useCatalogFavorites";
import type { CatalogPlayback } from "../../hooks/useCatalogPlayback";
import { ArtistCard } from "../../components/ArtistCard";
import { AlbumCard } from "../../components/AlbumCard";
import { BrowsePlaylistCard } from "../DiscoverPlaylistSection";
import { useReleaseAlbumAction } from "../useReleaseAlbumAction";
import { useActiveDownloads } from "../../hooks/useActiveDownloads";
import { albumPath } from "../../../../lib/albumPath.ts";

function playlistArtwork(item: Extract<CatalogFavorite, { kind: "playlist" }>) {
  return item.provider === "deezer" ? item.artworkUrl : browseCoverPath(item.provider, item.id);
}

export function catalogArtwork(item: CatalogFavorite & { image?: string | null }) {
  if (GUEST && item.kind !== "playlist" && item.image) return item.image;
  if (item.kind === "artist")
    return buildAuthenticatedApiUrl(`/artists/${item.id}/image`, { w: 200 });
  if (item.kind === "album")
    return buildAuthenticatedApiUrl(`/artists/release-group/${item.id}/cover/image`);
  return resolveAuthenticatedApiAssetUrl(playlistArtwork(item));
}

function FavoriteAlbum({
  item,
  playbackFor,
  row,
}: FavoriteCardProps & { item: Extract<CatalogFavorite, { kind: "album" }> }) {
  const action = useReleaseAlbumAction();
  const { isAlbumDownloading } = useActiveDownloads();
  const { id, name, artistName, artistId } = item;
  const album = { releaseGroupMbid: id, artistMbid: artistId ?? null, artistName, title: name };
  return (
    <AlbumCard
      row={row}
      name={name}
      mbid={id}
      artistId={artistId}
      artistName={artistName}
      detail={row ? "Album · " + artistName : artistName}
      link={{
        to: albumPath(id),
        state: { artistMbid: artistId, artistName, seed: { title: name, artistName } },
      }}
      coverUrl={catalogArtwork(item)}
      playbackFor={playbackFor}
      busy={action.isPending(album) || isAlbumDownloading(id)}
      onAdd={action.canAddAlbum && artistId ? () => action.onAlbumAction(album) : null}
    />
  );
}

type FavoriteCardProps = { row: boolean; playbackFor: CatalogPlayback };

export function CatalogFavoriteCard({
  item,
  synced,
  playbackFor,
  row,
}: FavoriteCardProps & { item: CatalogFavorite; synced?: SyncedPlaylist }) {
  switch (item.kind) {
    case "artist":
      return (
        <ArtistCard
          artist={item}
          subtitle="Artist"
          isInLibrary={false}
          row={row}
          playbackFor={playbackFor}
        />
      );
    case "album":
      return <FavoriteAlbum item={item} row={row} playbackFor={playbackFor} />;
    case "playlist":
      return (
        <BrowsePlaylistCard
          playlist={{ ...item, artworkUrl: playlistArtwork(item) }}
          synced={synced}
          playbackFor={playbackFor}
          row={row}
        />
      );
  }
}
