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
import { useNavigationType, useParams, useSearchParams, type NavigateOptions } from "react-router";
import {
  ChevronDown,
  Grid3X3,
  List,
  ListFilter,
  MoreHorizontal,
  Play,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  Search,
  Shuffle,
  Sparkles,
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
import { LibraryArtistCard } from "./library/LibraryCards";

import RouteLink from "../components/RouteLink";
import {
  SkeletonLibraryGrid,
  SkeletonRail,
  SkeletonStatus,
  SkeletonText,
  SkeletonTrackList,
} from "../components/Skeletons";
import { useAuth, useOptionalAuth } from "../contexts/AuthContext";
import { SettingsLink } from "../navigation/settingsRoute";
import { useToast } from "../contexts/ToastContext";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useAfterPaint } from "../hooks/useAfterPaint.ts";
import { useMediaQuery } from "../hooks/useMediaQuery.ts";
import { resolveEntityFriend, useConnectedFriendLibraries } from "../hooks/useFriendLibraries.ts";
import { libraryClient } from "../utils/api/clients/library.ts";
import { clearLibraryPageCache } from "../utils/api/endpoints/library.ts";
import { asApiError } from "../utils/api/core.ts";
import {
  type LibraryAlbum,
  type LibraryArtist,
  firstAvailableFile,
} from "../utils/libraryPageData.ts";

import { LIBRARY_VIEWS } from "../navigation/libraryNavConfig";
import {
  LIBRARY_PAGE_SIZE,
  LIBRARY_PAGE_SIZES,
  libraryStatusLabel,
  libraryStatusOptions,
  libraryDefaultSort,
  libraryListParams,
  librarySortOptions,
  libraryViewQueryOptions,
  libraryViewMode,
  readLibraryChoice,
  rememberLibraryChoice,
  resolveLibrarySection,
  type LibraryViewData,
  type LibraryViewLibrary,
} from "../utils/libraryViewQuery.ts";
import { pageSizeParams } from "../utils/pagination.ts";

import { DiscoverRail } from "../components/DiscoverRail";
import { useCollectionTint } from "../hooks/useCollectionTint.ts";

const LibraryPluginHomes = lazy(() => import("../components/LibraryPluginHomes"));

import type { LibraryQueueSpec } from "../utils/audioQueue.ts";
import { useLibraryActions } from "./library/useLibraryActions.tsx";
import { useLibraryCards } from "./library/useLibraryCards.tsx";

const Pagination = lazy(() => import("../components/Pagination"));
const TrackList = lazy(() =>
  import("../components/TrackList").then((module) => ({ default: module.TrackList })),
);
import {
  type LibraryPageTrack,
  EmptyState,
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

const artistAlbumTotal = (artist: LibraryArtist) =>
  ("albumCount" in artist ? artist.albumCount : undefined) ?? artist.albumIds.length;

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

function formatRefreshError(requestError: unknown) {
  return (
    getApiErrorText(requestError, "message") ||
    asApiError(requestError)?.message ||
    "Library refresh failed"
  );
}

function resolveLibraryDocumentTitle(
  section: string,
  selectedGenre: string,
  filterArtistName: string | undefined,
) {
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

type ComputedPageData = LibraryViewData["page"];

const OVERVIEW_RAILS = [
  { sort: "played", title: "Recently played" },
  { sort: "newest", title: "Recently added" },
  { sort: "random", title: "Explore" },
  { sort: "plays", title: "Most played" },
  { sort: "released", title: "Recently released" },
] as const;

type OverviewSort = (typeof OVERVIEW_RAILS)[number]["sort"];

function libraryAlbumsPath(sort: OverviewSort, route: LibraryRouteState) {
  if (sort === "random") return undefined;
  const params = new URLSearchParams({ sort });
  if (route.effectiveSource) params.set("source", route.effectiveSource);
  if (route.forcePreview) params.set("preview", "1");
  return "/library/albums?" + params;
}

function overviewShelves(albums: LibraryAlbum[], home: LibraryViewData["homeData"]) {
  const byId = new Map(albums.map((album) => [album.id, album]));
  const albumsFor = (sort: OverviewSort) => {
    if (!home) return sort === "newest" ? albums : [];
    return home.rails[sort].map((id) => byId.get(id)).filter((album) => album !== undefined);
  };
  return OVERVIEW_RAILS.map((rail) => ({ ...rail, albums: albumsFor(rail.sort) })).filter(
    (rail) => rail.albums.length > 0,
  );
}

const INITIAL_MOBILE_GRID_CARDS = 8;
const INITIAL_DESKTOP_GRID_CARDS = 12;

function LibraryOverview({
  route,
  albums,
  home,
  afterPaint,
  renderAlbumCard,
}: {
  route: LibraryRouteState;
  albums: LibraryAlbum[];
  home: LibraryViewData["homeData"];
  afterPaint: boolean;
  renderAlbumCard: ReturnType<typeof useLibraryCards>["renderAlbumCard"];
}) {
  const shelves = overviewShelves(albums, home);
  const visibleShelves = afterPaint ? shelves : shelves.slice(0, 1);
  const tint = useCollectionTint(shelves[0]?.albums[0]?.coverUrl);
  return (
    <div className="native-library-home" style={tint ? { "--collection-tint": tint } : undefined}>
      {visibleShelves.map((rail) => (
        <DiscoverRail
          key={rail.sort}
          title={rail.title}
          viewAllTo={libraryAlbumsPath(rail.sort, route)}
        >
          {(afterPaint ? rail.albums : rail.albums.slice(0, 8)).map((album) => (
            <div className="artist-discover-shelf-card" key={album.id}>
              {renderAlbumCard(album)}
            </div>
          ))}
        </DiscoverRail>
      ))}
      {afterPaint ? (
        <Suspense fallback={null}>
          <LibraryPluginHomes />
        </Suspense>
      ) : null}
    </div>
  );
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

function libraryQueueFor(
  route: LibraryRouteState,
  page: ComputedPageData,
  loaded: number,
): LibraryQueueSpec | null {
  const source = route.effectiveSource || undefined;
  if (route.forcePreview) return null;
  if (route.section === "home") {
    return { source, sort: "newest", partial: true, nextOffset: 0 };
  }
  const filters = {
    source,
    query: route.normalizedQuery || undefined,
    genre: route.selectedGenre || undefined,
    status: route.selectedStatus ?? undefined,
    sort: route.sortMode,
    direction: route.sortDirection,
  };
  if (route.section === "albums") {
    return { ...filters, kind: "albums", partial: true, nextOffset: 0 };
  }
  if (page?.kind !== "tracks") return null;
  return {
    ...filters,
    artistId: route.selectedArtist || undefined,
    ...tracksQueueWindow(page, loaded),
  };
}

function tracksQueueWindow(
  page: Extract<NonNullable<ComputedPageData>, { kind: "tracks" }>,
  loaded: number,
) {
  const start = (page.page - 1) * page.pageSize;
  return {
    nextOffset: start + (loaded ? page.tracks.length : 0),
    hasMore: loaded ? page.hasMore : page.total > start,
    partial: start > 0 || page.hasMore || page.total > loaded,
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

function LibraryMenu({
  selectedGenre,
  refresh,
  onPlay,
  playable,
}: {
  refresh: ReturnType<typeof useLibraryRefresh>;
  selectedGenre: string;
  onPlay?: () => void;
  playable: boolean;
}) {
  const { refreshing, unfinishedFullScan, refreshLibrary: onRefresh } = refresh;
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
      label="Library"
      triggerIcon={<MoreHorizontal aria-hidden="true" />}
      items={groupMenuItems(
        [
          onPlay && {
            id: "play",
            label: "Play all",
            icon: Play,
            disabled: !playable,
            onSelect: onPlay,
          },
          Boolean(selectedGenre) && {
            id: "explore",
            label: "Explore in Discover",
            icon: Sparkles,
            to: "/search?q=" + encodeURIComponent("#" + selectedGenre) + "&type=tag",
          },
        ],
        [
          {
            id: "quick",
            label: "Quick scan",
            icon: RefreshCw,
            disabled: refreshing,
            onSelect: () => onRefresh("quick"),
          },
          ...fullItems,
        ],
      )}
    />
  );
}

function LibrarySectionSkeleton({ section, viewMode }: { section: string; viewMode: string }) {
  if (section === "home") {
    return (
      <div className="native-library-home">
        {OVERVIEW_RAILS.map((rail) => (
          <SkeletonRail key={rail.sort} kind="album" />
        ))}
      </div>
    );
  }
  if (section === "tracks") return <SkeletonTrackList count={12} />;
  if (section === "genres") {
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
  const isArtists = section === "artists";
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
  section,
  viewMode,
  refreshing,
  onRefresh,
}: {
  loading: boolean;
  error: string | null;
  section: string;
  viewMode: string;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  if (loading) {
    return (
      <SkeletonStatus label="Loading library" className="native-library-content">
        <LibrarySectionSkeleton section={section} viewMode={viewMode} />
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

function LibraryFilterPanel({
  route,
  genreStats,
  hasActiveFilters,
}: {
  route: LibraryRouteState;
  genreStats: LibraryGenre[];
  hasActiveFilters: boolean;
}) {
  const { section, selectedGenre, selectedStatus, albumArtists, updateViewParams } = route;
  return (
    <div id="library-filters" className="native-library-filter-panel">
      {section === "artists" && (
        <Select
          value={albumArtists ? "1" : ""}
          onChange={(albumArtists) => updateViewParams({ albumArtists, page: null })}
          aria-label="Artist type"
          options={[
            { value: "", label: "All artists" },
            { value: "1", label: "Album artists" },
          ]}
        />
      )}
      <Select
        className="native-library-filter-genre"
        value={selectedGenre}
        onChange={(genre) => updateViewParams({ genre, page: null })}
        aria-label="Filter by genre"
        options={[
          { value: "", label: "All genres" },
          ...genreStats.map((genre) => ({ value: genre.name, label: genre.name })),
        ]}
      />
      <Select
        className="native-library-filter-status"
        value={selectedStatus ?? ""}
        onChange={(status) => updateViewParams({ status, page: null })}
        aria-label={section === "artists" ? "Filter artists by status" : "Filter by status"}
        options={libraryStatusOptions(section)}
      />
      {hasActiveFilters && (
        <button
          type="button"
          className="native-library-filter-reset"
          aria-label="Clear library filters"
          onClick={() => {
            updateViewParams({
              genre: null,
              artist: null,
              albumArtists: null,
              status: null,
              page: null,
            });
            route.setFiltersOpen(true);
            route.filterButtonRef.current?.focus();
          }}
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

function LibraryToolbarSort({ route }: { route: LibraryRouteState }) {
  const { sortMode, sortDirection, sortOptions, sectionLabel, changeSort } = route;
  const reverse = sortDirection === "desc";
  const current = sortOptions.find((option) => option.value === sortMode);
  const label = "Sort " + sectionLabel.toLocaleLowerCase();
  return (
    <LibraryItemMenu
      label={label}
      align="start"
      triggerClassName="native-library-order"
      triggerLabel={label + " by " + current?.label + (reverse ? ", reversed" : "")}
      triggerIcon={
        <>
          {current?.label}
          <ChevronDown
            className={reverse ? "artist-chevron--open" : undefined}
            aria-hidden="true"
          />
        </>
      }
      items={groupMenuItems(
        sortOptions.map((option) => ({
          id: option.value,
          label: option.label,
          radio: true,
          selected: option.value === sortMode,
          onSelect: () => changeSort(option.value, sortDirection),
        })),
        [
          {
            id: "reverse",
            label: "Reverse order",
            checked: reverse,
            onSelect: () => changeSort(sortMode, reverse ? "asc" : "desc"),
          },
        ],
      )}
    />
  );
}

function LibraryToolbar({
  route,
  filtersVisible,
  appliedFilters,
}: {
  route: LibraryRouteState;
  filtersVisible: boolean;
  appliedFilters: string[];
}) {
  const { section, viewMode, query, changeView, changeQuery, setSearchOpen } = route;
  const lowerLabel = route.sectionLabel.toLocaleLowerCase();
  const isSearchVisible = route.searchOpen || Boolean(query);
  return (
    <>
      <div className="native-library-toolbar">
        <LibraryToolbarSort route={route} />
        <TooltipButton
          className={`native-library-icon-button${isSearchVisible ? " is-active" : ""}`}
          onClick={() => {
            setSearchOpen(!isSearchVisible);
            if (query) changeQuery("");
          }}
          label={isSearchVisible ? "Close search" : "Search"}
          aria-label={isSearchVisible ? "Close search" : "Search " + lowerLabel}
          aria-expanded={isSearchVisible}
        >
          <Search aria-hidden="true" />
        </TooltipButton>
        {section !== "genres" && (
          <TooltipButton
            ref={route.filterButtonRef}
            className={`native-library-icon-button${appliedFilters.length ? " is-active" : ""}`}
            onClick={() => route.setFiltersOpen(!filtersVisible)}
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
        {(section === "artists" || section === "albums") && (
          <div className="native-library-view-toggle" role="group" aria-label="Library view">
            {(["grid", "list"] as const).map((mode) => {
              const Icon = mode === "grid" ? Grid3X3 : List;
              return (
                <TooltipButton
                  key={mode}
                  className={`native-library-icon-button${viewMode === mode ? " is-active" : ""}`}
                  onClick={() => changeView(mode)}
                  label={mode === "grid" ? "Grid view" : "List view"}
                  aria-pressed={viewMode === mode}
                >
                  <Icon aria-hidden="true" />
                </TooltipButton>
              );
            })}
          </div>
        )}
      </div>
      {isSearchVisible && (
        <LibraryToolbarSearch query={query} lowerLabel={lowerLabel} onChangeQuery={changeQuery} />
      )}
    </>
  );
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

function useLibraryRouteParams(routeSection: string | undefined) {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigationType = useNavigationType();
  const userId = useOptionalAuth()?.user?.id;
  const urlQuery = searchParams.get("q") || "";
  const [query, setQuery] = useState(urlQuery);
  const queryTimerRef = useRef<number | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState<boolean | null>(null);
  const filterButtonRef = useRef<HTMLButtonElement>(null);

  const section = resolveLibrarySection(routeSection);
  const selectedGenre = searchParams.get("genre") || "";
  const forcePreview = import.meta.env.DEV && searchParams.get("preview") === "1";
  const sectionLabel = LIBRARY_VIEWS.find((view) => view.id === section)?.label || "Library";
  const sortOptions = librarySortOptions(section);
  const defaultSort = libraryDefaultSort(section);
  const listParams = libraryListParams(
    section,
    searchParams,
    readLibraryChoice(userId, "sort", section),
  );
  const viewMode = libraryViewMode(searchParams, readLibraryChoice(userId, "view", section));
  const normalizedQuery = query.trim() ? urlQuery.trim().toLocaleLowerCase() : "";

  const updateViewParams = (
    changes: Record<string, string | number | null | undefined>,
    options?: NavigateOptions,
  ) => {
    const next = new URLSearchParams(searchParams);
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, String(value));
      else next.delete(key);
    }
    setSearchParams(next, options);
  };
  const changeSort = (sort: string, direction: string) => {
    rememberLibraryChoice(userId, "sort", section, `${sort}:${direction}`);
    updateViewParams(
      {
        sort: sort === defaultSort ? null : sort,
        dir: direction === "desc" ? direction : null,
        page: null,
      },
      { replace: true, flushSync: true },
    );
  };
  const changeView = (mode: "grid" | "list") => {
    rememberLibraryChoice(userId, "view", section, mode);
    updateViewParams({ view: mode === "list" ? mode : null }, { replace: true, flushSync: true });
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
    selectedGenre,
    forcePreview,
    sectionLabel,
    sortOptions,
    changeSort,
    changeView,
    sortMode: listParams.sort,
    sortDirection: listParams.direction,
    pageIndex: listParams.pageIndex,
    listPageSize: listParams.pageSize,
    selectedArtist: listParams.artist,
    albumArtists: listParams.albumArtists,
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

function useLibraryQueryState(route: LibraryRouteState) {
  const userId = useOptionalAuth()?.user?.id;
  const libraryQueryOptions = useMemo(
    () =>
      libraryViewQueryOptions({
        userId,
        preview: route.forcePreview,
        section: route.section,
        pageIndex: route.pageIndex,
        pageSize: route.listPageSize,
        query: route.normalizedQuery,
        genre: route.selectedGenre,
        status: route.selectedStatus,
        artist: route.selectedArtist,
        albumArtists: route.albumArtists,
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
      route.section,
      route.selectedArtist,
      route.albumArtists,
      route.selectedGenre,
      route.selectedStatus,
      route.sortDirection,
      route.sortMode,
      userId,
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
  const pageData = queryData?.page;
  const listTotal = pageData && pageData.kind !== "genres" ? pageData.total : 0;
  const lastPage = Math.max(Math.ceil(listTotal / route.listPageSize), 1);
  const pagesLoaded = Boolean(pageData);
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
    loading,
    error,
    pageData,
    listTotal,
    lastPage,
  };
}

function canPlayLibrarySelection(
  data: LibraryViewData | undefined,
  tracks: LibraryPageTrack[],
  preview: boolean,
) {
  if (preview) return tracks.length > 0;
  if (data?.homeData) return data.homeData.trackTotal > 0;
  const page = data?.page;
  if (page?.kind === "tracks") return page.total > 0;
  if (page?.kind !== "albums") return false;
  return page.total > page.albums.length || page.albums.some((album) => album.available);
}

function useLibraryCollections({
  route,
  queryData,
  library,
  isPreviewLibrary,
  pageData,
  actions,
}: {
  route: LibraryRouteState;
  queryData: ReturnType<typeof useLibraryQueryState>["queryData"];
  library: LibraryData;
  isPreviewLibrary: boolean;
  pageData: ComputedPageData;
  actions: ReturnType<typeof useLibraryActions>;
}) {
  const { getAlbumForTrack, getArtistForAlbum } = actions;
  const { selectedGenre, normalizedQuery, sortDirection, section } = route;

  const filteredArtists = useMemo(
    () =>
      !isPreviewLibrary
        ? library.artists
        : library.artists.filter(
            (artist) => hasGenre(selectedGenre, artist) && entityMatches(artist, normalizedQuery),
          ),
    [isPreviewLibrary, library.artists, normalizedQuery, selectedGenre],
  );
  const filteredAlbums = useMemo(
    () =>
      !isPreviewLibrary
        ? library.albums
        : library.albums.filter((album) => {
            const artist = getArtistForAlbum(album);
            return (
              hasGenre(selectedGenre, artist, album) &&
              entityMatches({ ...album, artistName: artist?.name }, normalizedQuery)
            );
          }),
    [isPreviewLibrary, getArtistForAlbum, library.albums, normalizedQuery, selectedGenre],
  );
  const ownedLibraryTracks = useMemo(
    () => library.tracks.filter((track) => firstAvailableFile(track)),
    [library.tracks],
  );
  const filteredTracks = useMemo(
    () =>
      !isPreviewLibrary
        ? ownedLibraryTracks
        : ownedLibraryTracks.filter((track) => {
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
    [
      isPreviewLibrary,
      getAlbumForTrack,
      getArtistForAlbum,
      normalizedQuery,
      ownedLibraryTracks,
      selectedGenre,
    ],
  );
  const genreStats = useMemo(
    () => (isPreviewLibrary ? computeGenreStats(library, ownedLibraryTracks) : library.genres),
    [isPreviewLibrary, library, ownedLibraryTracks],
  );
  const sortedGenres = useMemo(() => {
    const visible = genreStats.filter(
      (genre) => !normalizedQuery || genre.name.toLocaleLowerCase().includes(normalizedQuery),
    );
    const items = [...visible].sort((left, right) => left.name.localeCompare(right.name));
    return sortDirection === "asc" ? items : items.reverse();
  }, [genreStats, normalizedQuery, sortDirection]);
  const counts = {
    home: library.albums.length + ownedLibraryTracks.length,
    albums: filteredAlbums.length,
    artists: filteredArtists.length,
    tracks: filteredTracks.length,
    genres: sortedGenres.length,
  };
  const activeCount = queryData?.homeData?.total ?? pageData?.total ?? counts[section];
  const collectionTracks = section === "tracks" ? filteredTracks : ownedLibraryTracks;
  const libraryQueueSpec = libraryQueueFor(route, pageData, collectionTracks.length);
  const playable = canPlayLibrarySelection(queryData, collectionTracks, isPreviewLibrary);

  return {
    filteredArtists,
    filteredAlbums,
    filteredTracks,
    genreStats,
    sortedGenres,
    activeCount,
    collectionTracks,
    playable,
    libraryQueueSpec,
  };
}

function LibraryPage() {
  const { section: routeSection } = useParams();
  const { showError, showSuccess } = useToast();
  const rescan = useLibraryRescan();

  useFriendLibrariesRefresh();
  const refresh = useLibraryRefresh(showError, showSuccess);
  const { refreshing, scanStatus, refreshLibrary } = refresh;
  const route = useLibraryRouteParams(routeSection);
  const queryState = useLibraryQueryState(route);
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
  } = queryState;

  const actions = useLibraryActions({
    libraryQueryKey,
    library,
    favoriteIds,
    isPreviewLibrary,
    forcePreview: route.forcePreview,
  });
  const collections = useLibraryCollections({
    route,
    queryData,
    library,
    isPreviewLibrary,
    pageData,
    actions,
  });
  const { renderAlbumCard, artistMbidMenuItems, playbackFor, modals } = useLibraryCards({
    actions,
    library,
    isPreviewLibrary,
    connectedFriendsById: route.connectedFriendsById,
    row: route.section === "albums" && route.viewMode === "list",
  });
  const filterArtistName = route.selectedArtist
    ? library.artists.find((artist) => String(artist.id) === route.selectedArtist)?.name
    : undefined;
  useDocumentTitle(
    resolveLibraryDocumentTitle(route.section, route.selectedGenre, filterArtistName),
  );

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
          selectionMenu={actions.trackSelectionMenu(tracks)}
        />
      </Suspense>
    );
  };

  const renderArtistCard = (artist: LibraryArtist) => {
    const friend = resolveEntityFriend(artist, route.connectedFriendsById);
    const albumTotal = artistAlbumTotal(artist);
    return (
      <LibraryArtistCard
        key={artist.id}
        artist={artist}
        actions={actions}
        playbackFor={playbackFor}
        row={route.viewMode === "list"}
        matchItems={artistMbidMenuItems(artist)}
        detail={
          <div className="native-library-card__artist-row">
            {friend && <FriendSourceDot handle={friend.handle} colorSlot={friend.colorSlot} />}
            <span>
              {albumTotal} album{albumTotal === 1 ? "" : "s"}
            </span>
          </div>
        }
      />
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

  const renderStatus = () => (
    <LibraryStatusView
      loading={loading}
      error={error}
      section={route.section}
      viewMode={route.viewMode}
      refreshing={refreshing}
      onRefresh={() => void refreshLibrary("quick")}
    />
  );

  const afterPaint = useAfterPaint();
  const isMobile = useMediaQuery("(max-width: 767px)");
  const initialGridCards = isMobile ? INITIAL_MOBILE_GRID_CARDS : INITIAL_DESKTOP_GRID_CARDS;

  const renderSectionContent = () => {
    if (route.section === "home")
      return (
        <LibraryOverview
          route={route}
          albums={library.albums}
          home={queryData?.homeData}
          afterPaint={afterPaint}
          renderAlbumCard={renderAlbumCard}
        />
      );
    if (route.section === "artists") {
      const artists = afterPaint
        ? collections.filteredArtists
        : collections.filteredArtists.slice(0, initialGridCards);
      return (
        <div
          className={
            "native-library-grid native-library-grid--artists" +
            (route.viewMode === "list" ? " is-list" : "")
          }
        >
          {artists.map(renderArtistCard)}
        </div>
      );
    }
    if (route.section === "albums") {
      const albums = afterPaint
        ? collections.filteredAlbums
        : collections.filteredAlbums.slice(0, initialGridCards);
      return (
        <div className={"native-library-grid" + (route.viewMode === "list" ? " is-list" : "")}>
          {albums.map((album) => renderAlbumCard(album))}
        </div>
      );
    }
    if (route.section === "tracks")
      return renderTrackList(collections.filteredTracks, "Library tracks");
    return renderGenres();
  };

  return (
    <LibraryMainView
      route={route}
      queryState={queryState}
      collections={collections}
      actions={actions}
      filterArtistName={filterArtistName}
      scanProgress={scanProgress}
      refresh={refresh}
      modals={modals}
      statusView={renderStatus()}
      sectionContent={renderSectionContent()}
    />
  );
}

function LibraryMainHeader({
  route,
  collections,
  pageTitle,
  loading,
  libraryPlayable,
  hasActiveFilters,
  filterArtistName,
  scanProgress,
  refresh,
  onPlay,
}: {
  route: LibraryRouteState;
  collections: ReturnType<typeof useLibraryCollections>;
  pageTitle: string;
  loading: boolean;
  libraryPlayable: boolean;
  hasActiveFilters: boolean;
  filterArtistName: string | undefined;
  scanProgress: ReactNode;
  refresh: ReturnType<typeof useLibraryRefresh>;
  onPlay: (shuffle: boolean) => void;
}) {
  const overview = route.section === "home";
  const showPlayback = ["home", "albums", "tracks"].includes(route.section);
  const filtersVisible = route.section !== "genres" && (route.filtersOpen ?? hasActiveFilters);
  const appliedFilters = [
    route.albumArtists && "Album artists",
    route.selectedGenre,
    route.selectedStatus && libraryStatusLabel(route.section, route.selectedStatus),
    filterArtistName,
  ].filter((entry): entry is string => Boolean(entry));
  return (
    <header className="native-library-header native-library-browse">
      <div className="native-library-title-row">
        <h1 className="page-title">
          {pageTitle}
          {!overview && (
            <span className="native-library-count">
              {loading ? <SkeletonText width="2.5em" /> : collections.activeCount.toLocaleString()}
            </span>
          )}
        </h1>
        <div className="native-library-header-actions">
          {showPlayback && (
            <button
              type="button"
              className="native-library-page-play"
              onClick={() => onPlay(true)}
              disabled={!libraryPlayable}
              aria-label="Shuffle all"
            >
              <Shuffle aria-hidden="true" />
              <span>Shuffle all</span>
            </button>
          )}
          <LibraryMenu
            selectedGenre={route.selectedGenre}
            refresh={refresh}
            playable={libraryPlayable}
            onPlay={showPlayback ? () => onPlay(false) : undefined}
          />
        </div>
      </div>
      {route.onlineFriends.length > 0 && (
        <Select
          className="input native-library-source-select"
          aria-label="Filter library source"
          value={route.activeSourceValue}
          options={route.librarySourceOptions}
          onChange={(source) => route.updateViewParams({ source, page: null })}
        />
      )}
      {scanProgress}
      {!overview && (
        <>
          <LibraryToolbar
            route={route}
            filtersVisible={filtersVisible}
            appliedFilters={appliedFilters}
          />
          {filtersVisible && (
            <LibraryFilterPanel
              route={route}
              genreStats={collections.genreStats}
              hasActiveFilters={hasActiveFilters}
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
              total: listTotal,
              pageSize: route.listPageSize,
              pageSizes: LIBRARY_PAGE_SIZES,
              onPageSize: (size) =>
                route.updateViewParams(
                  pageSizeParams(route.pageIndex, route.listPageSize, size, LIBRARY_PAGE_SIZE),
                ),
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
  refresh,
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
  refresh: ReturnType<typeof useLibraryRefresh>;
  modals: ReactNode;
  statusView: ReactNode;
  sectionContent: ReactNode;
}) {
  const { loading, error, libraryUpdating, listTotal, lastPage } = queryState;
  const pageTitle = resolveLibraryPageTitle(
    route.section,
    route.selectedGenre,
    filterArtistName,
    route.sectionLabel,
  );
  const hasActiveFilters = Boolean(
    route.selectedGenre || route.selectedArtist || route.selectedStatus || route.albumArtists,
  );
  const libraryPlayable = !libraryUpdating && collections.playable;
  const playLibrary = (shuffle: boolean) => {
    if (!libraryPlayable) return;
    if (collections.libraryQueueSpec) {
      const fromStart = route.section === "tracks" && route.pageIndex > 1;
      const spec = collections.libraryQueueSpec;
      void actions.playLibraryQueue(fromStart ? { ...spec, nextOffset: 0 } : spec, {
        label: pageTitle,
        tracks: fromStart ? [] : collections.collectionTracks,
        shuffle,
      });
      return;
    }
    actions.playTracks(collections.collectionTracks, null, shuffle);
  };

  return (
    <div
      className={`library-page native-library-page${route.section === "home" ? " native-library-overview" : ""}`}
    >
      {modals}
      <LibraryMainHeader
        route={route}
        collections={collections}
        pageTitle={pageTitle}
        loading={loading}
        libraryPlayable={libraryPlayable}
        hasActiveFilters={hasActiveFilters}
        filterArtistName={filterArtistName}
        scanProgress={scanProgress}
        refresh={refresh}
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
        statusView={statusView}
        sectionContent={sectionContent}
      />
    </div>
  );
}

export default LibraryPage;
