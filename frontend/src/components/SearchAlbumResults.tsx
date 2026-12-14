import { AlbumCard } from "./AlbumCard";
import { useCatalogPlayback, type CatalogPlayback } from "../hooks/useCatalogPlayback";
import { useActiveDownloads } from "../hooks/useActiveDownloads";
import { getAlbumCardLink, getReleaseTypeLabel } from "../utils/searchNavigation";
import { getSearchAlbumState } from "../pages/searchPageUtils.ts";

export type SearchAlbum = {
  id?: string | null;
  key?: string | number | null;
  source?: string | null;
  libraryId?: string | null;
  libraryAlbumId?: string | null;
  title: string;
  status?: string | null;
  artistMbid?: string | null;
  artistName?: string | null;
  coverUrl?: string | null;
  releaseDate?: string | null;
  primaryType?: string | null;
  secondaryTypes?: string[] | null;
  managed?: boolean;
  monitored?: boolean;
  trackFileCount?: number;
  requestable?: boolean;
};

type AlbumActionProps = {
  canAddAlbum: boolean;
  isPending: boolean;
  onAlbumAction: (album: SearchAlbum) => void;
};

type SearchAlbumResultsProps = Omit<AlbumActionProps, "isPending"> & {
  albums: SearchAlbum[];
  pendingAlbumIds: Record<string, boolean | undefined>;
  viewMode?: "grid" | "list";
};

export const isSearchAlbum = <Item extends { id?: unknown; libraryId?: unknown; title?: unknown }>(
  item: Item,
): item is Item & SearchAlbum =>
  typeof item.title === "string" &&
  ((typeof item.id === "string" && item.id.length > 0) ||
    (typeof item.libraryId === "string" && item.libraryId.length > 0));

const getSearchAlbumKey = (album: Pick<SearchAlbum, "id" | "libraryId" | "key">) =>
  album.key != null && album.key !== ""
    ? String(album.key)
    : album.id || (album.libraryId ? `library-album:${album.libraryId}` : "");

function useSearchAlbumState(album: SearchAlbum, isPending: boolean) {
  const { isAlbumDownloading } = useActiveDownloads();
  return getSearchAlbumState(
    album,
    isPending || (Boolean(album.id) && isAlbumDownloading(album.id)),
  );
}

function getReleaseYear(releaseDate: string | null | undefined) {
  return String(releaseDate || "").match(/^\d{4}/)?.[0] ?? null;
}

function getAlbumCardMeta(album: Pick<SearchAlbum, "artistName" | "releaseDate" | "primaryType">) {
  const type = getReleaseTypeLabel(album);
  return [album.artistName, type === "Album" ? getReleaseYear(album.releaseDate) : type]
    .filter(Boolean)
    .join(" · ");
}

export function SearchAlbumCard({
  album,
  canAddAlbum,
  isPending,
  onAlbumAction,
  playbackFor,
  row,
  featured,
}: AlbumActionProps & {
  album: SearchAlbum;
  playbackFor: CatalogPlayback;
  row?: boolean;
  featured?: boolean;
}) {
  const state = useSearchAlbumState(album, isPending);
  const canAdd =
    canAddAlbum &&
    album.id &&
    album.requestable !== false &&
    (state.kind === "available" || state.kind === "partial");
  return (
    <AlbumCard
      row={row}
      featured={featured}
      name={album.title}
      mbid={album.id}
      artistId={album.artistMbid}
      artistName={album.artistName}
      libraryId={
        state.kind === "complete" || state.kind === "partial"
          ? album.libraryAlbumId || album.libraryId
          : null
      }
      link={getAlbumCardLink({ ...album, type: "album" })}
      coverUrl={album.coverUrl}
      detail={
        featured || row
          ? [getReleaseTypeLabel(album), album.artistName, getReleaseYear(album.releaseDate)]
              .filter(Boolean)
              .join(" · ")
          : getAlbumCardMeta(album)
      }
      releaseDate={album.releaseDate}
      busy={state.kind === "active"}
      waiting={state.kind === "waiting"}
      partial={state.kind === "partial"}
      onAdd={canAdd ? () => onAlbumAction(album) : null}
      playbackFor={playbackFor}
    />
  );
}

function SearchAlbumResults({
  albums,
  canAddAlbum,
  pendingAlbumIds,
  onAlbumAction,
  viewMode = "grid",
}: SearchAlbumResultsProps) {
  const playbackFor = useCatalogPlayback();
  return (
    <div
      className={viewMode === "grid" ? "catalog-grid artist-albums-grid" : "artist-release-list"}
    >
      {albums.map((album) => (
        <SearchAlbumCard
          row={viewMode === "list"}
          playbackFor={playbackFor}
          key={getSearchAlbumKey(album)}
          album={album}
          canAddAlbum={canAddAlbum}
          isPending={Boolean(album.id && pendingAlbumIds[album.id])}
          onAlbumAction={onAlbumAction}
        />
      ))}
    </div>
  );
}

export default SearchAlbumResults;
