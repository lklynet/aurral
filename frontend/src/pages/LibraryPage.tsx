import { CatalogFavorites } from "./library/CatalogFavorites";
import { useCatalogFavorites } from "../hooks/useCatalogFavorites";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { Link, useNavigate, useNavigationType, useParams, useSearchParams } from "react-router";
import {
  ArrowDownAZ,
  ArrowUpZA,
  Fingerprint,
  Grid3X3,
  Info,
  List,
  ListFilter,
  MoreVertical,
  Play,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  Search,
  Shuffle,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from "../components/icons";

import { DotLoader } from "../components/DotLoader";
import { FriendDot, FriendSourceDot } from "../components/FriendSourceDot";
import {
  groupMenuItems,
  LibraryItemMenu,
  type LibraryMenuItem,
} from "../components/LibraryItemMenu";
import { Select, type SelectOption } from "../components/Select";
import TooltipButton from "../components/TooltipButton";
import { FavoriteButton } from "../components/FavoriteButton";
import RouteLink from "../components/RouteLink";
import {
  SkeletonLibraryArtist,
  SkeletonLibraryGrid,
  SkeletonShape,
  SkeletonStatus,
  SkeletonText,
  SkeletonTrackList,
} from "../components/Skeletons";
import { useAuth } from "../contexts/AuthContext";
import { SettingsLink } from "../navigation/settingsRoute";
import { useToast } from "../contexts/ToastContext";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { resolveEntityFriend, useConnectedFriendLibraries } from "../hooks/useFriendLibraries.ts";
import { libraryClient } from "../utils/api/clients/library.ts";
import {
  clearLibraryPageCache,
  getLibraryPage,
  getDownloadStatus,
  invalidateLibraryViews,
} from "../utils/api/endpoints/library.ts";
import { asApiError } from "../utils/api/core.ts";
import {
  type LibraryAlbum,
  type LibraryArtist,
  type LibraryTrack,
  albumCardMeta,
  favoriteId,
  firstAvailableFile,
} from "../utils/libraryPageData.ts";
import { describeAlbumStatus, shouldPollAlbumStatuses } from "../utils/albumStatus.ts";
import { useArtistMonitoring } from "../components/ArtistMonitoringButtons";
import { LIBRARY_VIEWS } from "../navigation/libraryNavConfig";
import {
  HOME_ALBUM_RAILS,
  LIBRARY_PAGE_SIZE,
  LIBRARY_PAGE_SIZES,
  LIBRARY_STATUS_LABELS,
  LIBRARY_STATUS_OPTIONS,
  libraryDefaultSort,
  libraryListParams,
  librarySortOptions,
  libraryTabForSection,
  pageSizeParams,
  libraryViewQueryOptions,
  resolveLibrarySection,
  type LibraryViewLibrary,
} from "../utils/libraryViewQuery.ts";
import type { ArtistMatchResult } from "./library/MatchModal";
import { DiscoverRail } from "../components/DiscoverRail";
import { LibraryHomeMixes } from "./library/LibraryHomeMixes";
import { LibraryHomePlaylists } from "./library/LibraryHomePlaylists";
import { useResponsiveReleaseLimit } from "./ArtistDetails/hooks/useResponsiveReleaseLimit";
import { queryKeys } from "../queryClient.ts";
import Tooltip from "../components/Tooltip";
import type { LibraryQueueSpec } from "../utils/audioQueue.ts";
import { LIBRARY_SOURCE, useLibraryActions } from "./library/useLibraryActions.tsx";
import type { AlbumCardOptions } from "./library/LibraryArtistDetail.tsx";

const Pagination = lazy(() => import("../components/Pagination"));
const TrackList = lazy(() =>
  import("../components/TrackList").then((module) => ({ default: module.TrackList })),
);
const ArtistMatchModal = lazy(() =>
  import("./library/MatchModal").then((module) => ({ default: module.ArtistMatchModal })),
);
const LibraryArtistDetail = lazy(() =>
  import("./library/LibraryArtistDetail.tsx").then((module) => ({
    default: module.LibraryArtistDetail,
  })),
);
import {
  type LibraryPageTrack,
  type LibraryRemoval,
  Cover,
  EmptyState,
  hasMbid,
  text,
  useFriendLibrariesRefresh,
  useLibraryViewData,
  waitForLibraryScan,
  type LibraryScanStatus,
} from "./library/libraryShared.tsx";
import { LibraryScanProgress } from "./library/LibraryScanProgress.tsx";
import { useLibraryRescan } from "./library/libraryRescans.ts";
import { getApiErrorMessage, getApiErrorText } from "../utils/api/errors.ts";
import { genreKey } from "../../../lib/genreKey.ts";

type LibraryData = LibraryViewLibrary;

type LibraryGenre = LibraryData["genres"][number];

type GenreSource = { metadata?: object | null };

const nestedField = (value: unknown, key: string): unknown =>
  value && typeof value === "object" ? Reflect.get(value, key) : undefined;

const metadataGenres = (entity: GenreSource | null | undefined) => {
  const metadata = entity?.metadata;
  return [
    nestedField(metadata, "genres"),
    nestedField(metadata, "genre"),
    nestedField(nestedField(metadata, "common"), "genres"),
    nestedField(nestedField(metadata, "common"), "genre"),
    nestedField(nestedField(metadata, "tags"), "genres"),
    nestedField(nestedField(metadata, "tags"), "genre"),
  ]
    .flatMap((value): unknown[] => (Array.isArray(value) ? value : [value]))
    .flatMap((value) => String(value || "").split(";"))
    .map(text)
    .filter(Boolean)
    .filter((value, index, values) => values.indexOf(value) === index);
};

const hasGenre = (genre: string, ...entities: (GenreSource | null | undefined)[]) => {
  if (!genre) return true;
  const wanted = genreKey(genre);
  return entities.flatMap(metadataGenres).some((value) => genreKey(value) === wanted);
};

const QUERY_DEBOUNCE_MS = 250;

const canRemoveLibraryArtist = (artist: LibraryArtist) =>
  Boolean(artist.mbid) || artist.sources.some((source) => source === "aurral") === true;

const artistAlbumTotal = (artist: LibraryArtist) =>
  ("albumCount" in artist ? artist.albumCount : undefined) ?? artist.albumIds.length;

const inPageOrder = <Entity extends { id: string | number }>(
  items: readonly { id: string | number }[],
  entities: readonly Entity[],
) => {
  const byId = new Map(entities.map((entity) => [String(entity.id), entity]));
  return items.map((item) => byId.get(String(item.id))).filter((entity) => entity !== undefined);
};

const entityMatches = (
  entity:
    | {
        name?: string | null;
        title?: string | null;
        artistName?: unknown;
        albumArtist?: string | null;
        albumName?: unknown;
      }
    | null
    | undefined,
  query: string,
) => {
  if (!query) return true;
  return [
    entity?.name,
    entity?.title,
    entity?.artistName,
    entity?.albumArtist,
    entity?.albumName,
  ].some((value) => text(value).toLocaleLowerCase().includes(query));
};

const ACTIVE_SCAN_STATUSES: (string | undefined)[] = ["queued", "running"];

const ALBUM_CARD_DEFAULTS = {
  showArtist: true,
  showType: true,
  showTotal: true,
};

function formatRefreshError(requestError: unknown) {
  return (
    getApiErrorText(requestError, "message") ||
    asApiError(requestError)?.message ||
    "Library refresh failed"
  );
}

function formatArtistMbidSavedMessage(previousName: string, result: ArtistMatchResult) {
  if (result.merged) return `Merged ${previousName} into ${result.name}`;
  if (result.mbid) return `Matched ${previousName} to ${result.musicbrainzName || "MusicBrainz"}`;
  return `Removed the match from ${previousName}`;
}

function resolveLibraryDocumentTitle(
  isDetail: boolean,
  artistName: string | null | undefined,
  section: string,
  selectedGenre: string,
  filterArtistName: string | undefined,
) {
  if (isDetail) return artistName || "Library";
  if (section === "albums" && selectedGenre) return selectedGenre;
  return filterArtistName || "Library";
}

function resolveLibraryPageTitle(
  section: string,
  selectedGenre: string,
  filterArtistName: string | undefined,
  sectionLabel: string,
) {
  if (section === "home") return "Library";
  if (section === "albums" && selectedGenre) return selectedGenre;
  return filterArtistName || sectionLabel;
}

function LibraryEmptyState({ route, filtered }: { route: LibraryRouteState; filtered: boolean }) {
  const { hasPermission } = useAuth();
  if (filtered || route.effectiveSource) {
    return <EmptyState title="No matches" message="Try a different search or clear the filter." />;
  }
  if (route.section === "favorites") {
    return <EmptyState title="No favorites" message="Favorite music to find it here." />;
  }
  return (
    <EmptyState
      title="Your Library is empty"
      message={
        route.section === "home" && hasPermission("accessSettings") ? (
          <SettingsLink to="library">Add existing music</SettingsLink>
        ) : (
          "Music appears here after a Library scan."
        )
      }
    />
  );
}

function resolveScanProgressBanner(
  refreshing: boolean,
  scanStatus: LibraryScanStatus | null,
  rescan: ReturnType<typeof useLibraryRescan>,
) {
  if (refreshing) return <LibraryScanProgress status={scanStatus} />;
  if (rescan) return <LibraryScanProgress status={rescan.status} subject={rescan.label} />;
  return null;
}

function computePageData(
  queryData:
    | Awaited<ReturnType<NonNullable<ReturnType<typeof libraryViewQueryOptions>["queryFn"]>>>
    | undefined,
  isPreviewLibrary: boolean,
  isDetail: boolean,
  section: string,
) {
  if (!queryData || isPreviewLibrary || isDetail || section === "favorites") return null;
  if (section === "home") {
    if (queryData.homeData) return { kind: "home", total: queryData.homeData.total };
    const { nextData } = queryData;
    if (!Array.isArray(nextData)) return null;
    const total = nextData.reduce(
      (count, page, index) =>
        page.kind === "tracks" || HOME_ALBUM_RAILS[index]?.sort === "newest"
          ? count + page.total
          : count,
      0,
    );
    return { kind: "home", total };
  }
  const { nextData } = queryData;
  return nextData && "kind" in nextData ? nextData : null;
}

type ComputedPageData = ReturnType<typeof computePageData>;

function computeFavoritePages(
  queryData:
    | Awaited<ReturnType<NonNullable<ReturnType<typeof libraryViewQueryOptions>["queryFn"]>>>
    | undefined,
  isPreviewLibrary: boolean,
  section: string,
) {
  if (section !== "favorites" || isPreviewLibrary || !Array.isArray(queryData?.nextData)) {
    return null;
  }
  const [artists, albums, tracks] = queryData.nextData;
  return {
    artists: artists?.kind === "artists" ? artists : null,
    albums: albums?.kind === "albums" ? albums : null,
    tracks: tracks?.kind === "tracks" ? tracks : null,
  };
}

type ComputedFavoritePages = ReturnType<typeof computeFavoritePages>;

type LibraryListStatus = ReturnType<typeof libraryListParams>["status"];

function computeListTotal(
  favoritePages: ComputedFavoritePages,
  pageData: ComputedPageData,
  tab: string | undefined,
) {
  if (favoritePages) {
    return Math.max(...Object.values(favoritePages).map((page) => Number(page?.total) || 0));
  }
  if (pageData && "pageSize" in pageData && pageData.kind === tab && tab !== "genres") {
    return Number(pageData.total) || 0;
  }
  return 0;
}

function computeActiveCount({
  section,
  tab,
  pageData,
  favoriteCount,
  libraryAlbumsCount,
  ownedTracksCount,
  filteredArtistsCount,
  filteredAlbumsCount,
  filteredTracksCount,
  sortedGenresCount,
}: {
  section: string;
  tab: string | undefined;
  pageData: ComputedPageData;
  favoriteCount: number;
  libraryAlbumsCount: number;
  ownedTracksCount: number;
  filteredArtistsCount: number;
  filteredAlbumsCount: number;
  filteredTracksCount: number;
  sortedGenresCount: number;
}) {
  if (section === "home") return pageData?.total ?? libraryAlbumsCount + ownedTracksCount;
  if (section === "favorites") return favoriteCount;
  if (pageData && pageData.kind === tab) return pageData.total;
  const counts: Partial<Record<string, number>> = {
    artists: filteredArtistsCount,
    albums: filteredAlbumsCount,
    tracks: filteredTracksCount,
  };
  return (tab ? counts[tab] : undefined) ?? sortedGenresCount;
}

function computeHomeRails(
  section: string,
  isPreviewLibrary: boolean,
  albums: LibraryAlbum[],
  queryData:
    | Awaited<ReturnType<NonNullable<ReturnType<typeof libraryViewQueryOptions>["queryFn"]>>>
    | undefined,
) {
  if (section !== "home") return [];
  if (isPreviewLibrary) return [{ ...HOME_ALBUM_RAILS[2], albums }];
  const albumsById = new Map(albums.map((album) => [String(album.id), album]));
  if (queryData?.homeData) {
    const { rails } = queryData.homeData;
    return HOME_ALBUM_RAILS.map((rail) => ({
      ...rail,
      albums: rails[rail.sort]
        .map((id) => albumsById.get(String(id)))
        .filter((album) => album !== undefined),
    }));
  }
  const pages = Array.isArray(queryData?.nextData) ? queryData.nextData : [];
  return HOME_ALBUM_RAILS.map((rail, index) => {
    const page = pages[index];
    const items = page?.kind === "albums" ? page.albums : [];
    return {
      ...rail,
      albums: items
        .map((item) => albumsById.get(String(item.id)))
        .filter((album) => album !== undefined),
    };
  });
}

function computeGenreStats(library: LibraryData, ownedLibraryTracks: LibraryPageTrack[]) {
  if (library.genres.length) return library.genres;
  const stats = new Map<string, LibraryGenre>();
  const add = (genre: string, kind: "artists" | "albums" | "tracks") => {
    const entry = stats.get(genre) || { name: genre, artists: 0, albums: 0, tracks: 0 };
    entry[kind] += 1;
    stats.set(genre, entry);
  };
  library.artists.forEach((artist) =>
    metadataGenres(artist).forEach((genre) => add(genre, "artists")),
  );
  library.albums.forEach((album) => metadataGenres(album).forEach((genre) => add(genre, "albums")));
  ownedLibraryTracks.forEach((track) =>
    metadataGenres(track).forEach((genre) => add(genre, "tracks")),
  );
  return [...stats.values()].sort((left, right) => left.name.localeCompare(right.name));
}

function buildQueueFilterBase({
  effectiveSource,
  normalizedQuery,
  selectedGenre,
  selectedStatus,
  sortMode,
  sortDirection,
}: {
  effectiveSource: string;
  normalizedQuery: string;
  selectedGenre: string;
  selectedStatus: LibraryListStatus;
  sortMode: string;
  sortDirection: string;
}) {
  return {
    ...(effectiveSource && { source: effectiveSource }),
    ...(normalizedQuery && { query: normalizedQuery }),
    ...(selectedGenre && { genre: selectedGenre }),
    ...(selectedStatus && { status: selectedStatus }),
    sort: sortMode,
    direction: sortDirection,
  };
}

function computeHomeQueueSpec({
  effectiveSource,
  homeTrackTotal,
  homeTracksPage,
  ownedTracksCount,
}: {
  effectiveSource: string;
  homeTrackTotal: number | undefined;
  homeTracksPage: { total: number; hasMore: boolean } | null;
  ownedTracksCount: number;
}): LibraryQueueSpec {
  const total = homeTrackTotal ?? homeTracksPage?.total ?? ownedTracksCount;
  return {
    ...(effectiveSource && { source: effectiveSource }),
    sort: "newest",
    direction: "asc",
    nextOffset: ownedTracksCount,
    hasMore: homeTracksPage?.hasMore ?? total > ownedTracksCount,
    partial: total > ownedTracksCount,
  };
}

function computePagedQueueWindow({
  loaded,
  total,
  pageCount,
  pageIndex,
  listPageSize,
  hasMore,
  zeroEmptyFallback,
}: {
  loaded: number;
  total: number;
  pageCount: number;
  pageIndex: number;
  listPageSize: number;
  hasMore: boolean;
  zeroEmptyFallback: boolean;
}) {
  const pageStart = (pageIndex - 1) * listPageSize;
  let nextOffset = pageStart;
  if (loaded > 0) nextOffset = pageStart + pageCount;
  else if (zeroEmptyFallback && pageCount === 0) nextOffset = 0;
  return {
    nextOffset,
    hasMore: loaded > 0 ? hasMore : total > (zeroEmptyFallback ? 0 : pageStart),
    partial: pageIndex > 1 || hasMore || total > loaded,
  };
}

function computeTracksQueueSpec({
  pageData,
  filteredTracksCount,
  pageIndex,
  listPageSize,
  effectiveSource,
  normalizedQuery,
  selectedGenre,
  selectedStatus,
  selectedArtist,
  sortMode,
  sortDirection,
}: {
  pageData: ComputedPageData;
  filteredTracksCount: number;
  pageIndex: number;
  listPageSize: number;
  effectiveSource: string;
  normalizedQuery: string;
  selectedGenre: string;
  selectedStatus: LibraryListStatus;
  selectedArtist: string | null;
  sortMode: string;
  sortDirection: string;
}): LibraryQueueSpec {
  const tracksPage =
    pageData && "tracks" in pageData && pageData.kind === "tracks" ? pageData : null;
  return {
    ...buildQueueFilterBase({
      effectiveSource,
      normalizedQuery,
      selectedGenre,
      selectedStatus,
      sortMode,
      sortDirection,
    }),
    ...(selectedArtist && { artistId: selectedArtist }),
    ...computePagedQueueWindow({
      loaded: filteredTracksCount,
      total: tracksPage?.total ?? filteredTracksCount,
      pageCount: tracksPage?.tracks.length ?? filteredTracksCount,
      pageIndex,
      listPageSize,
      hasMore: tracksPage?.hasMore ?? false,
      zeroEmptyFallback: false,
    }),
  };
}

function computeFavoritesQueueSpec({
  favoritePages,
  favoriteTracksCount,
  pageIndex,
  listPageSize,
  effectiveSource,
  normalizedQuery,
  selectedGenre,
  selectedStatus,
  sortMode,
  sortDirection,
}: {
  favoritePages: ComputedFavoritePages;
  favoriteTracksCount: number;
  pageIndex: number;
  listPageSize: number;
  effectiveSource: string;
  normalizedQuery: string;
  selectedGenre: string;
  selectedStatus: LibraryListStatus;
  sortMode: string;
  sortDirection: string;
}): LibraryQueueSpec {
  const favTracks = favoritePages?.tracks;
  return {
    favorite: true,
    ...buildQueueFilterBase({
      effectiveSource,
      normalizedQuery,
      selectedGenre,
      selectedStatus,
      sortMode,
      sortDirection,
    }),
    ...computePagedQueueWindow({
      loaded: favoriteTracksCount,
      total: favTracks?.total ?? favoriteTracksCount,
      pageCount: favTracks?.tracks.length ?? favoriteTracksCount,
      pageIndex,
      listPageSize,
      hasMore: favTracks?.hasMore ?? false,
      zeroEmptyFallback: true,
    }),
  };
}

function useLibraryRefresh(
  showError: (message: string) => void,
  showSuccess: (message: string) => void,
) {
  const [refreshing, setRefreshing] = useState(false);
  const [scanStatus, setScanStatus] = useState<LibraryScanStatus | null>(null);
  const [unfinishedFullScan, setUnfinishedFullScan] = useState<{ percent: number } | null>(null);
  const refreshAttemptRef = useRef(0);

  useEffect(
    () => () => {
      refreshAttemptRef.current += 1;
    },
    [],
  );

  const pollLibraryRefresh = useCallback(
    async (jobId: number, attempt: number, successMessage = "") => {
      const done = await waitForLibraryScan(
        jobId,
        () => refreshAttemptRef.current === attempt,
        setScanStatus,
      );
      if (done && successMessage) showSuccess(successMessage);
    },
    [showSuccess],
  );

  const loadUnfinishedFullScan = useCallback(async () => {
    try {
      const current = await parseResponse(libraryClient.refresh.$get());
      setUnfinishedFullScan(current.unfinishedFullScan ?? null);
    } catch {}
  }, []);

  const runTrackedRefresh = useCallback(
    async (attempt: number, work: () => Promise<void>) => {
      try {
        await work();
      } catch (requestError) {
        if (refreshAttemptRef.current === attempt) showError(formatRefreshError(requestError));
      } finally {
        if (refreshAttemptRef.current === attempt) {
          setRefreshing(false);
          setScanStatus(null);
          void loadUnfinishedFullScan();
        }
      }
    },
    [loadUnfinishedFullScan, showError],
  );

  useEffect(() => {
    let mounted = true;
    const restoreLibraryRefresh = async () => {
      try {
        const active = await parseResponse(libraryClient.refresh.$get());
        if (mounted) setUnfinishedFullScan(active.unfinishedFullScan ?? null);
        const { jobId } = active;
        if (!mounted || !jobId || !ACTIVE_SCAN_STATUSES.includes(active.status?.status)) {
          return;
        }
        const attempt = refreshAttemptRef.current + 1;
        refreshAttemptRef.current = attempt;
        setRefreshing(true);
        await runTrackedRefresh(attempt, () => pollLibraryRefresh(jobId, attempt));
      } catch {}
    };
    void restoreLibraryRefresh();
    return () => {
      mounted = false;
    };
  }, [pollLibraryRefresh, runTrackedRefresh]);

  const refreshLibrary = useCallback(
    async (mode: "quick" | "full", fresh = false) => {
      if (refreshing) return;
      const attempt = refreshAttemptRef.current + 1;
      refreshAttemptRef.current = attempt;
      setRefreshing(true);
      if (mode === "full") setUnfinishedFullScan(null);
      await runTrackedRefresh(attempt, async () => {
        clearLibraryPageCache();
        const queued = await parseResponse(
          libraryClient.refresh.$post({ json: { mode, ...(fresh && { fresh }) } }),
        );
        if (!queued.jobId) throw new Error("Library refresh did not start");
        await pollLibraryRefresh(
          queued.jobId,
          attempt,
          mode === "full" ? "Full scan complete" : "Library refreshed",
        );
      });
    },
    [pollLibraryRefresh, refreshing, runTrackedRefresh],
  );

  return { refreshing, scanStatus, unfinishedFullScan, refreshLibrary };
}

function LibraryRefreshMenu({
  refreshing,
  unfinishedFullScan,
  onRefresh,
}: {
  refreshing: boolean;
  unfinishedFullScan: { percent: number } | null;
  onRefresh: (mode: "quick" | "full", fresh?: boolean) => void;
}) {
  const fullItems: LibraryMenuItem[] = unfinishedFullScan
    ? [
        {
          id: "full",
          label: `Resume full scan from ${unfinishedFullScan.percent}%`,
          icon: ScanSearch,
          disabled: refreshing,
          onSelect: () => onRefresh("full"),
        },
        {
          id: "full-fresh",
          label: "Start a fresh full scan",
          icon: RotateCcw,
          disabled: refreshing,
          onSelect: () => onRefresh("full", true),
        },
      ]
    : [
        {
          id: "full",
          label: "Full scan (re-read every file)",
          icon: ScanSearch,
          disabled: refreshing,
          onSelect: () => onRefresh("full"),
        },
      ];

  return (
    <LibraryItemMenu
      label="Library refresh"
      triggerLabel={refreshing ? "Refreshing library…" : "Refresh library"}
      triggerIcon={
        <>
          {refreshing ? <DotLoader size="sm" label={null} /> : <RefreshCw aria-hidden="true" />}
          <MoreVertical aria-hidden="true" />
        </>
      }
      items={[
        {
          id: "quick",
          label: "Quick scan",
          icon: RefreshCw,
          disabled: refreshing,
          onSelect: () => onRefresh("quick"),
        },
        ...fullItems,
      ]}
    />
  );
}

function LibrarySectionHeader({
  title,
  count,
  path = "",
}: {
  title: string;
  count?: number | null;
  path?: string;
}) {
  return (
    <div className="native-library-section-heading">
      <div>
        <h2>{title}</h2>
        {count != null && <span>{count}</span>}
      </div>
      {path && (
        <RouteLink to={path} className="section-show-all">
          Show all
        </RouteLink>
      )}
    </div>
  );
}

function LibrarySectionSkeleton({
  section,
  tab,
  viewMode,
  homeAlbumsGridRef,
  homeAlbumColumns,
}: {
  section: string;
  tab: string | undefined;
  viewMode: string;
  homeAlbumsGridRef: ReturnType<typeof useResponsiveReleaseLimit>[0];
  homeAlbumColumns: number;
}) {
  if (section === "home") {
    return (
      <div className="native-library-home">
        <section className="native-library-section">
          <LibrarySectionHeader title="Genres" />
          <div className="native-library-genre-grid">
            {Array.from({ length: 12 }, (_, index) => (
              <SkeletonShape key={index} className="native-library-genre-card" />
            ))}
          </div>
        </section>
        <section className="native-library-section">
          <LibrarySectionHeader title={HOME_ALBUM_RAILS[0].title} />
          <SkeletonLibraryGrid ref={homeAlbumsGridRef} count={homeAlbumColumns} />
        </section>
      </div>
    );
  }
  if (section === "favorites") {
    return (
      <div className="native-library-favorites">
        <section className="native-library-section">
          <LibrarySectionHeader title="Artists" />
          <SkeletonLibraryGrid
            kind="artist"
            className="native-library-grid native-library-grid--artists"
          />
        </section>
      </div>
    );
  }
  if (tab === "tracks") return <SkeletonTrackList count={12} />;
  if (tab === "genres") {
    return (
      <div className="native-library-genre-list">
        <div className="native-library-genre-row native-library-genre-row--heading">
          <span>Genre</span>
          <span>Artists</span>
          <span>Albums</span>
          <span>Tracks</span>
        </div>
        {Array.from({ length: 12 }, (_, index) => (
          <div key={index} className="native-library-genre-row">
            <strong>
              <SkeletonText width={index % 2 ? "6em" : "8em"} />
            </strong>
            <span>
              <SkeletonText width="2em" />
            </span>
            <span>
              <SkeletonText width="2em" />
            </span>
            <span>
              <SkeletonText width="2em" />
            </span>
          </div>
        ))}
      </div>
    );
  }
  const isArtists = tab === "artists";
  return (
    <SkeletonLibraryGrid
      kind={isArtists ? "artist" : "album"}
      className={
        "native-library-grid" +
        (isArtists ? " native-library-grid--artists" : "") +
        (viewMode === "list" ? " is-list" : "")
      }
    />
  );
}

function LibraryStatusView({
  loading,
  error,
  isDetail,
  section,
  tab,
  viewMode,
  homeAlbumsGridRef,
  homeAlbumColumns,
  refreshing,
  onRefresh,
}: {
  loading: boolean;
  error: string | null;
  isDetail: boolean;
  section: string;
  tab: string | undefined;
  viewMode: string;
  homeAlbumsGridRef: ReturnType<typeof useResponsiveReleaseLimit>[0];
  homeAlbumColumns: number;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  if (loading) {
    if (isDetail) {
      return (
        <div className="native-library-content">
          <SkeletonLibraryArtist label="Loading library" />
        </div>
      );
    }
    return (
      <SkeletonStatus label="Loading library" className="native-library-content">
        <LibrarySectionSkeleton
          section={section}
          tab={tab}
          viewMode={viewMode}
          homeAlbumsGridRef={homeAlbumsGridRef}
          homeAlbumColumns={homeAlbumColumns}
        />
      </SkeletonStatus>
    );
  }
  if (!error) return null;
  return (
    <div className="native-library-state" role="alert">
      <strong>Library unavailable</strong>
      <span>{error}</span>
      <button
        type="button"
        className="native-library-state__action"
        onClick={onRefresh}
        disabled={refreshing}
      >
        {refreshing ? <DotLoader size="sm" label={null} /> : null}
        {refreshing ? "Refreshing…" : "Refresh library"}
      </button>
    </div>
  );
}

function AlbumCardMetaSummary({
  meta,
  showTotal,
  downloadStatus,
  cardStatus,
}: {
  meta: ReturnType<typeof albumCardMeta>;
  showTotal: boolean;
  downloadStatus: string | undefined;
  cardStatus: ReturnType<typeof describeAlbumStatus> | null;
}) {
  const showWarningPartial = meta.partial && downloadStatus !== "unreleased";
  const detailText =
    showTotal || meta.partial
      ? [meta.details, meta.count].filter(Boolean).join(" · ")
      : meta.details;
  return (
    <span className="native-library-card__meta">
      {cardStatus && (
        <span className="native-library-card__status" data-tone={cardStatus.tone}>
          {cardStatus.label + " · "}
        </span>
      )}
      {showWarningPartial ? (
        <>
          {meta.details && meta.details + " · "}
          <span className="native-library-card__status" data-tone="warning">
            {meta.count}
            <span className="sr-only"> available</span>
          </span>
        </>
      ) : (
        detailText
      )}
    </span>
  );
}

function LibraryFilterPanel({
  selectedGenre,
  selectedStatus,
  genreStats,
  tab,
  hasActiveFilters,
  onChangeGenre,
  onChangeStatus,
  onClearFilters,
}: {
  selectedGenre: string;
  selectedStatus: LibraryListStatus;
  genreStats: LibraryGenre[];
  tab: string | undefined;
  hasActiveFilters: boolean;
  onChangeGenre: (genre: string) => void;
  onChangeStatus: (status: string) => void;
  onClearFilters: () => void;
}) {
  return (
    <div id="library-filters" className="native-library-filter-panel">
      <Select
        className="native-library-filter-genre"
        value={selectedGenre}
        onChange={onChangeGenre}
        aria-label="Filter by genre"
        options={[
          { value: "", label: "All genres" },
          ...genreStats.map((genre) => ({ value: genre.name, label: genre.name })),
        ]}
      />
      <Select
        className="native-library-filter-status"
        value={selectedStatus ?? ""}
        onChange={onChangeStatus}
        aria-label={tab === "artists" ? "Filter artists by status" : "Filter by status"}
        options={LIBRARY_STATUS_OPTIONS}
      />
      {hasActiveFilters && (
        <button
          type="button"
          className="native-library-filter-reset"
          aria-label="Clear library filters"
          onClick={onClearFilters}
        >
          <X aria-hidden="true" />
          Clear
        </button>
      )}
    </div>
  );
}

function LibraryToolbarSearch({
  query,
  lowerLabel,
  onChangeQuery,
}: {
  query: string;
  lowerLabel: string;
  onChangeQuery: (value: string) => void;
}) {
  return (
    <label className="native-library-search">
      <Search aria-hidden="true" />
      <input
        type="search"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        value={query}
        onChange={(event) => onChangeQuery(event.target.value)}
        placeholder={"Search " + lowerLabel}
        aria-label={"Search " + lowerLabel}
        autoFocus
      />
      {query && (
        <TooltipButton onClick={() => onChangeQuery("")} label="Clear search" className="btn">
          <X aria-hidden="true" />
        </TooltipButton>
      )}
    </label>
  );
}

function LibraryToolbarSort({
  sortOptions,
  sortMode,
  defaultSort,
  sortDirection,
  lowerLabel,
  onUpdateParams,
}: {
  sortOptions: SelectOption<string>[];
  sortMode: string;
  defaultSort: string;
  sortDirection: string;
  lowerLabel: string;
  onUpdateParams: (
    changes: Record<string, string | number | null | undefined>,
    options?: { replace?: boolean },
  ) => void;
}) {
  const isAsc = sortDirection === "asc";
  return (
    <>
      <div className="native-library-sort">
        <Select
          className=""
          value={sortMode}
          onChange={(sort) =>
            onUpdateParams(
              { sort: sort === defaultSort ? null : sort, page: null },
              { replace: true },
            )
          }
          aria-label={"Sort " + lowerLabel}
          options={sortOptions}
        />
      </div>
      <span className="native-library-toolbar-divider" aria-hidden="true" />
      <TooltipButton
        className="native-library-icon-button"
        onClick={() =>
          onUpdateParams({ dir: isAsc ? "desc" : null, page: null }, { replace: true })
        }
        label={isAsc ? "Descending" : "Ascending"}
        aria-label={isAsc ? "Sort descending" : "Sort ascending"}
      >
        {isAsc ? <ArrowDownAZ aria-hidden="true" /> : <ArrowUpZA aria-hidden="true" />}
      </TooltipButton>
    </>
  );
}

function LibraryToolbar({
  section,
  tab,
  sectionLabel,
  viewMode,
  query,
  isSearchVisible,
  sortOptions,
  sortMode,
  defaultSort,
  sortDirection,
  hasActiveFilters,
  filtersVisible,
  appliedFilters,
  filterButtonRef,
  onChangeQuery,
  onUpdateParams,
  onToggleFilters,
}: {
  section: string;
  tab: string | undefined;
  sectionLabel: string;
  viewMode: string;
  query: string;
  isSearchVisible: boolean;
  sortOptions: SelectOption<string>[];
  sortMode: string;
  defaultSort: string;
  sortDirection: string;
  hasActiveFilters: boolean;
  filtersVisible: boolean;
  appliedFilters: string[];
  filterButtonRef: React.RefObject<HTMLButtonElement | null>;
  onChangeQuery: (value: string) => void;
  onUpdateParams: (
    changes: Record<string, string | number | null | undefined>,
    options?: { replace?: boolean },
  ) => void;
  onToggleFilters: () => void;
}) {
  const lowerLabel = sectionLabel.toLocaleLowerCase();
  return (
    <div className="native-library-toolbar">
      {isSearchVisible && (
        <LibraryToolbarSearch query={query} lowerLabel={lowerLabel} onChangeQuery={onChangeQuery} />
      )}
      {sortOptions.length > 0 && (
        <LibraryToolbarSort
          sortOptions={sortOptions}
          sortMode={sortMode}
          defaultSort={defaultSort}
          sortDirection={sortDirection}
          lowerLabel={lowerLabel}
          onUpdateParams={onUpdateParams}
        />
      )}
      {section !== "genres" && (
        <TooltipButton
          ref={filterButtonRef}
          className={`native-library-icon-button${hasActiveFilters ? " is-active" : ""}`}
          onClick={onToggleFilters}
          label="Filters"
          aria-label={
            appliedFilters.length
              ? `Filter library, ${appliedFilters.join(", ")} applied`
              : "Filter library"
          }
          aria-expanded={filtersVisible}
          aria-controls="library-filters"
        >
          <ListFilter aria-hidden="true" />
        </TooltipButton>
      )}
      <span className="native-library-toolbar-spacer" aria-hidden="true" />
      {(tab === "artists" || tab === "albums") && (
        <div className="native-library-view-toggle" aria-label="Library view">
          <TooltipButton
            className={`native-library-icon-button${viewMode === "grid" ? " is-active" : ""}`}
            onClick={() => onUpdateParams({ view: null }, { replace: true })}
            label="Grid view"
            aria-label="Grid view"
            aria-pressed={viewMode === "grid"}
          >
            <Grid3X3 aria-hidden="true" />
          </TooltipButton>
          <TooltipButton
            className={`native-library-icon-button${viewMode === "list" ? " is-active" : ""}`}
            onClick={() => onUpdateParams({ view: "list" }, { replace: true })}
            label="List view"
            aria-label="List view"
            aria-pressed={viewMode === "list"}
          >
            <List aria-hidden="true" />
          </TooltipButton>
        </div>
      )}
    </div>
  );
}

function LibraryHeaderTitleRow({
  pageTitle,
  pageCount,
  loading,
  libraryPlayable,
  showLibraryShuffle,
  shuffleActive,
  showSourceSelect,
  activeSourceValue,
  librarySourceOptions,
  selectedGenre,
  showToolbar,
  isSearchVisible,
  sectionLabel,
  refreshControls,
  onPlay,
  onChangeSource,
  onToggleSearch,
}: {
  pageTitle: string;
  pageCount: number;
  loading: boolean;
  libraryPlayable: boolean;
  showLibraryShuffle: boolean;
  shuffleActive: boolean;
  showSourceSelect: boolean;
  activeSourceValue: string;
  librarySourceOptions: SelectOption<string>[];
  selectedGenre: string;
  showToolbar: boolean;
  isSearchVisible: boolean;
  sectionLabel: string;
  refreshControls: ReactNode;
  onPlay: (shuffle: boolean) => void;
  onChangeSource: (source: string) => void;
  onToggleSearch: () => void;
}) {
  return (
    <div className="native-library-title-row">
      <div className="native-library-title">
        <TooltipButton
          className="native-library-title-play"
          onClick={() => onPlay(false)}
          disabled={!libraryPlayable}
          label={"Play " + pageTitle}
        >
          <Play aria-hidden="true" />
        </TooltipButton>
        {showLibraryShuffle && (
          <TooltipButton
            className={`native-library-icon-button${shuffleActive ? " is-active" : ""}`}
            onClick={() => onPlay(true)}
            disabled={!libraryPlayable}
            label={"Shuffle " + pageTitle}
          >
            <Shuffle aria-hidden="true" />
          </TooltipButton>
        )}
        <h1 className="page-title">
          {pageTitle}
          <span className="native-library-count">
            {loading ? <SkeletonText width="2.5em" /> : pageCount}
          </span>
        </h1>
      </div>
      <div className="native-library-header-actions">
        {showSourceSelect ? (
          <Select
            className="input native-library-source-select"
            aria-label="Filter library source"
            value={activeSourceValue}
            options={librarySourceOptions}
            onChange={onChangeSource}
          />
        ) : null}
        {selectedGenre && (
          <RouteLink
            className="btn btn-surface btn-sm"
            to={"/search?q=" + encodeURIComponent("#" + selectedGenre) + "&type=tag"}
          >
            <Sparkles aria-hidden="true" />
            Explore in Discover
          </RouteLink>
        )}
        {showToolbar ? (
          <TooltipButton
            className={`native-library-icon-button${isSearchVisible ? " is-active" : ""}`}
            onClick={onToggleSearch}
            label={isSearchVisible ? "Close search" : "Search"}
            aria-label={
              isSearchVisible ? "Close search" : "Search " + sectionLabel.toLocaleLowerCase()
            }
            aria-pressed={isSearchVisible}
          >
            <Search aria-hidden="true" />
          </TooltipButton>
        ) : (
          refreshControls
        )}
      </div>
    </div>
  );
}

function buildAlbumLinkState(album: LibraryAlbum, artist: LibraryArtist | null | undefined) {
  return {
    artistMbid: artist?.mbid || null,
    seed: {
      title: album.title || "",
      artistName: artist?.name || album.albumArtist || "",
      coverUrl: album.coverUrl || null,
    },
  };
}

function buildAlbumCardModel(
  album: LibraryAlbum,
  artist: LibraryArtist | null | undefined,
  albumStatus: Record<string, unknown> | undefined,
) {
  const downloadState = album.managed ? describeAlbumStatus(albumStatus || {}) : null;
  // The yellow track count already shows a partial album, so the label would only crowd it out.
  const cardStatus =
    downloadState?.status === "complete" || downloadState?.status === "partial"
      ? null
      : downloadState;
  return {
    downloadState,
    cardStatus,
    albumTitle: album.title || "Album",
    albumLabel: album.title || "album",
    albumLinkState: buildAlbumLinkState(album, artist),
  };
}

function useLibraryFriendSources(
  forcePreview: boolean,
  selectedSource: string,
  updateViewParamsRef: React.RefObject<
    (
      changes: Record<string, string | number | null | undefined>,
      options?: { replace?: boolean },
    ) => void
  >,
) {
  const connectedFriendsQuery = useConnectedFriendLibraries(!forcePreview);
  const { libraries: connectedFriends, byId: connectedFriendsById } = connectedFriendsQuery;
  const onlineFriends = useMemo(
    () => connectedFriends.filter((friend) => friend.status !== "offline"),
    [connectedFriends],
  );
  const librarySourceOptions = useMemo<SelectOption<string>[]>(
    () => [
      { value: "", label: "All libraries" },
      { value: "local", label: "My library" },
      ...onlineFriends.map((friend) => ({
        value: `friend:${friend.id}`,
        label: `@${friend.handle}`,
        leading: <FriendDot colorSlot={friend.colorSlot} />,
      })),
    ],
    [onlineFriends],
  );
  const sourceIsStale = Boolean(
    selectedSource &&
    connectedFriendsQuery.isSuccess &&
    !librarySourceOptions.some((option) => option.value === selectedSource),
  );
  const effectiveSource = sourceIsStale ? "" : selectedSource;
  const activeSourceValue = librarySourceOptions.some((option) => option.value === effectiveSource)
    ? effectiveSource
    : "";

  useEffect(() => {
    if (sourceIsStale) updateViewParamsRef.current({ source: null, page: null }, { replace: true });
  }, [sourceIsStale, updateViewParamsRef]);

  return {
    connectedFriendsById,
    onlineFriends,
    librarySourceOptions,
    effectiveSource,
    activeSourceValue,
  };
}

function useSyncQueryOnNavigation(
  navigationType: string,
  urlQuery: string,
  searchParams: URLSearchParams,
  queryTimerRef: { current: number | null },
  setQuery: (value: string) => void,
) {
  const [prevNav, setPrevNav] = useState({ navigationType, urlQuery, searchParams });
  if (
    prevNav.navigationType !== navigationType ||
    prevNav.urlQuery !== urlQuery ||
    prevNav.searchParams !== searchParams
  ) {
    setPrevNav({ navigationType, urlQuery, searchParams });
    if (navigationType !== "REPLACE") setQuery(urlQuery);
  }

  useEffect(() => {
    if (navigationType === "REPLACE") return;
    if (queryTimerRef.current) window.clearTimeout(queryTimerRef.current);
  }, [navigationType, queryTimerRef, searchParams, urlQuery]);
}

function useLibraryRouteParams(
  routeSection: string | undefined,
  routeArtistId: string | undefined,
) {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigationType = useNavigationType();
  const urlQuery = searchParams.get("q") || "";
  const [query, setQuery] = useState(urlQuery);
  const queryTimerRef = useRef<number | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState<boolean | null>(null);
  const filterButtonRef = useRef<HTMLButtonElement>(null);

  const section = resolveLibrarySection(routeSection);
  const isDetail = Boolean(routeArtistId);
  const tab = libraryTabForSection(section);
  const selectedGenre = searchParams.get("genre") || "";
  const forcePreview = import.meta.env.DEV && searchParams.get("preview") === "1";
  const previewQuery = forcePreview ? "?preview=1" : "";
  const sectionLabel = LIBRARY_VIEWS.find((view) => view.id === section)?.label || "Library";
  const sortOptions = librarySortOptions(section);
  const defaultSort = libraryDefaultSort(section);
  const listParams = libraryListParams(section, searchParams);
  const viewMode = searchParams.get("view") === "list" ? "list" : "grid";
  const normalizedQuery = query.trim() ? urlQuery.trim().toLocaleLowerCase() : "";

  const updateViewParams = (
    changes: Record<string, string | number | null | undefined>,
    { replace = false }: { replace?: boolean } = {},
  ) => {
    const next = new URLSearchParams(searchParams);
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, String(value));
      else next.delete(key);
    }
    setSearchParams(next, { replace });
  };
  const updateViewParamsRef = useRef(updateViewParams);
  useEffect(() => {
    updateViewParamsRef.current = updateViewParams;
  });

  const changeQuery = (value: string) => {
    setQuery(value);
    if (queryTimerRef.current) window.clearTimeout(queryTimerRef.current);
    const nextQuery = value.trim();
    const writeQuery = () =>
      updateViewParamsRef.current({ q: nextQuery, page: null }, { replace: true });
    if (!nextQuery) writeQuery();
    else queryTimerRef.current = window.setTimeout(writeQuery, QUERY_DEBOUNCE_MS);
  };

  useEffect(
    () => () => {
      if (queryTimerRef.current) window.clearTimeout(queryTimerRef.current);
    },
    [],
  );

  useSyncQueryOnNavigation(navigationType, urlQuery, searchParams, queryTimerRef, setQuery);

  const [prevSection, setPrevSection] = useState(section);
  if (prevSection !== section) {
    setPrevSection(section);
    setSearchOpen(false);
    setFiltersOpen(null);
  }

  const setPageIndex = (nextPage: number) =>
    updateViewParams({ page: nextPage > 1 ? nextPage : null });

  const friendSources = useLibraryFriendSources(
    forcePreview,
    listParams.source,
    updateViewParamsRef,
  );

  return {
    searchParams,
    query,
    searchOpen,
    setSearchOpen,
    filtersOpen,
    setFiltersOpen,
    filterButtonRef,
    section,
    isDetail,
    tab,
    selectedGenre,
    forcePreview,
    previewQuery,
    sectionLabel,
    sortOptions,
    defaultSort,
    sortMode: listParams.sort,
    sortDirection: listParams.direction,
    pageIndex: listParams.pageIndex,
    listPageSize: listParams.pageSize,
    selectedArtist: listParams.artist,
    selectedStatus: listParams.status,
    viewMode,
    normalizedQuery,
    updateViewParams,
    updateViewParamsRef,
    changeQuery,
    setPageIndex,
    ...friendSources,
  };
}

type LibraryRouteState = ReturnType<typeof useLibraryRouteParams>;

function useSavedMusic(route: LibraryRouteState) {
  const enabled =
    route.section === "favorites" &&
    !route.forcePreview &&
    !route.selectedGenre &&
    !route.selectedArtist &&
    !route.selectedStatus;
  const catalog = useCatalogFavorites(enabled);
  const { sortMode, sortDirection, normalizedQuery } = route;
  const saved = useMemo(() => {
    if (!enabled || !catalog.data) return [];
    const matching = catalog.data.favorites.filter((item) =>
      [item.name, item.kind === "album" ? item.artistName : ""].some((value) =>
        value.toLocaleLowerCase().includes(normalizedQuery),
      ),
    );
    if (sortMode === "name" || sortMode === "artist") {
      const field = (item: (typeof matching)[number]) =>
        sortMode === "artist" && item.kind === "album" ? item.artistName : item.name;
      matching.sort((a, b) => field(a).localeCompare(field(b)));
      return sortDirection === "asc" ? matching : matching.reverse();
    }
    return sortDirection === "asc" ? matching.reverse() : matching;
  }, [enabled, catalog.data, sortMode, sortDirection, normalizedQuery]);
  const offset = (route.pageIndex - 1) * route.listPageSize;
  return {
    items: saved.slice(offset, offset + route.listPageSize),
    total: saved.length,
    pending: enabled && catalog.isPending,
    retry: enabled && catalog.isError && (
      <button type="button" className="btn btn-secondary" onClick={() => catalog.refetch()}>
        Retry loading favorites
      </button>
    ),
  };
}

function useLibraryQueryState(route: LibraryRouteState, routeArtistId: string | undefined) {
  const libraryQueryOptions = useMemo(
    () =>
      libraryViewQueryOptions({
        preview: route.forcePreview,
        section: route.section,
        artistId: routeArtistId || null,
        pageIndex: route.pageIndex,
        pageSize: route.listPageSize,
        query: route.normalizedQuery,
        genre: route.selectedGenre,
        status: route.selectedStatus,
        artist: route.selectedArtist,
        sort: route.sortMode,
        direction: route.sortDirection,
        source: route.effectiveSource,
      }),
    [
      route.effectiveSource,
      route.forcePreview,
      route.normalizedQuery,
      route.pageIndex,
      route.listPageSize,
      routeArtistId,
      route.section,
      route.selectedArtist,
      route.selectedGenre,
      route.selectedStatus,
      route.sortDirection,
      route.sortMode,
    ],
  );
  const libraryQuery = useQuery({
    ...libraryQueryOptions,
    placeholderData: (previous, previousQuery) => {
      const previousView = previousQuery?.queryKey[2];
      const view = libraryQueryOptions.queryKey[2];
      return previousView &&
        previousView.preview === view.preview &&
        previousView.section === view.section &&
        previousView.artistId === view.artistId
        ? previous
        : undefined;
    },
  });
  const queryData = libraryQuery.data;
  const viewData = useLibraryViewData(queryData, route.forcePreview);
  const loading = !route.forcePreview && libraryQuery.isPending;
  const error = route.forcePreview ? null : getApiErrorMessage(libraryQuery.error, "") || null;
  const pageData = useMemo(
    () => computePageData(queryData, viewData.isPreviewLibrary, route.isDetail, route.section),
    [route.isDetail, viewData.isPreviewLibrary, queryData, route.section],
  );
  const favoritePages = useMemo(
    () => computeFavoritePages(queryData, viewData.isPreviewLibrary, route.section),
    [viewData.isPreviewLibrary, queryData, route.section],
  );
  const saved = useSavedMusic(route);
  const listTotal = Math.max(saved.total, computeListTotal(favoritePages, pageData, route.tab));
  const lastPage = Math.max(Math.ceil(listTotal / route.listPageSize), 1);
  const pagesLoaded = !saved.pending && Boolean(pageData || favoritePages);
  const { updateViewParamsRef, pageIndex } = route;

  useEffect(() => {
    if (pagesLoaded && pageIndex > lastPage) {
      updateViewParamsRef.current({ page: lastPage > 1 ? lastPage : null }, { replace: true });
    }
  }, [lastPage, pagesLoaded, pageIndex, updateViewParamsRef]);

  return {
    libraryQueryKey: libraryQueryOptions.queryKey,
    libraryUpdating: libraryQuery.isPlaceholderData,
    queryData,
    ...viewData,
    saved,
    loading: loading || saved.pending,
    error,
    pageData,
    favoritePages,
    listTotal,
    lastPage,
  };
}

function resolveArtistMonitoringMenuItems(
  libraryArtist: LibraryArtist | null,
  isPreviewLibrary: boolean,
  monitoring: ReturnType<typeof useArtistMonitoring>,
): LibraryMenuItem[] {
  if (!libraryArtist?.mbid || isPreviewLibrary) return [];
  const items = monitoring.reason
    ? [{ id: "monitoring-blocked", label: monitoring.reason, disabled: true }]
    : monitoring.monitoringItems;
  return items;
}

function useLibraryAlbumStatuses(
  library: LibraryData,
  isPreviewLibrary: boolean,
  albumAvailability: ReturnType<typeof useLibraryActions>["albumAvailability"],
) {
  const albumStatusIds = useMemo(() => {
    if (isPreviewLibrary) return [];
    return library.albums
      .filter((album) => {
        if (!album.managed) return false;
        const { total, available } = albumAvailability(album);
        return !total || available < total;
      })
      .map((album) => String(album.id))
      .sort();
  }, [albumAvailability, isPreviewLibrary, library.albums]);

  const albumStatusesQuery = useQuery({
    queryKey: queryKeys.downloadStatus(albumStatusIds),
    queryFn: ({ signal }) => getDownloadStatus(albumStatusIds, { signal, bypassCache: true }),
    enabled: albumStatusIds.length > 0,
    staleTime: 0,
    refetchInterval: (query) => (shouldPollAlbumStatuses(query.state.data) ? 4000 : false),
    refetchIntervalInBackground: false,
  });
  return albumStatusesQuery.data || {};
}

function computeFavoriteTotals(
  favoritePages: ComputedFavoritePages,
  artistsCount: number,
  albumsCount: number,
  tracksCount: number,
) {
  const artists = favoritePages?.artists?.total ?? artistsCount;
  const albums = favoritePages?.albums?.total ?? albumsCount;
  const tracks = favoritePages?.tracks?.total ?? tracksCount;
  return {
    favoriteTotals: { artists, albums, tracks },
    favoriteCount: artists + albums + tracks,
  };
}

function useLibraryCollections({
  route,
  queryData,
  library,
  favoriteIds,
  isPreviewLibrary,
  pageData,
  favoritePages,
  routeArtistId,
  actions,
}: {
  route: LibraryRouteState;
  queryData: ReturnType<typeof useLibraryQueryState>["queryData"];
  library: LibraryData;
  favoriteIds: Set<string>;
  isPreviewLibrary: boolean;
  pageData: ComputedPageData;
  favoritePages: ComputedFavoritePages;
  routeArtistId: string | undefined;
  actions: ReturnType<typeof useLibraryActions>;
}) {
  const { getAlbumTracks, getAlbumForTrack, getArtistForAlbum } = actions;
  const { selectedGenre, normalizedQuery, sortDirection, section } = route;

  const filteredArtists = useMemo(
    () =>
      library.artists.filter(
        (artist) => hasGenre(selectedGenre, artist) && entityMatches(artist, normalizedQuery),
      ),
    [library.artists, normalizedQuery, selectedGenre],
  );
  const filteredAlbums = useMemo(
    () =>
      library.albums.filter((album) => {
        const artist = getArtistForAlbum(album);
        return (
          hasGenre(selectedGenre, artist, album) &&
          entityMatches({ ...album, artistName: artist?.name }, normalizedQuery)
        );
      }),
    [getArtistForAlbum, library.albums, normalizedQuery, selectedGenre],
  );
  const ownedLibraryTracks = useMemo(
    () => library.tracks.filter((track) => firstAvailableFile(track)),
    [library.tracks],
  );
  const filteredTracks = useMemo(
    () =>
      ownedLibraryTracks.filter((track) => {
        const album = getAlbumForTrack(track);
        const artist = getArtistForAlbum(album);
        return (
          hasGenre(selectedGenre, artist, album, track) &&
          entityMatches(
            {
              ...track,
              albumName: album?.title,
              artistName: track.artistName || artist?.name,
              albumArtist: artist?.name || album?.albumArtist,
            },
            normalizedQuery,
          )
        );
      }),
    [getAlbumForTrack, getArtistForAlbum, normalizedQuery, ownedLibraryTracks, selectedGenre],
  );
  const genreStats = useMemo(
    () => computeGenreStats(library, ownedLibraryTracks),
    [library, ownedLibraryTracks],
  );
  const sortedGenres = useMemo(() => {
    const visible = genreStats.filter(
      (genre) => !normalizedQuery || genre.name.toLocaleLowerCase().includes(normalizedQuery),
    );
    const items = [...visible].sort((left, right) => left.name.localeCompare(right.name));
    return sortDirection === "asc" ? items : items.reverse();
  }, [genreStats, normalizedQuery, sortDirection]);
  const favoriteArtists = useMemo(
    () =>
      (favoritePages
        ? inPageOrder(favoritePages.artists?.artists ?? [], library.artists)
        : library.artists
      ).filter((artist) => favoriteIds.has(favoriteId("artist", artist))),
    [favoriteIds, favoritePages, library.artists],
  );
  const favoriteAlbums = useMemo(
    () =>
      (favoritePages
        ? inPageOrder(favoritePages.albums?.albums ?? [], library.albums)
        : library.albums
      ).filter((album) => favoriteIds.has(favoriteId("album", album))),
    [favoriteIds, favoritePages, library.albums],
  );
  const favoriteTracks = useMemo(
    () =>
      (favoritePages
        ? inPageOrder(favoritePages.tracks?.tracks ?? [], ownedLibraryTracks)
        : ownedLibraryTracks
      ).filter((track) => favoriteIds.has(favoriteId("song", track))),
    [favoriteIds, favoritePages, ownedLibraryTracks],
  );
  const homeRails = useMemo(
    () => computeHomeRails(section, isPreviewLibrary, library.albums, queryData),
    [isPreviewLibrary, library.albums, queryData, section],
  );
  const artistTopTracks = useMemo(() => {
    const page = Array.isArray(queryData?.nextData) && routeArtistId ? queryData.nextData[2] : null;
    if (page?.kind !== "tracks") return [];
    const tracksById = new Map(library.tracks.map((track) => [String(track.id), track]));
    return page.tracks
      .map((item) => tracksById.get(String(item.id)))
      .filter((track) => track !== undefined);
  }, [library.tracks, queryData?.nextData, routeArtistId]);
  const homeGenres = useMemo(
    () =>
      [...genreStats]
        .sort(
          (left, right) =>
            right.tracks - left.tracks ||
            right.albums - left.albums ||
            left.name.localeCompare(right.name),
        )
        .slice(0, 12),
    [genreStats],
  );
  const { favoriteTotals, favoriteCount } = computeFavoriteTotals(
    favoritePages,
    favoriteArtists.length,
    favoriteAlbums.length,
    favoriteTracks.length,
  );
  const activeCount = computeActiveCount({
    section,
    tab: route.tab,
    pageData,
    favoriteCount,
    libraryAlbumsCount: library.albums.length,
    ownedTracksCount: ownedLibraryTracks.length,
    filteredArtistsCount: filteredArtists.length,
    filteredAlbumsCount: filteredAlbums.length,
    filteredTracksCount: filteredTracks.length,
    sortedGenresCount: sortedGenres.length,
  });
  const collectionTracks = useMemo(() => {
    if (section === "favorites") return favoriteTracks;
    if (section === "albums") return filteredAlbums.flatMap(getAlbumTracks);
    if (section === "tracks") return filteredTracks;
    if (section === "genres" && selectedGenre) return filteredTracks;
    return ownedLibraryTracks;
  }, [
    favoriteTracks,
    filteredAlbums,
    filteredTracks,
    getAlbumTracks,
    ownedLibraryTracks,
    section,
    selectedGenre,
  ]);
  const homeTracksPage = useMemo(() => {
    if (section !== "home" || !Array.isArray(queryData?.nextData)) return null;
    return queryData.nextData.find((page) => page.kind === "tracks") ?? null;
  }, [queryData?.nextData, section]);
  const libraryQueueSpec = useMemo<LibraryQueueSpec | null>(() => {
    if (isPreviewLibrary) return null;
    if (section === "home") {
      return computeHomeQueueSpec({
        effectiveSource: route.effectiveSource,
        homeTrackTotal: queryData?.homeData?.trackTotal,
        homeTracksPage,
        ownedTracksCount: ownedLibraryTracks.length,
      });
    }
    if (section === "tracks") {
      return computeTracksQueueSpec({
        pageData,
        filteredTracksCount: filteredTracks.length,
        pageIndex: route.pageIndex,
        listPageSize: route.listPageSize,
        effectiveSource: route.effectiveSource,
        normalizedQuery,
        selectedGenre,
        selectedStatus: route.selectedStatus,
        selectedArtist: route.selectedArtist,
        sortMode: route.sortMode,
        sortDirection,
      });
    }
    if (section === "favorites") {
      return computeFavoritesQueueSpec({
        favoritePages,
        favoriteTracksCount: favoriteTracks.length,
        pageIndex: route.pageIndex,
        listPageSize: route.listPageSize,
        effectiveSource: route.effectiveSource,
        normalizedQuery,
        selectedGenre,
        selectedStatus: route.selectedStatus,
        sortMode: route.sortMode,
        sortDirection,
      });
    }
    return null;
  }, [
    route.effectiveSource,
    favoritePages,
    favoriteTracks.length,
    filteredTracks.length,
    homeTracksPage,
    isPreviewLibrary,
    normalizedQuery,
    ownedLibraryTracks.length,
    pageData,
    route.pageIndex,
    queryData?.homeData?.trackTotal,
    route.listPageSize,
    section,
    route.selectedArtist,
    selectedGenre,
    route.selectedStatus,
    sortDirection,
    route.sortMode,
  ]);

  return {
    filteredArtists,
    filteredAlbums,
    ownedLibraryTracks,
    filteredTracks,
    genreStats,
    sortedGenres,
    favoriteArtists,
    favoriteAlbums,
    favoriteTracks,
    homeRails,
    artistTopTracks,
    homeGenres,
    favoriteTotals,
    favoriteCount,
    activeCount,
    collectionTracks,
    collectionPlayable: collectionTracks.some((track) => firstAvailableFile(track)),
    libraryQueueSpec,
  };
}

function isLibraryPlayable({
  libraryUpdating,
  collectionPlayable,
  section,
  homeTrackTotal,
  pageData,
  favoriteTrackTotal,
}: {
  libraryUpdating: boolean;
  collectionPlayable: boolean;
  section: string;
  homeTrackTotal: number | undefined;
  pageData: ComputedPageData;
  favoriteTrackTotal: number;
}) {
  if (libraryUpdating) return false;
  if (collectionPlayable) return true;
  if (section === "home") return (homeTrackTotal ?? 0) > 0;
  if (section === "tracks") return pageData?.kind === "tracks" && pageData.total > 0;
  if (section === "favorites") return favoriteTrackTotal > 0;
  return false;
}

function LibraryArtistDetailView({
  loading,
  error,
  libraryArtist,
  library,
  isPreviewLibrary,
  artistTopTracks,
  favoriteIds,
  actions,
  loadArtistTracks,
  renderAlbumCard,
  scanProgress,
  artistAddToPlaylistItem,
  artistMbidMenuItems,
  libraryArtistMonitoringItems,
  modals,
  statusView,
}: {
  loading: boolean;
  error: string | null;
  libraryArtist: LibraryArtist | null;
  library: LibraryData;
  isPreviewLibrary: boolean;
  artistTopTracks: LibraryPageTrack[];
  favoriteIds: Set<string>;
  actions: ReturnType<typeof useLibraryActions>;
  loadArtistTracks: (artist: LibraryArtist) => Promise<{
    tracks: LibraryPageTrack[];
    lookup: ReturnType<ReturnType<typeof useLibraryActions>["lookupWithPages"]> | null;
  }>;
  renderAlbumCard: (album: LibraryAlbum, options?: AlbumCardOptions) => ReactNode;
  scanProgress: ReactNode;
  artistAddToPlaylistItem: (artist: LibraryArtist) => LibraryMenuItem;
  artistMbidMenuItems: (artist: LibraryArtist | null | undefined) => LibraryMenuItem[];
  libraryArtistMonitoringItems: LibraryMenuItem[];
  modals: ReactNode;
  statusView: ReactNode;
}) {
  if (!loading && !error && libraryArtist) {
    const manageItems = groupMenuItems(
      [
        ...artistMbidMenuItems(libraryArtist),
        ...actions.refreshArtistTagsMenuItem(libraryArtist),
        ...actions.rescanMenuItem({ artistId: libraryArtist.id }, libraryArtist),
      ],
      libraryArtistMonitoringItems,
    );
    return (
      <Suspense
        fallback={
          <div className="library-page native-library-page">
            {modals}
            <div className="native-library-content">
              <SkeletonLibraryArtist label="Loading library" />
            </div>
          </div>
        }
      >
        <LibraryArtistDetail
          modals={modals}
          artist={libraryArtist}
          albums={library.albums}
          topTracks={isPreviewLibrary ? null : artistTopTracks}
          favorite={favoriteIds.has(favoriteId("artist", libraryArtist))}
          actions={actions}
          loadTracks={() => loadArtistTracks(libraryArtist)}
          renderAlbumCard={renderAlbumCard}
          scanProgress={scanProgress}
          menu={{ onMenuOpen: actions.loadStaticPlaylists }}
          addToPlaylistItem={artistAddToPlaylistItem(libraryArtist)}
          menuItems={[
            ...(manageItems.length > 0
              ? [
                  {
                    id: "manage",
                    label: "Manage",
                    icon: SlidersHorizontal,
                    submenuItems: manageItems,
                  },
                ]
              : []),
            ...actions.pluginMenuItems("artist", { artistId: libraryArtist.id }),
            ...(actions.canDeleteArtist && canRemoveLibraryArtist(libraryArtist)
              ? [
                  {
                    id: "delete",
                    label: "Delete artist…",
                    icon: Trash2,
                    danger: true,
                    onSelect: () =>
                      actions.openLibraryRemoval({ kind: "artist", entity: libraryArtist }),
                  },
                ]
              : []),
          ]}
        />
      </Suspense>
    );
  }
  return (
    <div className="library-page native-library-page">
      {modals}
      {statusView}
      {!loading && !error && !libraryArtist && (
        <EmptyState title="Not found" message="This item is no longer in the Library." />
      )}
    </div>
  );
}

function LibraryPage() {
  const navigate = useNavigate();
  const { section: routeSection, artistId: routeArtistId } = useParams();
  const { showError, showSuccess } = useToast();
  const rescan = useLibraryRescan();
  const [mbidArtist, setMbidArtist] = useState<LibraryArtist | null | undefined>(null);
  const [homeAlbumsGridRef, homeAlbumColumns] = useResponsiveReleaseLimit({
    cardMinWidth: 152,
  });

  useFriendLibrariesRefresh();
  const { refreshing, scanStatus, unfinishedFullScan, refreshLibrary } = useLibraryRefresh(
    showError,
    showSuccess,
  );
  const route = useLibraryRouteParams(routeSection, routeArtistId);
  const queryState = useLibraryQueryState(route, routeArtistId);
  const {
    libraryQueryKey,
    libraryUpdating,
    queryData,
    isPreviewLibrary,
    library,
    favoriteIds,
    loading,
    error,
    pageData,
    favoritePages,
  } = queryState;

  const handleLibraryEntityRemoved = useCallback(
    (removal: LibraryRemoval) => {
      if (removal.kind === "artist" && String(routeArtistId) === String(removal.entity.id)) {
        navigate("/library/artists" + route.previewQuery);
      }
    },
    [navigate, route.previewQuery, routeArtistId],
  );
  const actions = useLibraryActions({
    libraryQueryKey,
    library,
    favoriteIds,
    isPreviewLibrary,
    forcePreview: route.forcePreview,
    onRemoved: handleLibraryEntityRemoved,
  });
  const { getAlbumForTrack, getAlbumTracks, lookupWithPages } = actions;
  const libraryCollections = useLibraryCollections({
    route,
    queryData,
    library,
    favoriteIds,
    isPreviewLibrary,
    pageData,
    favoritePages,
    routeArtistId,
    actions,
  });
  const { saved } = queryState;
  const collections = {
    ...libraryCollections,
    activeCount: libraryCollections.activeCount + saved.total,
  };
  const albumStatuses = useLibraryAlbumStatuses(
    library,
    isPreviewLibrary,
    actions.albumAvailability,
  );
  const filterArtistName = route.selectedArtist
    ? library.artists.find((artist) => String(artist.id) === route.selectedArtist)?.name
    : undefined;
  const libraryArtist = routeArtistId
    ? actions.artistsById.get(String(routeArtistId)) || null
    : null;
  const libraryArtistMonitoring = useArtistMonitoring({
    mbid: !isPreviewLibrary ? libraryArtist?.mbid : null,
    artistName: libraryArtist?.name,
    canChange: actions.canChangeMonitoring,
    canAdd: actions.canEditArtistMbid,
    onChanged: invalidateLibraryViews,
  });
  const libraryArtistMonitoringItems = resolveArtistMonitoringMenuItems(
    libraryArtist,
    isPreviewLibrary,
    libraryArtistMonitoring,
  );

  useDocumentTitle(
    resolveLibraryDocumentTitle(
      route.isDetail,
      libraryArtist?.name,
      route.section,
      route.selectedGenre,
      filterArtistName,
    ),
  );

  const loadArtistTracks = useCallback(
    async (artist: LibraryArtist) => {
      if (isPreviewLibrary) {
        return {
          tracks: library.albums
            .filter((album) => String(album.artistId) === String(artist.id))
            .flatMap(getAlbumTracks),
          lookup: null,
        };
      }
      const pages = [];
      for (let page = 1; ; page += 1) {
        const result = await getLibraryPage({
          kind: "tracks",
          artistId: artist.id,
          page,
          pageSize: LIBRARY_PAGE_SIZE,
          availableOnly: true,
        });
        pages.push(result);
        if (!result.hasMore) break;
      }
      const lookup = lookupWithPages(pages);
      const position = (track: LibraryTrack) => {
        const album = getAlbumForTrack(track, lookup.albumsById);
        const relation = track.albums.find((entry) => String(entry.albumId) === String(album?.id));
        return {
          released: album?.releaseDate || "",
          album: text(album?.title),
          disc: Number(relation?.discNumber || 0),
          number: Number(relation?.trackNumber || 0),
        };
      };
      const tracks = pages
        .flatMap((page) => (Array.isArray(page.tracks) ? page.tracks : []))
        .map((track) => ({ track, position: position(track) }))
        .sort(
          (left, right) =>
            left.position.released.localeCompare(right.position.released) ||
            left.position.album.localeCompare(right.position.album) ||
            left.position.disc - right.position.disc ||
            left.position.number - right.position.number,
        )
        .map(({ track }) => track);
      return { tracks, lookup };
    },
    [getAlbumForTrack, getAlbumTracks, isPreviewLibrary, library.albums, lookupWithPages],
  );

  const handleArtistMbidSaved = (result: ArtistMatchResult) => {
    const previousId = mbidArtist?.id;
    setMbidArtist(null);
    const previousName = mbidArtist?.name || "Artist";
    showSuccess(formatArtistMbidSavedMessage(previousName, result));
    if (
      routeArtistId &&
      String(routeArtistId) === String(previousId) &&
      String(result.id) !== String(previousId)
    ) {
      const path = actions.libraryArtistPath(result);
      if (path) navigate(path);
    }
  };

  const artistMbidMenuItems = (artist: LibraryArtist | null | undefined) =>
    actions.canEditArtistMbid
      ? [
          {
            id: "mbid",
            label: "Match artist",
            icon: Fingerprint,
            onSelect: () => setMbidArtist(artist),
          },
        ]
      : [];

  const artistAddToPlaylistItem = (artist: LibraryArtist) =>
    actions.collectionAddToPlaylistItem({
      key: "artist:" + artist.id,
      label: artist.name || "Artist",
      defaultName: `${artist.name || "Artist"} Picks`,
      load: () => loadArtistTracks(artist),
    });

  const discoverArtistMenuItem = (artist: LibraryArtist): LibraryMenuItem | null =>
    hasMbid(artist)
      ? {
          id: "discover",
          label: "Open in Discover",
          icon: Sparkles,
          onSelect: () => {
            navigate("/artist/" + encodeURIComponent(artist.mbid), {
              state: actions.discoverArtistState(artist),
            });
          },
        }
      : null;

  const renderTrackList = (tracks: LibraryPageTrack[], label: string) => {
    const libraryQueue =
      !libraryUpdating && collections.libraryQueueSpec
        ? { spec: collections.libraryQueueSpec, label }
        : undefined;
    return (
      <Suspense fallback={<SkeletonTrackList count={8} />}>
        <TrackList
          label={label}
          highlightKey={route.searchParams.get("track")}
          rows={tracks.map((track, index) =>
            actions.buildLibraryTrackRow(track, index, tracks, libraryQueue),
          )}
        />
      </Suspense>
    );
  };

  const renderArtistCard = (artist: LibraryArtist) => {
    const isFavorite = favoriteIds.has(favoriteId("artist", artist));
    const artistMonitoringItem = actions.artistMonitoringMenuItem(artist);
    const friend = resolveEntityFriend(artist, route.connectedFriendsById);
    const albumTotal = artistAlbumTotal(artist);
    return (
      <article
        className="native-library-card native-library-card--artist"
        data-library-menu-target
        data-artwork-scope
        key={artist.id}
      >
        <div className="native-library-card__cover-wrap">
          <RouteLink
            to={actions.libraryArtistPath(artist)}
            className="native-library-card__cover native-library-card__cover--round"
            data-artwork
            aria-label={"Open " + (artist.name || "artist")}
          >
            <Cover src={artist.coverUrl} label={artist.name} round />
          </RouteLink>
          <LibraryItemMenu
            label={artist.name || "Artist"}
            onMenuOpen={actions.loadStaticPlaylists}
            items={(() => {
              const manageItems = groupMenuItems(
                [...artistMbidMenuItems(artist), ...actions.refreshArtistTagsMenuItem(artist)],
                [artistMonitoringItem],
              );
              return groupMenuItems(
                actions.collectionQueueItems(() => loadArtistTracks(artist), false, {
                  seed: { artists: [{ id: String(artist.id) }] },
                  label: artist.name || "Artist",
                }),
                [
                  artistAddToPlaylistItem(artist),
                  discoverArtistMenuItem(artist),
                  actions.shareMenuItem({ kind: "artist", entity: artist }),
                  {
                    id: "info",
                    label: "View info",
                    icon: Info,
                    onSelect: () => actions.openLibraryInfo({ kind: "artist", entity: artist }),
                  },
                ],
                [
                  manageItems.length > 0
                    ? {
                        id: "manage",
                        label: "Manage",
                        icon: SlidersHorizontal,
                        submenuItems: manageItems,
                      }
                    : null,
                  ...actions.pluginMenuItems("artist", { artistId: artist.id }),
                  actions.canDeleteArtist && canRemoveLibraryArtist(artist)
                    ? {
                        id: "delete",
                        label: "Delete artist…",
                        icon: Trash2,
                        danger: true,
                        onSelect: () =>
                          actions.openLibraryRemoval({ kind: "artist", entity: artist }),
                      }
                    : null,
                ],
              );
            })()}
          />
        </div>
        <div className="native-library-card__body">
          <div className="native-library-card__title-row">
            <Tooltip content={artist.name}>
              <RouteLink
                to={actions.libraryArtistPath(artist)}
                className="native-library-card__title"
              >
                {artist.name || "Unknown Artist"}
              </RouteLink>
            </Tooltip>
            <FavoriteButton
              active={isFavorite}
              pending={Boolean(actions.pendingFavorite)}
              label={artist.name || "artist"}
              onClick={() => actions.toggleFavorite("artist", artist)}
            />
          </div>
          <span className="native-library-card__meta native-library-card__meta--friend">
            {friend ? (
              <FriendSourceDot handle={friend.handle} colorSlot={friend.colorSlot} />
            ) : null}
            <span>
              {albumTotal} album{albumTotal === 1 ? "" : "s"}
            </span>
          </span>
        </div>
      </article>
    );
  };

  const renderAlbumCardArtistRow = (
    album: LibraryAlbum,
    artist: LibraryArtist | null | undefined,
  ) => {
    const friend = resolveEntityFriend(album, route.connectedFriendsById);
    return (
      <div className="native-library-card__artist-row">
        {friend ? <FriendSourceDot handle={friend.handle} colorSlot={friend.colorSlot} /> : null}
        {artist ? (
          <RouteLink to={actions.libraryArtistPath(artist)} className="native-library-card__artist">
            {artist.name}
          </RouteLink>
        ) : (
          <span className="native-library-card__artist">
            {album.albumArtist || "Unknown Artist"}
          </span>
        )}
      </div>
    );
  };

  const renderAlbumCard = (album: LibraryAlbum, rawOptions?: AlbumCardOptions) => {
    const { showArtist, showType, showTotal } = { ...ALBUM_CARD_DEFAULTS, ...rawOptions };
    const artist = actions.getArtistForAlbum(album);
    const albumEmpty =
      !actions.getAlbumTracks(album).length && !album.trackCount && !album.trackIds.length;
    const meta = albumCardMeta(album, actions.albumAvailability(album), { type: showType });
    const isFavorite = favoriteIds.has(favoriteId("album", album));
    const { downloadState, cardStatus, albumTitle, albumLabel, albumLinkState } =
      buildAlbumCardModel(album, artist, albumStatuses[album.id]);
    const albumMonitoringItem = actions.albumMonitoringMenuItem(album);
    const albumPath = actions.libraryAlbumPath(album);
    const loadAlbum = () => actions.loadAlbumCollection(album);
    return (
      <article
        className="native-library-card"
        data-library-menu-target
        data-artwork-scope
        key={album.id}
      >
        <div className="native-library-card__cover-wrap">
          <RouteLink
            to={albumPath}
            state={albumLinkState}
            className="native-library-card__cover"
            data-artwork
            aria-label={"Open " + albumLabel}
          >
            <Cover src={album.coverUrl} label={album.title} />
          </RouteLink>
          <TooltipButton
            className="native-library-card__play"
            onClick={() => actions.playCollection(loadAlbum)}
            disabled={albumEmpty}
            label={"Play " + albumLabel}
            aria-label={"Play " + albumLabel}
          >
            <Play aria-hidden="true" />
          </TooltipButton>
          <LibraryItemMenu
            label={albumTitle}
            onMenuOpen={actions.loadStaticPlaylists}
            items={actions.albumMenuItems(album, artist, {
              queueItems: actions.collectionQueueItems(loadAlbum, albumEmpty, {
                seed: { albumIds: [String(album.id)] },
                label: albumTitle,
              }),
              addToPlaylistItem: actions.albumAddToPlaylistItem(album, loadAlbum),
              monitoringItem: albumMonitoringItem,
            })}
          />
        </div>
        <div className="native-library-card__body">
          <div className="native-library-card__title-row">
            <Tooltip content={album.title}>
              <RouteLink
                to={albumPath}
                state={albumLinkState}
                className="native-library-card__title"
              >
                {album.title || "Unknown Album"}
              </RouteLink>
            </Tooltip>
            <FavoriteButton
              active={isFavorite}
              pending={Boolean(actions.pendingFavorite)}
              label={albumLabel}
              onClick={() => actions.toggleFavorite("album", album)}
            />
          </div>
          {showArtist ? renderAlbumCardArtistRow(album, artist) : null}
          <AlbumCardMetaSummary
            meta={meta}
            showTotal={showTotal}
            downloadStatus={downloadState?.status}
            cardStatus={cardStatus}
          />
        </div>
      </article>
    );
  };

  const renderHome = () => (
    <div className="native-library-home">
      {collections.homeGenres.length > 0 && (
        <section className="native-library-section">
          <LibrarySectionHeader title="Genres" path={"/library/genres" + route.previewQuery} />
          <div className="native-library-genre-grid">
            {collections.homeGenres.map((genre) => (
              <Link
                className="native-library-genre-card"
                key={genre.name}
                to={
                  "/library/albums?genre=" +
                  encodeURIComponent(genre.name) +
                  (route.forcePreview ? "&preview=1" : "")
                }
              >
                {genre.name}
              </Link>
            ))}
          </div>
        </section>
      )}
      {collections.homeRails.map((rail) =>
        rail.albums.length > 0 ? (
          <DiscoverRail
            key={rail.title}
            title={rail.title}
            viewAllTo={
              "path" in rail ? rail.path + (route.forcePreview ? "&preview=1" : "") : undefined
            }
          >
            {rail.albums.map((album) => (
              <div key={album.id} className="artist-discover-shelf-card">
                {renderAlbumCard(album)}
              </div>
            ))}
          </DiscoverRail>
        ) : null,
      )}
      {isPreviewLibrary ? null : (
        <>
          <LibraryHomeMixes />
          <LibraryHomePlaylists />
        </>
      )}
    </div>
  );

  const renderFavorites = () => {
    return (
      <div className="native-library-favorites">
        {saved.items.length > 0 && <CatalogFavorites items={saved.items} />}
        {collections.favoriteArtists.length > 0 && (
          <section className="native-library-section">
            <LibrarySectionHeader title="Artists" count={collections.favoriteTotals.artists} />
            <div className="native-library-grid native-library-grid--artists">
              {collections.favoriteArtists.map(renderArtistCard)}
            </div>
          </section>
        )}
        {collections.favoriteAlbums.length > 0 && (
          <section className="native-library-section">
            <LibrarySectionHeader title="Albums" count={collections.favoriteTotals.albums} />
            <div className="native-library-grid">
              {collections.favoriteAlbums.map((album) => renderAlbumCard(album))}
            </div>
          </section>
        )}
        {collections.favoriteTracks.length > 0 && (
          <section className="native-library-section">
            <LibrarySectionHeader title="Tracks" count={collections.favoriteTotals.tracks} />
            {renderTrackList(collections.favoriteTracks, "Favorite tracks")}
          </section>
        )}
      </div>
    );
  };

  const renderGenres = () => (
    <div className="native-library-genre-list">
      <div
        className="native-library-genre-row native-library-genre-row--heading"
        aria-hidden="true"
      >
        <span>Genre</span>
        <span>Artists</span>
        <span>Albums</span>
        <span>Tracks</span>
      </div>
      <div role="list" aria-label="Library genres">
        {collections.sortedGenres.map((genre) => (
          <div role="listitem" key={genre.name}>
            <RouteLink
              className="native-library-genre-row"
              to={"/library/albums?genre=" + encodeURIComponent(genre.name)}
            >
              <strong>{genre.name}</strong>
              <span>{genre.artists}</span>
              <span>{genre.albums}</span>
              <span>{genre.tracks}</span>
            </RouteLink>
          </div>
        ))}
      </div>
    </div>
  );

  const scanProgress = resolveScanProgressBanner(refreshing, scanStatus, rescan);

  const renderLibraryModals = () => (
    <>
      {libraryArtistMonitoring.dialog}
      {actions.renderModals()}
      {mbidArtist ? (
        <Suspense fallback={null}>
          <ArtistMatchModal
            key={mbidArtist.id}
            artist={mbidArtist}
            onClose={() => setMbidArtist(null)}
            onSaved={handleArtistMbidSaved}
          />
        </Suspense>
      ) : null}
    </>
  );

  const renderStatus = () => (
    <LibraryStatusView
      loading={loading}
      error={error}
      isDetail={route.isDetail}
      section={route.section}
      tab={route.tab}
      viewMode={route.viewMode}
      homeAlbumsGridRef={homeAlbumsGridRef}
      homeAlbumColumns={homeAlbumColumns}
      refreshing={refreshing}
      onRefresh={() => void refreshLibrary("quick")}
    />
  );

  const renderSectionContent = () => {
    if (route.section === "home") return renderHome();
    if (route.section === "favorites") return renderFavorites();
    if (route.tab === "artists") {
      return (
        <div
          className={
            "native-library-grid native-library-grid--artists" +
            (route.viewMode === "list" ? " is-list" : "")
          }
        >
          {collections.filteredArtists.map(renderArtistCard)}
        </div>
      );
    }
    if (route.tab === "albums") {
      return (
        <div className={"native-library-grid" + (route.viewMode === "list" ? " is-list" : "")}>
          {collections.filteredAlbums.map((album) => renderAlbumCard(album))}
        </div>
      );
    }
    if (route.tab === "tracks")
      return renderTrackList(collections.filteredTracks, "Library tracks");
    return renderGenres();
  };

  if (route.isDetail) {
    return (
      <LibraryArtistDetailView
        loading={loading}
        error={error}
        libraryArtist={libraryArtist}
        library={library}
        isPreviewLibrary={isPreviewLibrary}
        artistTopTracks={collections.artistTopTracks}
        favoriteIds={favoriteIds}
        actions={actions}
        loadArtistTracks={loadArtistTracks}
        renderAlbumCard={renderAlbumCard}
        scanProgress={scanProgress}
        artistAddToPlaylistItem={artistAddToPlaylistItem}
        artistMbidMenuItems={artistMbidMenuItems}
        libraryArtistMonitoringItems={libraryArtistMonitoringItems}
        modals={renderLibraryModals()}
        statusView={renderStatus()}
      />
    );
  }

  return (
    <LibraryMainView
      route={route}
      queryState={queryState}
      collections={collections}
      actions={actions}
      filterArtistName={filterArtistName}
      scanProgress={scanProgress}
      refreshControls={
        <LibraryRefreshMenu
          refreshing={refreshing}
          unfinishedFullScan={unfinishedFullScan}
          onRefresh={(mode, fresh) => void refreshLibrary(mode, fresh)}
        />
      }
      modals={renderLibraryModals()}
      statusView={
        <>
          {renderStatus()}
          {saved.retry}
        </>
      }
      sectionContent={renderSectionContent()}
    />
  );
}

function LibraryMainHeader({
  route,
  collections,
  actions,
  pageTitle,
  pageCount,
  loading,
  libraryPlayable,
  hasActiveFilters,
  filterArtistName,
  scanProgress,
  refreshControls,
  onPlay,
}: {
  route: LibraryRouteState;
  collections: ReturnType<typeof useLibraryCollections>;
  actions: ReturnType<typeof useLibraryActions>;
  pageTitle: string;
  pageCount: number;
  loading: boolean;
  libraryPlayable: boolean;
  hasActiveFilters: boolean;
  filterArtistName: string | undefined;
  scanProgress: ReactNode;
  refreshControls: ReactNode;
  onPlay: (shuffle: boolean) => void;
}) {
  const showToolbar = route.section !== "home";
  const isSearchVisible = route.searchOpen || Boolean(route.query);
  const filtersVisible =
    route.section !== "genres" &&
    (route.filtersOpen ?? Boolean(route.selectedGenre || route.selectedStatus));
  const appliedFilters = [
    route.selectedGenre,
    route.selectedStatus && LIBRARY_STATUS_LABELS[route.selectedStatus],
    filterArtistName,
  ].filter((entry): entry is string => Boolean(entry));
  const showLibraryShuffle =
    route.section === "home" || route.section === "tracks" || route.section === "favorites";

  return (
    <header
      className={`native-library-header${route.section === "home" ? " native-library-header--home" : ""}`}
    >
      <LibraryHeaderTitleRow
        pageTitle={pageTitle}
        pageCount={pageCount}
        loading={loading}
        libraryPlayable={libraryPlayable}
        showLibraryShuffle={showLibraryShuffle}
        shuffleActive={actions.matchesSource(LIBRARY_SOURCE) && actions.isShuffleEnabled}
        showSourceSelect={route.onlineFriends.length > 0}
        activeSourceValue={route.activeSourceValue}
        librarySourceOptions={route.librarySourceOptions}
        selectedGenre={route.selectedGenre}
        showToolbar={showToolbar}
        isSearchVisible={isSearchVisible}
        sectionLabel={route.sectionLabel}
        refreshControls={refreshControls}
        onPlay={onPlay}
        onChangeSource={(nextSource) =>
          route.updateViewParams({ source: nextSource || null, page: null })
        }
        onToggleSearch={() => {
          if (isSearchVisible) {
            route.setSearchOpen(false);
            if (route.query) route.changeQuery("");
            return;
          }
          route.setSearchOpen(true);
        }}
      />
      {scanProgress}
      {showToolbar && (
        <>
          <LibraryToolbar
            section={route.section}
            tab={route.tab}
            sectionLabel={route.sectionLabel}
            viewMode={route.viewMode}
            query={route.query}
            isSearchVisible={isSearchVisible}
            sortOptions={route.sortOptions}
            sortMode={route.sortMode}
            defaultSort={route.defaultSort}
            sortDirection={route.sortDirection}
            hasActiveFilters={hasActiveFilters}
            filtersVisible={filtersVisible}
            appliedFilters={appliedFilters}
            filterButtonRef={route.filterButtonRef}
            onChangeQuery={route.changeQuery}
            onUpdateParams={route.updateViewParams}
            onToggleFilters={() => route.setFiltersOpen(!filtersVisible)}
          />
          {filtersVisible && (
            <LibraryFilterPanel
              selectedGenre={route.selectedGenre}
              selectedStatus={route.selectedStatus}
              genreStats={collections.genreStats}
              tab={route.tab}
              hasActiveFilters={hasActiveFilters}
              onChangeGenre={(genre) => route.updateViewParams({ genre, page: null })}
              onChangeStatus={(status) => route.updateViewParams({ status, page: null })}
              onClearFilters={() => {
                route.updateViewParams({ genre: null, artist: null, status: null, page: null });
                route.setFiltersOpen(true);
                route.filterButtonRef.current?.focus();
              }}
            />
          )}
        </>
      )}
    </header>
  );
}

function LibraryMainBody({
  route,
  ready,
  activeCount,
  hasSearchOrFilter,
  libraryUpdating,
  listTotal,
  lastPage,
  favoritePages,
  statusView,
  sectionContent,
}: {
  route: LibraryRouteState;
  ready: boolean;
  activeCount: number;
  hasSearchOrFilter: boolean;
  libraryUpdating: boolean;
  listTotal: number;
  lastPage: number;
  favoritePages: ComputedFavoritePages;
  statusView: ReactNode;
  sectionContent: ReactNode;
}) {
  return (
    <>
      {statusView}
      {ready && activeCount === 0 && (
        <LibraryEmptyState route={route} filtered={hasSearchOrFilter} />
      )}
      {ready && activeCount > 0 && (
        <div
          className={`native-library-content${libraryUpdating ? " query-pending" : ""}`}
          aria-busy={libraryUpdating || undefined}
        >
          {sectionContent}
        </div>
      )}
      {ready && listTotal > LIBRARY_PAGE_SIZES[0] && (
        <Suspense fallback={null}>
          <Pagination
            label={route.sectionLabel + " pages"}
            page={route.pageIndex}
            pageCount={lastPage}
            onChange={route.setPageIndex}
            numbered={{
              total: favoritePages ? null : listTotal,
              pageSize: route.listPageSize,
              pageSizes: LIBRARY_PAGE_SIZES,
              onPageSize: (size) =>
                route.updateViewParams(pageSizeParams(route.pageIndex, route.listPageSize, size)),
            }}
          />
        </Suspense>
      )}
    </>
  );
}

function LibraryMainView({
  route,
  queryState,
  collections,
  actions,
  filterArtistName,
  scanProgress,
  refreshControls,
  modals,
  statusView,
  sectionContent,
}: {
  route: LibraryRouteState;
  queryState: ReturnType<typeof useLibraryQueryState>;
  collections: ReturnType<typeof useLibraryCollections>;
  actions: ReturnType<typeof useLibraryActions>;
  filterArtistName: string | undefined;
  scanProgress: ReactNode;
  refreshControls: ReactNode;
  modals: ReactNode;
  statusView: ReactNode;
  sectionContent: ReactNode;
}) {
  const {
    loading,
    error,
    libraryUpdating,
    pageData,
    favoritePages,
    listTotal,
    lastPage,
    library,
    queryData,
  } = queryState;
  const pageTitle = resolveLibraryPageTitle(
    route.section,
    route.selectedGenre,
    filterArtistName,
    route.sectionLabel,
  );
  const pageCount =
    route.section === "home"
      ? (pageData?.total ?? library.albums.length + collections.ownedLibraryTracks.length)
      : collections.activeCount;
  const hasActiveFilters = Boolean(
    route.selectedGenre || route.selectedArtist || route.selectedStatus,
  );
  const libraryPlayable = isLibraryPlayable({
    libraryUpdating,
    collectionPlayable: collections.collectionPlayable,
    section: route.section,
    homeTrackTotal: queryData?.homeData?.trackTotal,
    pageData,
    favoriteTrackTotal: collections.favoriteTotals.tracks,
  });
  const playLibrary = (shuffle = false) => {
    if (libraryUpdating) return;
    if (collections.libraryQueueSpec) {
      void actions.playLibraryQueue(collections.libraryQueueSpec, {
        label: pageTitle,
        tracks: collections.collectionTracks,
        shuffle,
      });
      return;
    }
    actions.playTracks(collections.collectionTracks, null, shuffle);
  };

  return (
    <div className="library-page native-library-page">
      {modals}
      <LibraryMainHeader
        route={route}
        collections={collections}
        actions={actions}
        pageTitle={pageTitle}
        pageCount={pageCount}
        loading={loading}
        libraryPlayable={libraryPlayable}
        hasActiveFilters={hasActiveFilters}
        filterArtistName={filterArtistName}
        scanProgress={scanProgress}
        refreshControls={refreshControls}
        onPlay={playLibrary}
      />
      <LibraryMainBody
        route={route}
        ready={!loading && !error}
        activeCount={collections.activeCount}
        hasSearchOrFilter={Boolean(route.query) || hasActiveFilters}
        libraryUpdating={libraryUpdating}
        listTotal={listTotal}
        lastPage={lastPage}
        favoritePages={favoritePages}
        statusView={statusView}
        sectionContent={sectionContent}
      />
    </div>
  );
}

export default LibraryPage;
