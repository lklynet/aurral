import type { ComponentProps } from "react";
import { imageCandidates } from "./ArtistImage";
import { SearchAlbumCard, isSearchAlbum, type SearchAlbum } from "./SearchAlbumResults";
import { SearchArtistCard } from "./SearchArtistResults";
import { useSearchSongRow } from "./SearchSongList";
import { TrackCard } from "./TrackCard";
import { useTrackFavorites } from "../hooks/useTrackFavorites";
import type { CatalogPlayback } from "../hooks/useCatalogPlayback";
import { getArtistRecordId } from "../utils/artistTaste";
import type { SearchItem } from "../utils/searchNavigation";

export function topResultArtwork(item: SearchItem) {
  if (item.type !== "artist") return item.coverUrl;
  return imageCandidates({
    src: item.image || item.imageUrl,
    mbid: getArtistRecordId(item),
    isInLibrary: Boolean(item.inLibrary),
    thumbnail: false,
  })[0]?.src;
}

function TopSong({ item, query }: { item: SearchItem; query: string }) {
  const rowFor = useSearchSongRow(query);
  const track = rowFor(item, 0);
  const favoriteFor = useTrackFavorites([track]);
  return (
    <TrackCard
      featured
      track={{ ...track, subtitle: item.artistName, favorite: favoriteFor(track) }}
    />
  );
}

export default function SearchTopResult({
  item,
  query,
  playbackFor,
  canAddAlbum,
  pendingAlbumIds,
  onAlbumAction,
  ...artistFeedback
}: Pick<ComponentProps<typeof SearchArtistCard>, "onArtistFeedback" | "artistFeedbackLookup"> & {
  item: SearchItem;
  playbackFor: CatalogPlayback;
  query: string;
  canAddAlbum: boolean;
  pendingAlbumIds: Record<string, boolean | undefined>;
  onAlbumAction: (album: SearchAlbum) => void;
}) {
  if (item.type === "artist") {
    return (
      <SearchArtistCard
        variant="featured"
        artist={item}
        playbackFor={playbackFor}
        isInLibrary={Boolean(item.inLibrary)}
        {...artistFeedback}
      />
    );
  }
  if (item.type === "album" && isSearchAlbum(item)) {
    return (
      <SearchAlbumCard
        featured
        album={item}
        canAddAlbum={canAddAlbum}
        playbackFor={playbackFor}
        isPending={!!(item.id && pendingAlbumIds[item.id])}
        onAlbumAction={onAlbumAction}
      />
    );
  }
  return item.type === "track" ? <TopSong item={item} query={query} /> : null;
}
