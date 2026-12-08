import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useCallback,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  lookupArtistsInLibraryBatch,
  readLibraryLookupCache,
} from "../utils/api/endpoints/library.ts";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { usersClient } from "../utils/api/clients/users.ts";

import { AlertCircle } from "../components/icons";
import { DotLoader } from "../components/DotLoader";
import {
  SkeletonDiscoverCard,
  SkeletonFeedTile,
  SkeletonRail,
  SkeletonStatus,
} from "../components/Skeletons";
import { resolveLibraryArtistPath } from "../navigation/resolveLinks.ts";
import DiscoveryStatusPill from "../components/DiscoveryStatusPill";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useAfterPaint } from "../hooks/useAfterPaint.ts";
import { useAuth } from "../contexts/AuthContext";
import { getArtistFeedbackFlags } from "../utils/discoveryFeedback";
import { getArtistRecordId } from "../utils/artistTaste";
import { NewsFeedTile, ShowFeedTile } from "../components/DiscoverFeed";
import { useToast } from "../contexts/ToastContext";
import { DiscoverRail } from "../components/DiscoverRail";
import { DiscoverPlaylistSection } from "./DiscoverPlaylistSection";
import { useMadeForYou, usePlaylistShelf } from "./usePlaylistShelf";
import { TrendingArtistsRail } from "./TrendingArtistsRail";
import { trendingChartsQueryOptions } from "../queryOptions.ts";
import { AlbumCard, ArtistCard, ViewAllCard, type DiscoverCardArtist } from "./DiscoverCards";
import { useDiscoverLayoutState } from "./useDiscoverLayoutState";
import {
  DEFAULT_DISCOVER_SECTIONS,
  DISCOVER_PREVIEW_ITEM_LIMIT,
  artistMatchesGenre,
  shuffleWithSeed,
  normalizeDiscoverLayout,
  readStoredDiscoverLayout,
  writeStoredDiscoverLayout,
  type DiscoverSection,
} from "../utils/discoverUtils";
import { useDiscoverData } from "./useDiscoverData";
import { useReleaseAlbumAction } from "./useReleaseAlbumAction.ts";
import type { DiscoverFeedStyle, DiscoverSectionId } from "../../../lib/discoverLayout.ts";
import { useLibraryNews } from "../hooks/useLibraryNews";
import { formatDate, formatRelativeTime } from "../utils/dateTime.ts";
import RouteLink from "../components/RouteLink";
import { SettingsLink } from "../navigation/settingsRoute";
import { lastRecommendedPath, recommendedListPath } from "../navigation/recommendedPath";
import { recommendationReason, seedNameSet } from "./recommendedRails";
import { asApiError, resolveAuthenticatedApiAssetUrl } from "../utils/api/core.ts";

const NearbyLocationControl = lazy(() => import("../components/NearbyLocationControl"));
const DiscoverHistoryPrompt = lazy(() =>
  import("./DiscoverHistoryPrompt").then((module) => ({ default: module.DiscoverHistoryPrompt })),
);
const DiscoverLayoutModal = lazy(() =>
  import("./DiscoverLayoutModal").then((module) => ({ default: module.DiscoverLayoutModal })),
);
const DiscoverArtistTint = lazy(() => import("./DiscoverArtistTint.tsx"));
const StatePanel = lazy(() => import("../components/StatePanel"));
const getArtistId = (artist: DiscoverCardArtist) => getArtistRecordId(artist);

const loadServerLayout = () => parseResponse(usersClient.me["discover-layout"].$get());
const saveServerLayout = (layout: DiscoverSection[]) =>
  parseResponse(usersClient.me["discover-layout"].$patch({ json: { layout } }));

const TOP_TAG_LIMIT = 12;

const feedRailClass = (feedStyle: DiscoverFeedStyle) =>
  `discover-feed-rail discover-feed-rail--${feedStyle}`;

const feedSkeletons = (feedStyle: DiscoverFeedStyle, round = false) =>
  Array.from({ length: DISCOVER_PREVIEW_ITEM_LIMIT }, (_, index) => (
    <SkeletonFeedTile key={index} feedStyle={feedStyle} round={round} />
  ));

const SECTION_CARD_KINDS = new Map<
  string,
  NonNullable<ComponentProps<typeof SkeletonRail>["kind"]>
>([
  ["madeForYou", "playlist"],
  ["playlists", "playlist"],
  ["recentReleases", "album"],
]);

type DiscoverDataResult = ReturnType<typeof useDiscoverData>;
type NewsResult = ReturnType<typeof useLibraryNews>;
type PlaylistShelfData = ReturnType<typeof usePlaylistShelf>["data"];
type MadeForYouList = NonNullable<ReturnType<typeof useMadeForYou>["data"]>["playlists"];
type TrendingArtistsList = NonNullable<
  Awaited<
    ReturnType<NonNullable<ReturnType<typeof trendingChartsQueryOptions>["queryFn"]>>
  >["artists"]
>;
type GenreSectionItem = {
  genre: string;
  artists: NonNullable<DiscoverDataResult["data"]>["recommendations"];
};

function computeDiscoverGenreSections(data: DiscoverDataResult["data"]): GenreSectionItem[] {
  if (!data) return [];
  const sections: GenreSectionItem[] = [];
  const usedArtistIds = new Set(
    data.recommendations
      .slice(0, DISCOVER_PREVIEW_ITEM_LIMIT)
      .map((artist) => getArtistId(artist))
      .filter(Boolean),
  );
  const genres = shuffleWithSeed(data.topGenres, data.discoveryRunId || data.lastUpdated);
  const candidatePool = data.recommendations.slice(DISCOVER_PREVIEW_ITEM_LIMIT);

  for (const genre of genres) {
    if (sections.length >= 12) break;
    const genreArtists = candidatePool.filter((artist) => {
      const artistId = getArtistId(artist);
      return !(artistId && usedArtistIds.has(artistId)) && artistMatchesGenre(artist, genre);
    });
    if (genreArtists.length < 4) continue;
    const selectedArtists = genreArtists
      .sort((left, right) => {
        const diff =
          Number(right.scoreTotal || right.score || 0) - Number(left.scoreTotal || left.score || 0);
        return diff || String(left.name || "").localeCompare(String(right.name || ""));
      })
      .slice(0, DISCOVER_PREVIEW_ITEM_LIMIT);
    selectedArtists.forEach((artist) => {
      const artistId = getArtistId(artist);
      if (artistId) usedArtistIds.add(artistId);
    });
    sections.push({ genre, artists: selectedArtists });
  }
  return sections;
}

function collectDiscoverArtistIds(
  data: DiscoverDataResult["data"],
  genreSections: GenreSectionItem[],
  recentlyAdded: DiscoverDataResult["recentlyAdded"],
) {
  const ids = new Set<string>();
  for (const artist of data?.recommendations || []) {
    const id = getArtistId(artist);
    if (id) ids.add(id);
  }
  for (const section of genreSections) {
    for (const artist of section.artists) {
      const id = getArtistId(artist);
      if (id) ids.add(id);
    }
  }
  for (const artist of recentlyAdded) {
    if (artist.mbid) ids.add(artist.mbid);
  }
  return [...ids];
}

function useDiscoverLibraryLookup(
  discoverArtistIds: string[],
  setLibraryLookup: DiscoverDataResult["setLibraryLookup"],
) {
  const discoverArtistIdsKey = discoverArtistIds.join(",");
  useEffect(() => {
    if (discoverArtistIds.length === 0) return;
    const cached = readLibraryLookupCache(discoverArtistIds);
    if (Object.keys(cached).length > 0) {
      setLibraryLookup((prev) => ({ ...prev, ...cached }));
    }
    const missing = discoverArtistIds.filter((id) => cached[id] === undefined);
    if (missing.length === 0) return;
    let cancelled = false;
    const fetchLookup = async () => {
      try {
        const lookup = await lookupArtistsInLibraryBatch(missing);
        if (!cancelled) setLibraryLookup((prev) => ({ ...prev, ...lookup }));
      } catch {
        console.warn("Failed to lookup artists in library");
      }
    };
    void fetchLookup();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [discoverArtistIdsKey]);
}

function DiscoverNewsSection({
  feedStyle,
  articles,
  loading,
  error,
  refreshWarning,
  onDisableFeed,
}: {
  feedStyle: DiscoverFeedStyle;
  articles: NewsResult["articles"];
  loading: boolean;
  error: string | null;
  refreshWarning: string | null | undefined;
  onDisableFeed: NewsResult["disableFeed"] | undefined;
}) {
  const status = loading ? null : error || refreshWarning || "No recent artist news";
  const renderBody = () => {
    if (articles.length > 0) {
      return articles
        .slice(0, DISCOVER_PREVIEW_ITEM_LIMIT)
        .map((article) => (
          <NewsFeedTile
            key={article.id}
            article={article}
            feedStyle={feedStyle}
            onDisableFeed={onDisableFeed}
          />
        ));
    }
    if (status) return <p className="discover-feed-rail__status">{status}</p>;
    return (
      <SkeletonStatus label="Loading artist news" className="discover-feed-rail__skeleton">
        {feedSkeletons(feedStyle)}
      </SkeletonStatus>
    );
  };
  return (
    <DiscoverRail
      title="Artist news"
      viewAllTo="/discover/news"
      className={feedRailClass(feedStyle)}
    >
      {renderBody()}
    </DiscoverRail>
  );
}

function DiscoverRecommendedSection({
  recommendations,
  seeds,
  libraryLookup,
  getArtistLibraryLink,
  handleDiscoveryFeedback,
  artistFeedbackLookup,
  isUpdating,
  updateProgressMessage,
}: {
  recommendations: NonNullable<DiscoverDataResult["data"]>["recommendations"];
  seeds: ReturnType<typeof seedNameSet>;
  libraryLookup: DiscoverDataResult["libraryLookup"];
  getArtistLibraryLink: (artist: DiscoverCardArtist) => { to: string } | null;
  handleDiscoveryFeedback: DiscoverDataResult["handleDiscoveryFeedback"];
  artistFeedbackLookup: DiscoverDataResult["artistFeedbackLookup"];
  isUpdating: boolean;
  updateProgressMessage: string | null;
}) {
  if (recommendations.length > 0) {
    return (
      <DiscoverRail title="Recommended" viewAllTo={lastRecommendedPath()}>
        <>
          {recommendations.slice(0, DISCOVER_PREVIEW_ITEM_LIMIT).map((artist) => (
            <div key={artist.id} className="artist-discover-shelf-card">
              <ArtistCard
                artist={{ ...artist, metaText: recommendationReason(artist, seeds) }}
                isInLibrary={!!libraryLookup[String(getArtistId(artist))]}
                getLibraryLink={getArtistLibraryLink}
                onFeedback={handleDiscoveryFeedback}
                feedbackUsed={getArtistFeedbackFlags(artistFeedbackLookup, artist)}
              />
            </div>
          ))}
          <div className="artist-discover-shelf-card">
            <ViewAllCard to={lastRecommendedPath()} />
          </div>
        </>
      </DiscoverRail>
    );
  }
  if (isUpdating) {
    return (
      <DiscoverRail
        title="Recommended"
        className="discover-rail--placeholder"
        afterTitle={
          <p className="discover-recommended-status" role="status">
            <DotLoader size="xs" label={null} />
            {updateProgressMessage || "Building your recommendations"}
          </p>
        }
      >
        {Array.from({ length: DISCOVER_PREVIEW_ITEM_LIMIT }, (_, index) => (
          <div key={index} className="artist-discover-shelf-card" aria-hidden="true">
            <SkeletonDiscoverCard index={index} />
          </div>
        ))}
      </DiscoverRail>
    );
  }
  return (
    <DiscoverRail title="Recommended" className="discover-rail--placeholder">
      <div className="discover-recommended-empty">
        <p className="discover-recommended-empty__message">
          Add artists you like to get recommendations.
        </p>
        <div className="discover-recommended-empty__actions">
          <RouteLink to="/search" className="btn btn-primary btn-sm">
            Search artists
          </RouteLink>
          <RouteLink to="/library" className="btn btn-secondary btn-sm">
            Browse Library
          </RouteLink>
        </div>
      </div>
    </DiscoverRail>
  );
}

function TicketmasterUnconfiguredNotice({ canManageServer }: { canManageServer: boolean }) {
  return (
    <section className="artist-discover-section">
      <div className="artist-nearby-status">
        <h3 className="artist-nearby-status__title">Ticketmaster not configured</h3>
        <p className="artist-nearby-status__text">
          {canManageServer
            ? "Add a Ticketmaster key in Settings → Discovery to find nearby shows."
            : "An admin needs to add a Ticketmaster key to find nearby shows."}
        </p>
        {canManageServer ? (
          <SettingsLink
            to="notifications/ticketmaster"
            className="btn btn-primary"
            style={{ marginTop: "1rem" }}
          >
            Open Settings
          </SettingsLink>
        ) : null}
      </div>
    </section>
  );
}

function DiscoverShowsSection({
  feedStyle,
  canManageServer,
  nearbyShowsData,
  nearbyShows,
  nearbyShowsLoading,
  nearbyShowsError,
  nearbyLocationMode,
  appliedNearbyZip,
  appliedNearbyCountry,
  nearbyLocationLabel,
  onSelectYourLocation,
  onStartCustomLocation,
  onApplyZip,
}: {
  feedStyle: DiscoverFeedStyle;
  canManageServer: boolean;
  nearbyShowsData: DiscoverDataResult["nearbyShowsData"];
  nearbyShows: NonNullable<DiscoverDataResult["nearbyShowsData"]>["shows"];
  nearbyShowsLoading: boolean;
  nearbyShowsError: string | null;
  nearbyLocationMode: DiscoverDataResult["nearbyLocationMode"];
  appliedNearbyZip: string;
  appliedNearbyCountry: string;
  nearbyLocationLabel: string;
  onSelectYourLocation: () => void;
  onStartCustomLocation: () => void;
  onApplyZip: DiscoverDataResult["setAppliedNearbyZip"];
}) {
  if (nearbyShowsData?.configured === false) {
    return <TicketmasterUnconfiguredNotice canManageServer={canManageServer} />;
  }
  if (nearbyShowsLoading && !nearbyShowsData) {
    return (
      <DiscoverRail title="Shows near you" viewAllTo="/shows" className={feedRailClass(feedStyle)}>
        <SkeletonStatus label="Loading shows near you" className="discover-feed-rail__skeleton">
          {feedSkeletons(feedStyle, feedStyle === "list")}
        </SkeletonStatus>
      </DiscoverRail>
    );
  }
  if (nearbyShowsError) {
    return (
      <section className="artist-discover-section">
        <div className="artist-nearby-status">
          <h3 className="artist-nearby-status__title">Could not load nearby shows.</h3>
          {nearbyShowsError !== "This operation was aborted" ? (
            <p className="artist-nearby-status__text">{nearbyShowsError}</p>
          ) : null}
        </div>
      </section>
    );
  }
  const nearbyHeaderActions = (
    <Suspense fallback={null}>
      <NearbyLocationControl
        locationMode={nearbyLocationMode}
        appliedZip={appliedNearbyZip}
        appliedCountry={appliedNearbyCountry}
        location={nearbyShowsData?.location}
        onSelectYourLocation={onSelectYourLocation}
        onStartCustomLocation={onStartCustomLocation}
        onApplyZip={onApplyZip}
      />
    </Suspense>
  );
  if (nearbyLocationMode === "zip" && !appliedNearbyZip.trim()) {
    return (
      <DiscoverRail title="Shows near you" viewAllTo="/shows" headerActions={nearbyHeaderActions}>
        <div className="artist-nearby-status">
          <h3 className="artist-nearby-status__title">Location not set</h3>
          <p className="artist-nearby-status__text">
            Enter a ZIP or postal code, or use your location.
          </p>
        </div>
      </DiscoverRail>
    );
  }
  if (nearbyShows.length > 0) {
    return (
      <DiscoverRail
        title="Shows near you"
        viewAllTo="/shows"
        headerActions={nearbyHeaderActions}
        className={feedRailClass(feedStyle)}
      >
        {nearbyShows.slice(0, DISCOVER_PREVIEW_ITEM_LIMIT).map((show) => (
          <ShowFeedTile key={show.id} show={show} feedStyle={feedStyle} />
        ))}
      </DiscoverRail>
    );
  }
  return (
    <section className="artist-discover-section">
      <div className="artist-nearby-status">
        <h3 className="artist-nearby-status__title">
          No matching shows near {nearbyLocationLabel}.
        </h3>
      </div>
    </section>
  );
}

type ArtworkLead = {
  image?: string | null;
  mbid?: string | null;
  name?: string | null;
};

type SectionArtworkSources = {
  recentlyAdded: DiscoverDataResult["recentlyAdded"];
  madeForYou: MadeForYouList;
  featuredPlaylists: NonNullable<PlaylistShelfData>["forYou"];
  recentReleases: DiscoverDataResult["recentReleases"];
  newsArticles: NewsResult["articles"];
  nearbyShows: NonNullable<DiscoverDataResult["nearbyShowsData"]>["shows"];
  trendingArtists: TrendingArtistsList | undefined;
  recommendations: NonNullable<DiscoverDataResult["data"]>["recommendations"];
  genreSections: GenreSectionItem[];
};

const SECTION_ARTWORK_GETTERS: Record<
  DiscoverSectionId,
  (sources: SectionArtworkSources) => ArtworkLead | null | undefined
> = {
  recentlyAdded: ({ recentlyAdded }) => {
    const artist = recentlyAdded[0];
    return artist
      ? {
          image: resolveAuthenticatedApiAssetUrl(artist.coverUrl),
          mbid: artist.mbid,
          name: artist.artistName,
        }
      : null;
  },
  madeForYou: ({ madeForYou }) => {
    const playlist = madeForYou[0];
    return playlist ? { image: resolveAuthenticatedApiAssetUrl(playlist.artworkUrl) } : null;
  },
  playlists: ({ featuredPlaylists }) => {
    const playlist = featuredPlaylists[0];
    return playlist ? { image: resolveAuthenticatedApiAssetUrl(playlist.artworkUrl) } : null;
  },
  recentReleases: ({ recentReleases }) =>
    recentReleases[0]
      ? { image: resolveAuthenticatedApiAssetUrl(recentReleases[0].coverUrl) }
      : null,
  news: ({ newsArticles }) => {
    const article = newsArticles[0];
    return article
      ? {
          image: article.imageUrl,
          mbid: article.artists[0]?.artistMbid,
          name: article.artists[0]?.artistName,
        }
      : null;
  },
  recommendedShows: ({ nearbyShows }) => (nearbyShows[0] ? { image: nearbyShows[0].image } : null),
  globalTop: ({ trendingArtists }) => {
    const artist = trendingArtists?.[0];
    return artist ? { image: artist.imageUrl, mbid: artist.mbid, name: artist.name } : null;
  },
  recommended: ({ recommendations }) => {
    const artist = recommendations[0];
    return artist ? { image: artist.image, mbid: getArtistId(artist), name: artist.name } : null;
  },
  genreSections: ({ genreSections }) => {
    const artist = genreSections[0]?.artists[0];
    return artist ? { image: artist.image, mbid: getArtistId(artist), name: artist.name } : null;
  },
};

function DiscoverLoadingView({
  isActuallyUpdating,
  updateProgressMessage,
  discoverSections,
  newsConfigured,
  ticketmasterConfigured,
}: {
  isActuallyUpdating: boolean;
  updateProgressMessage: string | null;
  discoverSections: DiscoverSection[];
  newsConfigured: boolean;
  ticketmasterConfigured: boolean;
}) {
  const loadingMessage = isActuallyUpdating
    ? updateProgressMessage || "Building your recommendations"
    : "Loading recommendations";
  const sectionMayRender = (id: string) =>
    (id !== "news" || newsConfigured) && (id !== "recommendedShows" || ticketmasterConfigured);
  return (
    <div className="artist-discover-page" aria-busy="true">
      <section className="artist-discover-hero">
        <div className="artist-discover-hero__content">
          <div className="artist-discover-hero__header">
            <div className="artist-discover-hero__title-wrap">
              <div className="artist-discover-hero__title-row">
                <h1 className="page-title">Discover</h1>
                <DiscoveryStatusPill isUpdating updateProgressMessage={loadingMessage} />
              </div>
            </div>
          </div>
        </div>
      </section>
      <div aria-hidden="true">
        {discoverSections
          .filter((section) => section.enabled && sectionMayRender(section.id))
          .map((section) => (
            <SkeletonRail key={section.id} kind={SECTION_CARD_KINDS.get(section.id)} />
          ))}
      </div>
    </div>
  );
}

function DiscoverRecentlyAddedSection({
  recentlyAdded,
}: {
  recentlyAdded: DiscoverDataResult["recentlyAdded"];
}) {
  return (
    <DiscoverRail title="Recently added">
      <>
        {recentlyAdded.slice(0, DISCOVER_PREVIEW_ITEM_LIMIT).map((artist) => {
          const addedAt = new Date(artist.added || artist.addedAt || "");
          return (
            <div key={`artist-${artist.id}`} className="artist-discover-shelf-card">
              <ArtistCard
                hideLibraryCheck
                isInLibrary={true}
                artist={{
                  id: artist.mbid || null,
                  libraryPath: `/library/artist/${encodeURIComponent(artist.id)}`,
                  name: artist.artistName,
                  image: resolveAuthenticatedApiAssetUrl(artist.coverUrl) || null,
                  type: "Artist",
                  metaText: "",
                  subtitle: `Added ${formatRelativeTime(addedAt, { unit: "day" })}`,
                  subtitleDetail: formatDate(addedAt),
                }}
              />
            </div>
          );
        })}
      </>
    </DiscoverRail>
  );
}

function DiscoverGenreSections({
  genreSections,
  seeds,
  libraryLookup,
  getArtistLibraryLink,
  handleDiscoveryFeedback,
  artistFeedbackLookup,
}: {
  genreSections: GenreSectionItem[];
  seeds: ReturnType<typeof seedNameSet>;
  libraryLookup: DiscoverDataResult["libraryLookup"];
  getArtistLibraryLink: (artist: DiscoverCardArtist) => { to: string } | null;
  handleDiscoveryFeedback: DiscoverDataResult["handleDiscoveryFeedback"];
  artistFeedbackLookup: DiscoverDataResult["artistFeedbackLookup"];
}) {
  return (
    <div>
      {genreSections.map((genreSection) => {
        const viewAllPath = recommendedListPath({ genre: genreSection.genre });
        return (
          <DiscoverRail
            key={genreSection.genre}
            title={`Because you like ${genreSection.genre}`}
            mobileTitle={genreSection.genre}
            viewAllTo={viewAllPath}
          >
            <>
              {genreSection.artists.slice(0, DISCOVER_PREVIEW_ITEM_LIMIT).map((artist) => (
                <div
                  key={`${genreSection.genre}-${artist.id}`}
                  className="artist-discover-shelf-card"
                >
                  <ArtistCard
                    artist={{ ...artist, metaText: recommendationReason(artist, seeds) }}
                    isInLibrary={!!libraryLookup[String(getArtistId(artist))]}
                    getLibraryLink={getArtistLibraryLink}
                    onFeedback={handleDiscoveryFeedback}
                    feedbackUsed={getArtistFeedbackFlags(artistFeedbackLookup, artist)}
                  />
                </div>
              ))}
              <div className="artist-discover-shelf-card">
                <ViewAllCard to={viewAllPath} />
              </div>
            </>
          </DiscoverRail>
        );
      })}
    </div>
  );
}

type DiscoverSectionRendererProps = {
  section: DiscoverSection;
  sectionPending: Map<string, boolean>;
  sectionAvailability: Record<DiscoverSectionId, boolean>;
  recentlyAdded: DiscoverDataResult["recentlyAdded"];
  madeForYou: MadeForYouList;
  featuredPlaylists: NonNullable<PlaylistShelfData>["forYou"];
  recentReleases: DiscoverDataResult["recentReleases"];
  releaseAction: ReturnType<typeof useReleaseAlbumAction>;
  newsArticles: NewsResult["articles"];
  newsLoading: boolean;
  newsError: string | null;
  newsRefreshWarning: string | null | undefined;
  onDisableNewsFeed: NewsResult["disableFeed"] | undefined;
  recommendations: NonNullable<DiscoverDataResult["data"]>["recommendations"];
  seeds: ReturnType<typeof seedNameSet>;
  libraryLookup: DiscoverDataResult["libraryLookup"];
  getArtistLibraryLink: (artist: DiscoverCardArtist) => { to: string } | null;
  handleDiscoveryFeedback: DiscoverDataResult["handleDiscoveryFeedback"];
  artistFeedbackLookup: DiscoverDataResult["artistFeedbackLookup"];
  isUpdating: boolean;
  updateProgressMessage: string | null;
  canManageServer: boolean;
  nearbyShowsData: DiscoverDataResult["nearbyShowsData"];
  nearbyShows: NonNullable<DiscoverDataResult["nearbyShowsData"]>["shows"];
  nearbyShowsLoading: boolean;
  nearbyShowsError: string | null;
  nearbyLocationMode: DiscoverDataResult["nearbyLocationMode"];
  appliedNearbyZip: string;
  appliedNearbyCountry: string;
  nearbyLocationLabel: string;
  onSelectYourLocation: () => void;
  onStartCustomLocation: () => void;
  onApplyZip: DiscoverDataResult["setAppliedNearbyZip"];
  trendingArtists: TrendingArtistsList | undefined;
  genreSections: GenreSectionItem[];
};

const DISCOVER_SECTION_COMPONENTS: Record<
  DiscoverSectionId,
  (props: DiscoverSectionRendererProps, feedStyle: DiscoverFeedStyle) => ReactNode
> = {
  recentlyAdded: (props) => <DiscoverRecentlyAddedSection recentlyAdded={props.recentlyAdded} />,
  madeForYou: (props) => (
    <DiscoverPlaylistSection
      title="Made for you"
      playlists={props.madeForYou}
      viewAllTo="/discover/playlists/made-for-you"
    />
  ),
  playlists: (props) => (
    <DiscoverPlaylistSection
      title="Playlists"
      playlists={props.featuredPlaylists}
      viewAllTo="/discover/playlists"
    />
  ),
  recentReleases: (props) => (
    <DiscoverRail title="Recent & upcoming releases" viewAllTo="/discover/releases">
      <>
        {props.recentReleases.slice(0, DISCOVER_PREVIEW_ITEM_LIMIT).map((album) => (
          <div key={album.id || album.releaseGroupMbid} className="artist-discover-shelf-card">
            <AlbumCard
              album={album}
              canAddAlbum={props.releaseAction.canAddAlbum}
              isPending={props.releaseAction.isPending(album)}
              onAlbumAction={props.releaseAction.onAlbumAction}
            />
          </div>
        ))}
      </>
    </DiscoverRail>
  ),
  news: (props, feedStyle) => (
    <DiscoverNewsSection
      feedStyle={feedStyle}
      articles={props.newsArticles}
      loading={props.newsLoading}
      error={props.newsError}
      refreshWarning={props.newsRefreshWarning}
      onDisableFeed={props.onDisableNewsFeed}
    />
  ),
  recommended: (props) => (
    <DiscoverRecommendedSection
      recommendations={props.recommendations}
      seeds={props.seeds}
      libraryLookup={props.libraryLookup}
      getArtistLibraryLink={props.getArtistLibraryLink}
      handleDiscoveryFeedback={props.handleDiscoveryFeedback}
      artistFeedbackLookup={props.artistFeedbackLookup}
      isUpdating={props.isUpdating}
      updateProgressMessage={props.updateProgressMessage}
    />
  ),
  recommendedShows: (props, feedStyle) => (
    <DiscoverShowsSection
      feedStyle={feedStyle}
      canManageServer={props.canManageServer}
      nearbyShowsData={props.nearbyShowsData}
      nearbyShows={props.nearbyShows}
      nearbyShowsLoading={props.nearbyShowsLoading}
      nearbyShowsError={props.nearbyShowsError}
      nearbyLocationMode={props.nearbyLocationMode}
      appliedNearbyZip={props.appliedNearbyZip}
      appliedNearbyCountry={props.appliedNearbyCountry}
      nearbyLocationLabel={props.nearbyLocationLabel}
      onSelectYourLocation={props.onSelectYourLocation}
      onStartCustomLocation={props.onStartCustomLocation}
      onApplyZip={props.onApplyZip}
    />
  ),
  globalTop: (props) => (
    <TrendingArtistsRail
      title="Trending artists"
      viewAllTo="/discover/trending"
      artists={(props.trendingArtists ?? []).slice(0, DISCOVER_PREVIEW_ITEM_LIMIT)}
    />
  ),
  genreSections: (props) => (
    <DiscoverGenreSections
      genreSections={props.genreSections}
      seeds={props.seeds}
      libraryLookup={props.libraryLookup}
      getArtistLibraryLink={props.getArtistLibraryLink}
      handleDiscoveryFeedback={props.handleDiscoveryFeedback}
      artistFeedbackLookup={props.artistFeedbackLookup}
    />
  ),
};

function DiscoverSectionRenderer(props: DiscoverSectionRendererProps) {
  const { id } = props.section;
  if (props.sectionPending.get(id)) {
    return (
      <SkeletonStatus label="Loading section">
        <SkeletonRail kind={SECTION_CARD_KINDS.get(id)} />
      </SkeletonStatus>
    );
  }
  if (!props.sectionAvailability[id]) return null;
  return DISCOVER_SECTION_COMPONENTS[id](props, props.section.style ?? "list");
}

function useDiscoverPageState() {
  const afterPaint = useAfterPaint();
  const { user: authUser, bootstrap, hasPermission } = useAuth();
  const { showSuccess, showError } = useToast();
  const newsConfigured = bootstrap?.newsConfigured === true;
  const news = useLibraryNews({
    enabled: afterPaint && newsConfigured,
    limit: 12,
    mode: "top",
    userId: authUser?.id,
  });
  const discover = useDiscoverData();
  const layout = useDiscoverLayoutState({
    defaultSections: DEFAULT_DISCOVER_SECTIONS,
    userId: authUser?.id,
    hasInitialServerLayout: discover.hasInitialServerLayout,
    initialServerLayout: discover.initialServerLayout,
    normalizeLayout: normalizeDiscoverLayout,
    readStoredLayout: readStoredDiscoverLayout,
    writeStoredLayout: writeStoredDiscoverLayout,
    loadServerLayout,
    saveServerLayout,
    showSuccess,
    showError,
  });
  const { data: playlistShelf, isPending: playlistShelfPending } = usePlaylistShelf("featured", {
    enabled: afterPaint,
  });
  const { data: madeForYouData, isPending: madeForYouPending } = useMadeForYou({
    enabled: afterPaint,
  });
  const { data: trending } = useQuery({
    ...trendingChartsQueryOptions(authUser?.id),
    enabled: afterPaint,
  });
  return {
    afterPaint,
    authUser,
    canManageServer: hasPermission("accessSettings"),
    showError,
    newsConfigured,
    news,
    discover,
    layout,
    playlistShelf,
    playlistShelfPending,
    madeForYouData,
    madeForYouPending,
    trendingArtists: trending?.artists ?? undefined,
  };
}

function resolveDiscoverUpdateState(
  data: DiscoverDataResult["data"],
  discoveryStatus: DiscoverDataResult["discoveryStatus"],
) {
  const hasData = Boolean(
    data &&
    (data.recommendations.length > 0 || data.globalTop.length > 0 || data.topGenres.length > 0),
  );
  const isUpdating = Boolean(discoveryStatus?.isUpdating);
  const updateProgressMessage = discoveryStatus?.updateProgressMessage || null;
  const isActuallyUpdating = isUpdating && !hasData;
  return { isUpdating, updateProgressMessage, isActuallyUpdating };
}

function resolveDiscoverLeadArtwork(
  sections: DiscoverSection[],
  sectionPending: Map<string, boolean>,
  artworkSources: SectionArtworkSources,
) {
  const sectionArtwork = (id: DiscoverSectionId) => SECTION_ARTWORK_GETTERS[id](artworkSources);
  const leadSection = sections.find(
    ({ id, enabled }) => enabled && (sectionPending.get(id) || sectionArtwork(id)),
  );
  if (!leadSection || sectionPending.get(leadSection.id)) return null;
  return sectionArtwork(leadSection.id);
}

function resolveNearbyLocationLabel(nearbyShowsData: DiscoverDataResult["nearbyShowsData"]) {
  return nearbyShowsData?.location?.label || nearbyShowsData?.location?.postalCode || "your area";
}

function useDiscoverDerivedState({
  discover,
  news,
  layout,
  playlistShelf,
  playlistShelfPending,
  madeForYouData,
  madeForYouPending,
  newsConfigured,
  trendingArtists,
}: {
  discover: DiscoverDataResult;
  news: NewsResult;
  layout: ReturnType<typeof useDiscoverLayoutState>;
  playlistShelf: PlaylistShelfData | undefined;
  playlistShelfPending: boolean;
  madeForYouData: ReturnType<typeof useMadeForYou>["data"];
  madeForYouPending: boolean;
  newsConfigured: boolean;
  trendingArtists: TrendingArtistsList | undefined;
}) {
  const { data, recentlyAdded, recentReleases, discoveryStatus } = discover;
  const genreSections = useMemo(() => computeDiscoverGenreSections(data), [data]);
  const { isUpdating, updateProgressMessage, isActuallyUpdating } = resolveDiscoverUpdateState(
    data,
    discoveryStatus,
  );

  const recommendations = data?.recommendations ?? [];
  const topGenres = data?.topGenres ?? [];
  const seeds = useMemo(() => seedNameSet(data?.basedOn ?? []), [data?.basedOn]);
  const nearbyShows = discover.nearbyShowsData?.shows ?? [];
  const nearbyLocationLabel = resolveNearbyLocationLabel(discover.nearbyShowsData);
  const featuredPlaylists = useMemo(() => {
    const forYou = playlistShelf?.forYou ?? [];
    return forYou.length > 0 ? forYou : (playlistShelf?.categories[0]?.playlists ?? []);
  }, [playlistShelf]);
  const madeForYou = useMemo(() => madeForYouData?.playlists ?? [], [madeForYouData]);

  const sectionAvailability = useMemo<Record<DiscoverSectionId, boolean>>(
    () => ({
      recentlyAdded: recentlyAdded.length > 0,
      madeForYou: madeForYou.length > 0,
      playlists: featuredPlaylists.length > 0,
      recentReleases: recentReleases.length > 0,
      news: newsConfigured,
      recommended: true,
      recommendedShows: discover.ticketmasterConfigured,
      globalTop: Boolean(trendingArtists?.length),
      genreSections: genreSections.length > 0,
    }),
    [
      recentlyAdded,
      madeForYou,
      featuredPlaylists,
      recentReleases,
      newsConfigured,
      trendingArtists,
      genreSections,
      discover.ticketmasterConfigured,
    ],
  );

  const discoverArtistIds = useMemo(
    () => collectDiscoverArtistIds(data, genreSections, recentlyAdded),
    [data, genreSections, recentlyAdded],
  );
  useDiscoverLibraryLookup(discoverArtistIds, discover.setLibraryLookup);

  const sectionPending = new Map([
    ["recentlyAdded", discover.recentlyAddedPending],
    ["madeForYou", madeForYouPending],
    ["playlists", playlistShelfPending],
    ["recentReleases", discover.recentReleasesPending],
  ]);

  const leadArtwork = resolveDiscoverLeadArtwork(layout.discoverSections, sectionPending, {
    recentlyAdded,
    madeForYou,
    featuredPlaylists,
    recentReleases,
    newsArticles: news.articles,
    nearbyShows,
    trendingArtists,
    recommendations,
    genreSections,
  });

  return {
    genreSections,
    isUpdating,
    updateProgressMessage,
    isActuallyUpdating,
    recommendations,
    topGenres,
    seeds,
    nearbyShows,
    nearbyLocationLabel,
    featuredPlaylists,
    madeForYou,
    sectionAvailability,
    sectionPending,
    leadArtwork,
  };
}

function DiscoverHeroHeader({
  isUpdating,
  updateProgressMessage,
  error,
  topGenres,
}: {
  isUpdating: boolean;
  updateProgressMessage: string | null;
  error: string | null | undefined;
  topGenres: string[];
}) {
  return (
    <section className="artist-discover-hero">
      <div className="artist-discover-hero__content">
        <div className="artist-discover-hero__header">
          <div className="artist-discover-hero__title-wrap">
            <div className="artist-discover-hero__title-row">
              <h1 className="page-title">Discover</h1>
              <DiscoveryStatusPill
                isUpdating={isUpdating}
                updateProgressMessage={updateProgressMessage}
                error={error}
              />
            </div>
          </div>
        </div>
        {topGenres.length > 0 && (
          <div className="discover-tags">
            {topGenres.slice(0, TOP_TAG_LIMIT).map((genre) => (
              <RouteLink
                key={genre}
                to={`/search?q=${encodeURIComponent(`#${genre}`)}&type=tag`}
                className="discover-tag"
              >
                {genre}
              </RouteLink>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function DiscoverPage() {
  useDocumentTitle("Discover");
  const [tint, setTint] = useState<string | null>(null);
  const {
    afterPaint,
    authUser,
    canManageServer,
    showError,
    newsConfigured,
    news,
    discover,
    layout,
    playlistShelf,
    playlistShelfPending,
    madeForYouData,
    madeForYouPending,
    trendingArtists,
  } = useDiscoverPageState();
  const releaseAction = useReleaseAlbumAction();
  const { data, recentlyAdded, recentReleases, error, discoveryStatus } = discover;
  const derived = useDiscoverDerivedState({
    discover,
    news,
    layout,
    playlistShelf,
    playlistShelfPending,
    madeForYouData,
    madeForYouPending,
    newsConfigured,
    trendingArtists,
  });

  const getArtistLibraryLink = useCallback((artist: DiscoverCardArtist) => {
    const to = resolveLibraryArtistPath({ mbid: getArtistId(artist), name: artist.name });
    return to ? { to } : null;
  }, []);

  if ((data === null && !error) || derived.isActuallyUpdating) {
    return (
      <DiscoverLoadingView
        isActuallyUpdating={derived.isActuallyUpdating}
        updateProgressMessage={derived.updateProgressMessage}
        discoverSections={layout.discoverSections}
        newsConfigured={newsConfigured}
        ticketmasterConfigured={discover.ticketmasterConfigured}
      />
    );
  }

  if (error) {
    return (
      <Suspense fallback={null}>
        <StatePanel
          role="alert"
          icon={<AlertCircle />}
          title="Couldn’t load Discover"
          message={error}
          onRetry={() => window.location.reload()}
        />
      </Suspense>
    );
  }

  return (
    <div className="artist-discover-page" style={tint ? { "--collection-tint": tint } : undefined}>
      {afterPaint && derived.leadArtwork ? (
        <Suspense fallback={null}>
          <DiscoverArtistTint
            image={derived.leadArtwork.image}
            mbid={derived.leadArtwork.mbid}
            name={derived.leadArtwork.name}
            onTint={setTint}
          />
        </Suspense>
      ) : null}
      {afterPaint ? (
        <Suspense fallback={null}>
          <DiscoverHistoryPrompt userId={authUser?.id} />
        </Suspense>
      ) : null}
      <DiscoverHeroHeader
        isUpdating={derived.isUpdating}
        updateProgressMessage={derived.updateProgressMessage}
        error={discoveryStatus?.error}
        topGenres={derived.topGenres}
      />

      {layout.discoverSections
        .filter((section) => section.enabled)
        .map((section) => (
          <DiscoverSectionRenderer
            key={section.id}
            section={section}
            sectionPending={derived.sectionPending}
            sectionAvailability={derived.sectionAvailability}
            recentlyAdded={recentlyAdded}
            madeForYou={derived.madeForYou}
            featuredPlaylists={derived.featuredPlaylists}
            recentReleases={recentReleases}
            releaseAction={releaseAction}
            newsArticles={news.articles}
            newsLoading={news.loading}
            newsError={news.error}
            newsRefreshWarning={news.refresh?.warning}
            onDisableNewsFeed={authUser?.role === "admin" ? news.disableFeed : undefined}
            recommendations={derived.recommendations}
            seeds={derived.seeds}
            libraryLookup={discover.libraryLookup}
            getArtistLibraryLink={getArtistLibraryLink}
            handleDiscoveryFeedback={discover.handleDiscoveryFeedback}
            artistFeedbackLookup={discover.artistFeedbackLookup}
            isUpdating={derived.isUpdating}
            updateProgressMessage={derived.updateProgressMessage}
            canManageServer={canManageServer}
            nearbyShowsData={discover.nearbyShowsData}
            nearbyShows={derived.nearbyShows}
            nearbyShowsLoading={discover.nearbyShowsLoading}
            nearbyShowsError={discover.nearbyShowsError}
            nearbyLocationMode={discover.nearbyLocationMode}
            appliedNearbyZip={discover.appliedNearbyZip}
            appliedNearbyCountry={discover.appliedNearbyCountry}
            nearbyLocationLabel={derived.nearbyLocationLabel}
            onSelectYourLocation={() => discover.setNearbyLocationMode("ip")}
            onStartCustomLocation={() => discover.setNearbyLocationMode("zip")}
            onApplyZip={discover.setAppliedNearbyZip}
            trendingArtists={trendingArtists}
            genreSections={derived.genreSections}
          />
        ))}

      <footer className="discover-page__footer">
        <button
          type="button"
          onClick={() => {
            layout.setDraftSections(layout.discoverSections.map((item) => ({ ...item })));
            layout.setShowDiscoverModal(true);
          }}
          className="discover-page__customize-link"
        >
          Customize Discover
        </button>
      </footer>

      {layout.showDiscoverModal ? (
        <Suspense fallback={null}>
          <DiscoverLayoutModal
            open={layout.showDiscoverModal}
            sections={layout.draftSections}
            onSectionsChange={layout.setDraftSections}
            sectionAvailability={derived.sectionAvailability}
            isSaving={layout.isSavingDiscoverLayout}
            onClose={() => layout.setShowDiscoverModal(false)}
            onSave={() => {
              layout.saveDiscoverLayout(layout.draftSections).catch((err: unknown) => {
                showError(asApiError(err)?.message || "Failed to save layout");
              });
            }}
            onReset={() =>
              layout.setDraftSections(DEFAULT_DISCOVER_SECTIONS.map((item) => ({ ...item })))
            }
          />
        </Suspense>
      ) : null}
    </div>
  );
}

export default DiscoverPage;
