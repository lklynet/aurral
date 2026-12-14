import { lazy, Suspense, useMemo } from "react";
import { useAuth } from "../contexts/AuthContext";
import { useCatalogPlayback } from "../hooks/useCatalogPlayback";
import { useTrackFavorites } from "../hooks/useTrackFavorites";
import { useSearchAlbumLibraryStatus } from "../hooks/useSearchAlbumLibraryStatus";
import { useArtistTasteFeedback } from "../hooks/useArtistTasteFeedback";
import { type SearchItem } from "../utils/searchNavigation";
import { SearchAlbumCard, isSearchAlbum } from "./SearchAlbumResults";
import { SearchArtistCard } from "./SearchArtistResults";
import SearchLabelResults from "./SearchLabelResults";
import { useSearchSongRow } from "./SearchSongList";
import { TrackCard } from "./TrackCard";
import { PreviewChip } from "./TrackList";

const PlaylistCards = lazy(async () => ({
  default: (await import("../pages/SearchUnifiedResults")).PlaylistCards,
}));

export type Suggestion = { key: string; item: SearchItem };

export default function SearchSuggestions({
  rows,
  query,
  highlightedKey,
}: {
  rows: Suggestion[];
  query: string;
  highlightedKey: string | null;
}) {
  const { hasPermission } = useAuth();
  const playbackFor = useCatalogPlayback();
  const { lookup, submitFeedback } = useArtistTasteFeedback();
  const rowFor = useSearchSongRow(query);
  const tracks = rows.map(({ item }, index) =>
    item.type === "track" ? rowFor(item, index) : null,
  );
  const favoriteFor = useTrackFavorites(tracks.filter((track) => track !== null));
  const statusAlbums = useMemo(
    () =>
      rows.flatMap(({ item }) =>
        item.type === "album" && item.source !== "library" && item.inLibrary ? [item] : [],
      ),
    [rows],
  );
  const { pendingAlbumIds, withAlbumLibraryState, handleAlbumAction } = useSearchAlbumLibraryStatus(
    { catalogQueryKey: query, statusAlbums },
  );
  function renderItem(item: SearchItem, index: number) {
    const featured = index === 0;
    if (item.type === "artist")
      return (
        <SearchArtistCard
          artist={item}
          onArtistFeedback={submitFeedback}
          artistFeedbackLookup={lookup}
          isInLibrary={Boolean(item.inLibrary)}
          playbackFor={playbackFor}
          variant={featured ? "featured" : "suggestion"}
        />
      );
    if (item.type === "album") {
      const album = withAlbumLibraryState(item);
      if (!isSearchAlbum(album)) return null;
      return (
        <SearchAlbumCard
          featured={featured}
          row={!featured}
          album={album}
          canAddAlbum={hasPermission("addAlbum")}
          isPending={Boolean(album.id && pendingAlbumIds[album.id])}
          onAlbumAction={handleAlbumAction}
          playbackFor={playbackFor}
        />
      );
    }
    if (item.type === "playlist")
      return (
        <Suspense fallback={null}>
          <PlaylistCards row playlists={[item]} />
        </Suspense>
      );
    if (item.type === "label") return <SearchLabelResults labels={[item]} />;
    const track = tracks[index];
    return (
      track && (
        <TrackCard
          list={!featured}
          trailing={
            !featured &&
            (track.previewOnly ? <PreviewChip waveform unavailable={!track.onPlay} /> : track.time)
          }
          featured={featured}
          track={{ ...track, subtitle: item.artistName, favorite: favoriteFor(track) }}
        />
      )
    );
  }
  return rows.map(({ item, key }, index) => (
    <div
      className={`search-suggestion${highlightedKey === key ? " is-highlighted" : ""}`}
      key={key}
    >
      {renderItem(item, index)}
    </div>
  ));
}
