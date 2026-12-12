import { ReleaseCoverImage } from "../../components/ReleaseCoverImage";
import { buildAuthenticatedApiUrl } from "../../utils/api/core";
import { albumPath } from "../../../../lib/albumPath.ts";
import { catalogIdentity } from "../../../../lib/catalogFavorite.ts";
import { CatalogFavoriteButton } from "../../components/CatalogFavoriteButton";
import ArtistImage from "../../components/ArtistImage";
import RouteLink from "../../components/RouteLink";
import { Music, ListMusic } from "../../components/icons";
import type { CatalogFavorite } from "../../hooks/useCatalogFavorites";
import { browsePlaylistPath } from "../../navigation/playlistPaths";
import "./CatalogFavorites.css";

function favoriteLink(item: CatalogFavorite) {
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

export function CatalogFavorites({ items }: { items: CatalogFavorite[] }) {
  return (
    <div className="catalog-favorites">
      {items.map((item) => (
        <div className="catalog-favorite" key={catalogIdentity(item)}>
          <RouteLink {...favoriteLink(item)} className="catalog-favorite__link">
            <FavoriteArtwork item={item} />
            <div>
              <span>{item.name}</span>
              <span>
                {item.kind === "album" ? "Album · " + item.artistName : labels[item.kind]}
              </span>
            </div>
          </RouteLink>
          <CatalogFavoriteButton item={item} />
        </div>
      ))}
    </div>
  );
}
const labels = { artist: "Artist", playlist: "Playlist" };
function FavoriteArtwork({ item }: { item: CatalogFavorite }) {
  if (item.kind === "artist")
    return (
      <ArtistImage
        mbid={item.id}
        artistName={item.name}
        alt=""
        loading="lazy"
        sizes="44px"
        className="catalog-favorite__artist"
      />
    );
  if (item.kind === "playlist" && item.provider === "deezer")
    return (
      <ReleaseCoverImage
        src={item.artworkUrl}
        loading="lazy"
        alt=""
        placeholder={<ListMusic aria-hidden="true" />}
      />
    );
  const album = item.kind === "album";
  const path = album
    ? `/artists/release-group/${item.id}/cover/image`
    : `/discover/playlists/${item.provider}/${encodeURIComponent(item.id)}/cover?w=96`;
  return (
    <ReleaseCoverImage
      src={buildAuthenticatedApiUrl(path)}
      loading="lazy"
      alt=""
      placeholder={album ? <Music aria-hidden="true" /> : <ListMusic aria-hidden="true" />}
    />
  );
}
