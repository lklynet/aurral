import { useArtistLibraryLookup } from "../../../hooks/useArtistLibraryLookup";
import type { ArtistFeedbackAction } from "../../../utils/artistTaste";
import type { SimilarArtistsResponse } from "../../../utils/api/endpoints/artists.ts";
import { ArtistCard } from "../../../components/ArtistCard";
import { DiscoverRail } from "../../../components/DiscoverRail";
import { DotLoader } from "../../../components/DotLoader";
import { useCatalogPlayback } from "../../../hooks/useCatalogPlayback";

type SimilarArtist = SimilarArtistsResponse["artists"][number];

export function ArtistDetailsSimilar({
  loadingSimilar,
  similarArtists,
  onArtistFeedback,
  artistFeedbackLookup,
}: {
  loadingSimilar: boolean;
  similarArtists: SimilarArtist[];
  onArtistFeedback: (
    artist: SimilarArtist,
    action: ArtistFeedbackAction,
    options: { isSelected: boolean },
  ) => unknown;
  artistFeedbackLookup: Map<string, Set<string>> | null | undefined;
}) {
  const inLibrary = useArtistLibraryLookup(similarArtists);
  const playbackFor = useCatalogPlayback();

  if (!loadingSimilar && similarArtists.length === 0) return null;

  return (
    <DiscoverRail title="Fans also like" className="artist-section">
      {loadingSimilar ? (
        <div className="artist-loading">
          <DotLoader size="xl" label="Finding similar artists" />
        </div>
      ) : (
        similarArtists.map((artist) => (
          <ArtistCard
            key={artist.id}
            artist={artist}
            isInLibrary={inLibrary(artist)}
            subtitle={artist.match ? `${artist.match}% match` : null}
            playbackFor={playbackFor}
            onFeedback={onArtistFeedback}
            artistFeedbackLookup={artistFeedbackLookup}
          />
        ))
      )}
    </DiscoverRail>
  );
}
