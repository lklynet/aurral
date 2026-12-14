import type { getArtistFeedbackFlags } from "../utils/discoveryFeedback";
import { ArtistCard } from "./ArtistCard";
import { useCatalogPlayback, type CatalogPlayback } from "../hooks/useCatalogPlayback";
import { getCatalogArtistId } from "../utils/artistTaste";
import { useArtistLibraryLookup } from "../hooks/useArtistLibraryLookup";
import type { ArtistFeedbackAction } from "../utils/artistTaste";
import { getArtistCardPath } from "../utils/searchNavigation";

type SearchArtistLifeSpan = {
  begin?: string | null;
  end?: string | null;
  ended?: boolean | null;
};

type SearchArtist = {
  id?: string | number | null;
  mbid?: string | null;
  foreignArtistId?: string | null;
  source?: string | null;
  libraryId?: string | null;
  hasMbid?: boolean | null;
  name?: string | null;
  image?: string | null;
  imageUrl?: string | null;
  artistType?: string | null;
  type?: string | null;
  area?: string | null;
  country?: string | null;
  disambiguation?: string | null;
  begin?: string | null;
  end?: string | null;
  ended?: boolean | null;
  "life-span"?: SearchArtistLifeSpan | null;
  lifeSpan?: SearchArtistLifeSpan | null;
};

interface SearchArtistResultsProps {
  artists: SearchArtist[];
  onArtistFeedback?: (
    artist: SearchArtist,
    action: ArtistFeedbackAction,
    options: { isSelected: boolean },
  ) => unknown;
  artistFeedbackLookup?: Parameters<typeof getArtistFeedbackFlags>[0];
  variant?: string;
  gridColumns?: number;
}

const extractYear = (value: string) => value.split("-")[0];

const formatLifeSpan = (artist: SearchArtist) => {
  const lifeSpan = artist["life-span"] ?? artist.lifeSpan;
  const begin = artist.begin || lifeSpan?.begin;
  if (!begin) return null;
  const ended = Boolean(artist.ended ?? lifeSpan?.ended);
  const end = artist.end || lifeSpan?.end;
  const beginYear = extractYear(String(begin));
  return ended && end ? `${beginYear} - ${extractYear(String(end))}` : `${beginYear} - Present`;
};

const ARTIST_TYPES: Partial<Record<string, string>> = {
  Person: "Solo artist",
  Group: "Band",
  Orchestra: "Orchestra",
  Choir: "Choir",
  Character: "Character",
  Other: "Other",
};

const normalizeArtistType = (artist: SearchArtist) => {
  const raw = artist.artistType || artist.type || null;
  if (!raw) return null;
  return ARTIST_TYPES[raw] || raw;
};

const describeArtist = (artist: SearchArtist, variant: string) => {
  const disambiguation = artist.disambiguation ? String(artist.disambiguation).trim() : null;
  if (variant === "round") return disambiguation;
  const area = artist.area ? String(artist.area).trim() : null;
  const country = artist.country ? String(artist.country).trim() : null;
  return (
    [normalizeArtistType(artist), area || country, formatLifeSpan(artist), disambiguation]
      .filter(Boolean)
      .join(" • ") || null
  );
};

type SearchArtistCardProps = Pick<
  SearchArtistResultsProps,
  "onArtistFeedback" | "artistFeedbackLookup"
> & {
  artist: SearchArtist;
  playbackFor: CatalogPlayback;
  isInLibrary: boolean | undefined;
  variant?: string;
};

export function SearchArtistCard({
  artist,
  playbackFor,
  isInLibrary,
  onArtistFeedback,
  artistFeedbackLookup,
  variant = "round",
}: SearchArtistCardProps) {
  return (
    <ArtistCard
      artist={artist}
      to={getArtistCardPath(artist)}
      featured={variant === "featured"}
      subtitle={
        variant === "featured" || variant === "suggestion"
          ? "Artist"
          : describeArtist(artist, variant)
      }
      playbackFor={playbackFor}
      isInLibrary={isInLibrary}
      onFeedback={onArtistFeedback}
      artistFeedbackLookup={artistFeedbackLookup}
      row={variant === "list" || variant === "suggestion"}
    />
  );
}

function SearchArtistResults({
  artists,
  onArtistFeedback,
  artistFeedbackLookup,
  variant = "square",
  gridColumns,
}: SearchArtistResultsProps) {
  const isList = variant === "list";
  const inLibrary = useArtistLibraryLookup(artists);
  const playbackFor = useCatalogPlayback();
  const gridClassName = isList ? "artist-release-list search-artist-list" : "catalog-grid";
  const gridStyle =
    !isList && gridColumns
      ? { gridTemplateColumns: `repeat(${gridColumns}, minmax(0, 1fr))` }
      : undefined;

  return (
    <div className={gridClassName} style={gridStyle}>
      {artists.map((artist, index) => {
        const artistId = getCatalogArtistId(artist);
        return (
          <SearchArtistCard
            key={artistId || `artist-${index}`}
            artist={artist}
            isInLibrary={inLibrary(artist)}
            onArtistFeedback={onArtistFeedback}
            artistFeedbackLookup={artistFeedbackLookup}
            playbackFor={playbackFor}
            variant={variant}
          />
        );
      })}
    </div>
  );
}

export default SearchArtistResults;
