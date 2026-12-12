import { useArtistLibraryLookup } from "../hooks/useArtistLibraryLookup";
import type { InferResponseType } from "hono/client";
import { DiscoverRail } from "../components/DiscoverRail";
import type { discoveryClient } from "../utils/api/clients/discovery.ts";
import { formatCompactNumber } from "../utils/numberFormat.ts";
import { useArtistTasteFeedback } from "../hooks/useArtistTasteFeedback";
import { ChartArtistCard } from "./ChartCards";
import { useCatalogPlayback } from "../hooks/useCatalogPlayback";
import { ViewAllCard } from "./DiscoverCards";

type TrendingArtist = NonNullable<
  InferResponseType<typeof discoveryClient.trending.$get, 200>["artists"]
>[number];

export function TrendingArtistsRail({
  title,
  artists,
  viewAllTo,
}: {
  title: string;
  artists: TrendingArtist[];
  viewAllTo?: string;
}) {
  const playbackFor = useCatalogPlayback();
  const inLibrary = useArtistLibraryLookup(artists);
  const feedback = useArtistTasteFeedback();
  if (artists.length === 0) return null;
  return (
    <DiscoverRail title={title} viewAllTo={viewAllTo}>
      {artists.map((artist) => (
        <ChartArtistCard
          key={artist.key}
          artist={artist}
          subtitle={
            artist.fans
              ? `No. ${artist.position} · ${formatCompactNumber(artist.fans)} fans`
              : `No. ${artist.position}`
          }
          playbackFor={playbackFor}
          isInLibrary={inLibrary(artist)}
          feedback={feedback}
        />
      ))}
      {viewAllTo ? (
        <div className="artist-discover-shelf-card">
          <ViewAllCard to={viewAllTo} />
        </div>
      ) : null}
    </DiscoverRail>
  );
}
