import { type ReactNode, useMemo, useState } from "react";
import ArtworkImage from "../../../components/ArtworkImage";
import { NativeName } from "../../../components/CollectionHeader";
import { buildArtistTags, getArtistType } from "../utils";
import type { ArtistDetailsResponse } from "../../../utils/api/endpoints/artists.ts";
import { withImageCacheBust } from "../../../utils/normalizeMediaUrl";
import { useSharedArtworkStyle } from "../../../navigation/viewTransitions.ts";
import { formatCompactNumber } from "../../../utils/numberFormat.ts";

const HERO_GENRE_LIMIT = 3;

const buildFacts = (artist: Partial<ArtistDetailsResponse>) => {
  const genres = buildArtistTags(artist)
    .slice(0, HERO_GENRE_LIMIT)
    .map((tag) => tag.name.toLowerCase())
    .join(", ");
  return {
    lead: [
      getArtistType(artist.type),
      artist.disambiguation,
      artist.listeners ? `${formatCompactNumber(artist.listeners)} listeners` : null,
    ].filter((fact): fact is string => !!fact),
    genres: genres ? genres.charAt(0).toUpperCase() + genres.slice(1) : "",
  };
};

function useHeroImageState(heroImage: string | null | undefined) {
  const [failedFor, setFailedFor] = useState<string | null>(null);
  const [retryState, setRetryState] = useState<{ base: string; url: string } | null>(null);
  if (failedFor !== null && failedFor !== heroImage) setFailedFor(null);
  if (retryState !== null && retryState.base !== heroImage) setRetryState(null);
  const retryImage = retryState && retryState.base === heroImage ? retryState.url : "";
  const imageFailed = failedFor === heroImage;
  const displayedImage = retryImage || heroImage || "";
  return {
    displayedImage,
    retryImage,
    showImage: Boolean(displayedImage && !imageFailed),
    retry: () => {
      if (heroImage) setRetryState({ base: heroImage, url: withImageCacheBust(heroImage) });
    },
    markFailed: () => setFailedFor(heroImage || null),
  };
}

export function ArtistDetailsHero({
  artist,
  heroImage,
  onCoverError,
  summary,
  children,
}: {
  artist: Partial<ArtistDetailsResponse>;
  heroImage: string | null | undefined;
  summary?: string;
  children?: ReactNode;
  onCoverError?: () => void;
}) {
  const { displayedImage, retryImage, showImage, retry, markFailed } = useHeroImageState(heroImage);
  const facts = useMemo(() => buildFacts(artist), [artist]);
  const artworkStyle = useSharedArtworkStyle();

  return (
    <section className={`artist-hero${showImage ? "" : " artist-hero--plain"}`}>
      <div className="artist-hero__inner" style={artworkStyle}>
        {showImage ? (
          <>
            <ArtworkImage
              src={displayedImage}
              thumbnail={false}
              alt=""
              className="artist-hero__image"
              loading="eager"
              fetchPriority="high"
              decoding="async"
              onError={() => {
                if (!retryImage && heroImage) {
                  retry();
                  return;
                }
                markFailed();
                onCoverError?.();
              }}
            />
            <div className="artist-hero__wash" />
          </>
        ) : null}

        <div className={`artist-hero__content${showImage ? " artist-hero__content--overlay" : ""}`}>
          <h1 className="artist-hero__title">{artist.name}</h1>
          <NativeName
            name={artist.nativeName}
            shown={artist.name}
            className="artist-hero__native"
          />

          {summary ? <p className="artist-hero__facts">{summary}</p> : null}
          {!summary && (facts.lead.length > 0 || facts.genres) ? (
            <p className="artist-hero__facts">
              {facts.lead.map((fact) => (
                <span key={fact}>{fact}</span>
              ))}
              {facts.genres ? <span className="artist-hero__genres">{facts.genres}</span> : null}
            </p>
          ) : null}
          {children}
        </div>
      </div>
    </section>
  );
}
