import { UUID_REGEX } from "../../../lib/uuid.ts";
import { useCatalogFavorite, type CatalogFavorite } from "../hooks/useCatalogFavorites";
import { FavoriteButton } from "./FavoriteButton";

export function CatalogFavoriteButton({ item }: { item: CatalogFavorite }) {
  const { active, pending, toggle } = useCatalogFavorite(item);
  return <FavoriteButton active={active} pending={pending} label={item.name} onClick={toggle} />;
}

export function AlbumFavoriteButton({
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
  return (
    <CatalogFavoriteButton
      item={{
        kind: "album",
        id,
        name,
        artistName,
        artistId: artistId && UUID_REGEX.test(artistId) ? artistId : null,
      }}
    />
  );
}
