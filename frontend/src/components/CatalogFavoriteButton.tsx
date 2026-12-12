import { UUID_REGEX } from "../../../lib/uuid.ts";
import { useCatalogFavorite, type CatalogFavorite } from "../hooks/useCatalogFavorites";
import { FavoriteButton } from "./FavoriteButton";

export function CatalogFavoriteButton({ item }: { item: CatalogFavorite }) {
  const favorite = useCatalogFavorite(item);
  return <FavoriteButton {...favorite} label={item.name} />;
}

export function catalogAlbum({
  id,
  name,
  artistName,
  artistId,
}: {
  id?: string | null;
  name?: string | null;
  artistName?: string | null;
  artistId?: string | null;
}) {
  if (!id || !UUID_REGEX.test(id) || !name || !artistName) return null;
  return {
    kind: "album" as const,
    id,
    name,
    artistName,
    artistId: artistId && UUID_REGEX.test(artistId) ? artistId : null,
  };
}

export function AlbumFavoriteButton(props: Parameters<typeof catalogAlbum>[0]) {
  const item = catalogAlbum(props);
  return item && <CatalogFavoriteButton item={item} />;
}
