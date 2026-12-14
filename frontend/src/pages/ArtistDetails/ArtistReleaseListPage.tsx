import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams, useSearchParams } from "react-router";
import { DotLoader } from "../../components/DotLoader";
import { SkeletonMusicCard, SkeletonStatus, SkeletonText } from "../../components/Skeletons";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  CornerUpLeft,
  LayoutGrid,
  List,
  Search,
  AlertCircle,
} from "../../components/icons";
import { useActiveDownloads } from "../../hooks/useActiveDownloads";
import PillToggle from "../../components/PillToggle";
import { ArtistReleaseCard } from "./components/ArtistReleaseCard";
import { useCatalogPlayback } from "../../hooks/useCatalogPlayback";
import { useDebouncedValue } from "../../hooks/useDebouncedValue";
import { useAuth } from "../../contexts/AuthContext";
import { useToast } from "../../contexts/ToastContext";
import { useDocumentTitle } from "../../hooks/useDocumentTitle";
import { useArtistDetails } from "./hooks/useArtistDetails";
import { useArtistRouteState } from "./hooks/useArtistRouteState.ts";
import { useArtistDetailsLibrary } from "./hooks/useArtistDetailsLibrary";
import { artistArchiveQueryOptions } from "../../utils/api/endpoints/artists.ts";
import {
  getCoverImage,
  getReleaseMetric,
  getReleaseTypeLabel,
  readReleaseListViewMode,
  writeReleaseListViewMode,
} from "./utils";
import {
  matchesDiscographyTab,
  matchesReleaseGroupSearch,
  matchesReleaseGroupTab,
  releasePageOptions,
} from "./releaseFilters.ts";
import type { LibraryReleaseGroup, ReleaseGroup, ReleaseListViewMode } from "./utils";
import TooltipButton from "../../components/TooltipButton";
import StatePanel from "../../components/StatePanel";
import Pagination from "../../components/Pagination";
import { useClampPage, usePageParam } from "../../hooks/usePageParam.ts";
import { pageSizeParams } from "../../utils/pagination.ts";
import "./ArtistDetailsPage.css";

const sortOptions = [
  { value: "date", label: "Date", defaultDirection: "desc" },
  { value: "name", label: "Name", defaultDirection: "asc" },
  { value: "popularity", label: "Popularity", defaultDirection: "desc" },
] as const;

type SortKey = (typeof sortOptions)[number]["value"];
type SortDirection = "asc" | "desc";

const releaseTabs = [
  { value: "all", label: "All" },
  { value: "albums", label: "Albums" },
  { value: "singles", label: "Singles & EPs" },
  { value: "compilations", label: "Compilations" },
  { value: "archive", label: "Live & more" },
  { value: "library", label: "In Library" },
];

const sortReleaseGroups = <T extends ReleaseGroup>(
  items: T[],
  sortKey: SortKey,
  sortDirection: SortDirection,
): T[] =>
  [...items].sort((a, b) => {
    let diff;
    if (sortKey === "popularity") {
      diff = getReleaseMetric(a).sortValue - getReleaseMetric(b).sortValue;
    } else if (sortKey === "name") {
      diff = String(a.title || "").localeCompare(String(b.title || ""));
    } else {
      diff = String(a["first-release-date"] || "").localeCompare(
        String(b["first-release-date"] || ""),
      );
    }
    if (diff !== 0) return sortDirection === "asc" ? diff : -diff;
    return String(a.title || "").localeCompare(String(b.title || ""));
  });

function resolveSelectedReleaseTab({
  isAppearsOn,
  requestedTab,
  otherReleasesParam,
  defaultTab,
}: {
  isAppearsOn: boolean;
  requestedTab: string | undefined;
  otherReleasesParam: string | null;
  defaultTab: string;
}) {
  if (isAppearsOn) {
    return requestedTab === "archive" ? "all" : (requestedTab ?? "all");
  }
  if (otherReleasesParam === "1") return "archive";
  return requestedTab ?? defaultTab;
}

function formatReleaseListDocumentTitle(artistDisplayName: string, isAppearsOn: boolean) {
  if (!artistDisplayName) return "";
  return isAppearsOn ? `Featuring ${artistDisplayName}` : `${artistDisplayName}'s Releases`;
}

function nextSortDirection(
  sortKey: SortKey,
  sortDirection: SortDirection,
  option: (typeof sortOptions)[number],
): SortDirection {
  if (sortKey !== option.value) return option.defaultDirection;
  return sortDirection === "asc" ? "desc" : "asc";
}

function ReleaseListToolbar({
  toolbarRef,
  noun,
  sortKey,
  sortDirection,
  sortMenuOpen,
  onToggleSortMenu,
  onSelectSortOption,
  searchTerm,
  searchLabel,
  archiveTab,
  onSearchChange,
  viewMode,
  onViewModeChange,
}: {
  toolbarRef: React.RefObject<HTMLDivElement | null>;
  noun: string;
  sortKey: SortKey;
  sortDirection: SortDirection;
  sortMenuOpen: boolean;
  onToggleSortMenu: () => void;
  onSelectSortOption: (option: (typeof sortOptions)[number]) => void;
  searchTerm: string;
  searchLabel: string;
  archiveTab: boolean;
  onSearchChange: (value: string | null) => void;
  viewMode: ReleaseListViewMode;
  onViewModeChange: (mode: ReleaseListViewMode) => void;
}) {
  const selectedSort = sortOptions.find((option) => option.value === sortKey) || sortOptions[0];
  const SortDirectionIcon = sortDirection === "asc" ? ArrowUp : ArrowDown;
  return (
    <div ref={toolbarRef} className="library-page__toolbar global-search">
      <div className="global-search__box">
        <div className="global-search__scope-wrap">
          <button
            type="button"
            onClick={onToggleSortMenu}
            className={`global-search__scope-button library-page__sort-button${sortMenuOpen ? " is-open" : ""}`}
            aria-haspopup="listbox"
            aria-expanded={sortMenuOpen}
            aria-controls="artist-release-sort-menu"
            aria-label={`Sort ${noun}s`}
          >
            <span className="library-page__sort-label">{selectedSort.label}</span>
            <SortDirectionIcon className="artist-icon-xs library-page__sort-direction" />
            <ChevronDown
              className={`artist-icon-sm${sortMenuOpen ? " artist-chevron--open" : ""}`}
            />
          </button>

          {sortMenuOpen && (
            <div
              id="artist-release-sort-menu"
              className="artist-options-menu library-page__sort-menu"
              role="listbox"
              aria-label={`${noun} sort options`}
            >
              {sortOptions.map((option) => {
                const active = sortKey === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => onSelectSortOption(option)}
                    className={`artist-menu-item${active ? " is-active" : ""}`}
                    role="option"
                    aria-selected={active}
                  >
                    <span>{option.label}</span>
                    <span>{active && <SortDirectionIcon className="artist-icon-xs" />}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="global-search__divider" />

        <div className="global-search__input-wrap">
          <Search className="global-search__icon" />
          <input
            type="text"
            value={searchTerm}
            maxLength={archiveTab ? 120 : undefined}
            onChange={(event) => onSearchChange(event.target.value || null)}
            placeholder=""
            className="global-search__input"
            autoComplete="off"
            aria-label={searchLabel}
          />
          {!searchTerm && <div className="global-search__placeholder">{searchLabel}...</div>}
        </div>
      </div>

      <div className="library-page__view-controls">
        <TooltipButton
          type="button"
          onClick={() => onViewModeChange(viewMode === "grid" ? "list" : "grid")}
          className="btn btn-icon-square library-page__view-toggle"
          aria-label={viewMode === "grid" ? "Switch to list view" : "Switch to grid view"}
          title={viewMode === "grid" ? "List view" : "Grid view"}
        >
          {viewMode === "grid" ? (
            <List className="artist-icon-sm" />
          ) : (
            <LayoutGrid className="artist-icon-sm" />
          )}
        </TooltipButton>
      </div>
    </div>
  );
}

function ReleaseListFilters({
  selectedTab,
  defaultTab,
  isAppearsOn,
  hasArchive,
  libraryCount,
  showOtherReleases,
  activeTabRef,
  onUpdateFilters,
}: {
  selectedTab: string;
  defaultTab: string;
  isAppearsOn: boolean;
  hasArchive: boolean | undefined;
  libraryCount: number;
  showOtherReleases: boolean;
  activeTabRef: React.RefObject<HTMLButtonElement | null>;
  onUpdateFilters: (changes: Record<string, string | null>) => void;
}) {
  return (
    <div className="artist-release-page__filters">
      <div className="artist-tabs">
        {releaseTabs.map((tab) => {
          const active = selectedTab === tab.value;
          if (tab.value === "archive" && (isAppearsOn || (!active && !hasArchive))) return null;
          if (tab.value === "library" && (isAppearsOn || (!active && libraryCount === 0))) {
            return null;
          }
          return (
            <button
              key={tab.value}
              ref={active ? activeTabRef : undefined}
              type="button"
              onClick={() =>
                onUpdateFilters({
                  tab: tab.value === "all" && defaultTab === "all" ? null : tab.value,
                  ...(!isAppearsOn && { other: null }),
                })
              }
              className={`artist-tab${active ? " is-active" : ""}`}
              aria-pressed={active}
            >
              {tab.label}
              {tab.value === "library" && <span className="artist-tab__count">{libraryCount}</span>}
            </button>
          );
        })}
      </div>
      {isAppearsOn ? (
        <div className="artist-release-page__other-toggle">
          <span>Live, remixes, and more</span>
          <PillToggle
            checked={showOtherReleases}
            onChange={(event) => onUpdateFilters({ other: event.target.checked ? "1" : "0" })}
            aria-label="Show live albums, remixes, and other releases"
          />
        </div>
      ) : null}
    </div>
  );
}

function ReleaseListCountBar({
  awaitingReleases,
  total,
  noun,
  loadingList,
  isAppearsOn,
}: {
  awaitingReleases: boolean;
  total: number;
  noun: string;
  loadingList: boolean;
  isAppearsOn: boolean;
}) {
  return (
    <div className="artist-count">
      {awaitingReleases ? (
        <SkeletonText width="5em" />
      ) : (
        <>
          {total.toLocaleString()} {noun}
          {total === 1 ? "" : "s"}
          {loadingList ? (
            <span className="artist-count__loading" role="status">
              <DotLoader size="xs" label={null} />
              {isAppearsOn ? "Loading appearances" : "Loading releases"}
            </span>
          ) : null}
        </>
      )}
    </div>
  );
}

function ReleaseListGrid({
  awaitingReleases,
  archiveTab,
  loadingList,
  total,
  isAppearsOn,
  viewMode,
  searchTerm,
  renderedReleaseGroups,
  artistCoverImage,
  canAddAlbum,
  library,
  isAlbumDownloading,
  albumArtist,
}: {
  awaitingReleases: boolean;
  archiveTab: boolean;
  loadingList: boolean;
  total: number;
  isAppearsOn: boolean;
  viewMode: ReleaseListViewMode;
  searchTerm: string;
  renderedReleaseGroups: LibraryReleaseGroup[];
  artistCoverImage: string | null | undefined;
  canAddAlbum: boolean;
  library: ReturnType<typeof useArtistDetailsLibrary>;
  isAlbumDownloading: (id: string) => boolean;
  albumArtist: { id?: string; name: string };
}) {
  const playbackFor = useCatalogPlayback();
  if (awaitingReleases && viewMode === "grid") {
    return (
      <SkeletonStatus label={isAppearsOn ? "Loading appearances" : "Loading releases"}>
        <div className="catalog-grid artist-albums-grid">
          {Array.from({ length: 14 }, (_, index) => (
            <SkeletonMusicCard kind="album" key={index} index={index} />
          ))}
        </div>
      </SkeletonStatus>
    );
  }
  if (archiveTab && !loadingList && total === 0) {
    return (
      <StatePanel
        title={searchTerm.trim() ? "No matching releases" : "No live releases or extras"}
      />
    );
  }
  return (
    <div
      className={viewMode === "grid" ? "catalog-grid artist-albums-grid" : "artist-release-list"}
    >
      {renderedReleaseGroups.map((releaseGroup) => (
        <ArtistReleaseCard
          key={releaseGroup.id}
          releaseGroup={releaseGroup}
          artist={albumArtist}
          row={viewMode === "list"}
          playbackFor={playbackFor}
          fallbackCoverUrl={artistCoverImage}
          credit={isAppearsOn ? releaseGroup["artist-credit"]?.[0]?.name : null}
          type={getReleaseTypeLabel(releaseGroup)}
          status={library.getAlbumStatus(releaseGroup.id)}
          busy={library.requestingAlbum === releaseGroup.id || isAlbumDownloading(releaseGroup.id)}
          onDownload={
            canAddAlbum
              ? () => library.handleRequestAlbum(releaseGroup.id, releaseGroup.title ?? "")
              : null
          }
          metric={getReleaseMetric(releaseGroup)}
        />
      ))}
    </div>
  );
}

function ReleaseListBody({
  archiveTab,
  archiveError,
  onRetryArchive,
  awaitingReleases,
  total,
  noun,
  loadingList,
  isAppearsOn,
  viewMode,
  searchTerm,
  renderedReleaseGroups,
  artistCoverImage,
  canAddAlbum,
  library,
  isAlbumDownloading,
  albumArtist,
  needsMoreAppearances,
  loadingMoreAppearances,
  page,
  pageCount,
  pageOptions,
  hasMoreAppearances,
  onChangePage,
  onChangePageSize,
}: {
  archiveTab: boolean;
  archiveError: boolean;
  onRetryArchive: () => void;
  awaitingReleases: boolean;
  total: number;
  noun: string;
  loadingList: boolean;
  isAppearsOn: boolean;
  viewMode: ReleaseListViewMode;
  searchTerm: string;
  renderedReleaseGroups: LibraryReleaseGroup[];
  artistCoverImage: string | null | undefined;
  canAddAlbum: boolean;
  library: ReturnType<typeof useArtistDetailsLibrary>;
  isAlbumDownloading: (id: string) => boolean;
  albumArtist: { id?: string; name: string };
  needsMoreAppearances: boolean;
  loadingMoreAppearances: boolean;
  page: number;
  pageCount: number;
  pageOptions: ReturnType<typeof releasePageOptions>;
  hasMoreAppearances: boolean;
  onChangePage: (next: number) => void;
  onChangePageSize: (size: number) => void;
}) {
  if (archiveTab && archiveError) {
    return (
      <StatePanel
        role="alert"
        icon={<AlertCircle />}
        title="Couldn't load live releases and extras"
        onRetry={onRetryArchive}
      />
    );
  }

  return (
    <>
      <ReleaseListCountBar
        awaitingReleases={awaitingReleases}
        total={total}
        noun={noun}
        loadingList={loadingList}
        isAppearsOn={isAppearsOn}
      />
      <ReleaseListGrid
        awaitingReleases={awaitingReleases}
        archiveTab={archiveTab}
        loadingList={loadingList}
        total={total}
        isAppearsOn={isAppearsOn}
        viewMode={viewMode}
        searchTerm={searchTerm}
        renderedReleaseGroups={renderedReleaseGroups}
        artistCoverImage={artistCoverImage}
        canAddAlbum={canAddAlbum}
        library={library}
        isAlbumDownloading={isAlbumDownloading}
        albumArtist={albumArtist}
      />
      {needsMoreAppearances || loadingMoreAppearances ? (
        <div className="artist-loading">
          <DotLoader size="sm" label="Loading appearances" />
        </div>
      ) : (
        <Pagination
          page={page}
          pageCount={pageCount}
          hasMore={hasMoreAppearances}
          label={`${isAppearsOn ? "Appearance" : "Release"} pages`}
          onChange={onChangePage}
          numbered={
            hasMoreAppearances || total > pageOptions.pageSizes[0]
              ? {
                  total: hasMoreAppearances ? null : total,
                  ...pageOptions,
                  onPageSize: onChangePageSize,
                }
              : undefined
          }
        />
      )}
    </>
  );
}

function useReleaseListQueryParams(state: unknown) {
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get("tab");
  const requestedTab = releaseTabs.find((tab) => tab.value === tabParam)?.value;
  const otherReleasesParam = searchParams.get("other");
  const searchTerm = searchParams.get("q") ?? "";
  const sortParam = searchParams.get("sort");
  const sortOption = sortOptions.find((option) => option.value === sortParam) ?? sortOptions[0];
  const sortKey: SortKey = sortOption.value;
  const requestedSize = Number(searchParams.get("size"));
  const directionParam = searchParams.get("dir");
  const sortDirection: SortDirection =
    directionParam === "asc" || directionParam === "desc"
      ? directionParam
      : sortOption.defaultDirection;

  const updateFilters = (changes: Record<string, string | null>) =>
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("page");
        for (const [key, value] of Object.entries(changes)) {
          if (value) next.set(key, value);
          else next.delete(key);
        }
        return next;
      },
      { replace: true, state, flushSync: true },
    );

  return {
    requestedTab,
    otherReleasesParam,
    searchTerm,
    sortKey,
    sortDirection,
    requestedSize,
    updateFilters,
  };
}

function useArtistArchiveTabQuery({
  archiveTab,
  artistId,
  loadingReleases,
  searchTerm,
  pageIndex,
  pageSize,
  sortKey,
  sortDirection,
}: {
  archiveTab: boolean;
  artistId: string | undefined;
  loadingReleases: boolean;
  searchTerm: string;
  pageIndex: number;
  pageSize: number;
  sortKey: SortKey;
  sortDirection: SortDirection;
}) {
  const archiveSearch = searchTerm.trim().slice(0, 120);
  const debouncedArchiveSearch = useDebouncedValue(archiveTab ? archiveSearch : "", 250);
  const archiveSearchReady = debouncedArchiveSearch === archiveSearch;
  const archive = useQuery({
    ...artistArchiveQueryOptions(artistId ?? "", {
      q: debouncedArchiveSearch,
      page: pageIndex,
      size: pageSize,
      sort: sortKey,
      dir: sortDirection,
    }),
    enabled: archiveTab && Boolean(artistId) && !loadingReleases && archiveSearchReady,
  });
  return {
    archive,
    archiveData: archiveSearchReady ? archive.data : undefined,
    archiveError: archiveSearchReady && archive.isError,
  };
}

function useSortMenuDismiss(
  sortMenuOpen: boolean,
  toolbarRef: React.RefObject<HTMLDivElement | null>,
  setSortMenuOpen: (open: boolean) => void,
) {
  useEffect(() => {
    if (!sortMenuOpen) return undefined;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (toolbarRef.current?.contains(target)) return;
      setSortMenuOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSortMenuOpen(false);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [setSortMenuOpen, sortMenuOpen, toolbarRef]);
}

function filterAndSortReleaseGroups({
  archiveTab,
  libraryTab,
  isAppearsOn,
  libraryReleaseGroups,
  releaseGroups,
  selectedTab,
  showOtherReleases,
  searchTerm,
  sortKey,
  sortDirection,
}: {
  archiveTab: boolean;
  libraryTab: boolean;
  isAppearsOn: boolean;
  libraryReleaseGroups: LibraryReleaseGroup[];
  releaseGroups: LibraryReleaseGroup[];
  selectedTab: string;
  showOtherReleases: boolean;
  searchTerm: string;
  sortKey: SortKey;
  sortDirection: SortDirection;
}) {
  if (archiveTab) return [];
  const source = libraryTab ? libraryReleaseGroups : releaseGroups;
  const filtered = source.filter((releaseGroup) => {
    if (!matchesReleaseGroupSearch(releaseGroup, searchTerm)) return false;
    if (libraryTab) return true;
    return isAppearsOn
      ? matchesReleaseGroupTab(releaseGroup, selectedTab, showOtherReleases)
      : matchesDiscographyTab(releaseGroup, selectedTab);
  });
  return sortReleaseGroups<LibraryReleaseGroup>(filtered, sortKey, sortDirection);
}

function useAppearancesPagination({
  isAppearsOn,
  appearsOn,
  loadingList,
  libraryTab,
  loadingLibrary,
  archiveTab,
  archiveLoaded,
  filteredCount,
  pageIndex,
  pageSize,
  pageCount,
  releaseGroupCount,
  setPageIndex,
}: {
  isAppearsOn: boolean;
  appearsOn: ReturnType<typeof useArtistDetails>["appearsOn"];
  loadingList: boolean;
  libraryTab: boolean;
  loadingLibrary: boolean;
  archiveTab: boolean;
  archiveLoaded: boolean;
  filteredCount: number;
  pageIndex: number;
  pageSize: number;
  pageCount: number;
  releaseGroupCount: number;
  setPageIndex: (page: number) => void;
}) {
  const fetchingAppearancesRef = useRef(false);
  const hasMoreAppearances = isAppearsOn && appearsOn.hasNextPage;
  const loadingMoreAppearances = appearsOn.isFetchingNextPage;
  const listSettled = !loadingList && !(libraryTab && loadingLibrary);
  const needsMoreAppearances = [
    hasMoreAppearances,
    !appearsOn.isFetchNextPageError,
    filteredCount < pageIndex * pageSize,
  ].every(Boolean);
  const clampReady = [
    listSettled,
    !archiveTab || archiveLoaded,
    !needsMoreAppearances,
    !loadingMoreAppearances,
  ].every(Boolean);
  useClampPage(pageIndex, clampReady ? Math.max(pageCount, 1) : undefined, setPageIndex);

  const { fetchNextPage } = appearsOn;
  const fetchMoreAppearances = useCallback(async () => {
    if (fetchingAppearancesRef.current) return false;
    fetchingAppearancesRef.current = true;
    try {
      await fetchNextPage({ throwOnError: true });
      return true;
    } catch {
      return false;
    } finally {
      fetchingAppearancesRef.current = false;
    }
  }, [fetchNextPage]);

  useEffect(() => {
    if (!listSettled || !needsMoreAppearances || loadingMoreAppearances) return;
    void fetchMoreAppearances();
  }, [
    fetchMoreAppearances,
    listSettled,
    loadingMoreAppearances,
    needsMoreAppearances,
    releaseGroupCount,
  ]);

  const changePage = async (next: number) => {
    if (hasMoreAppearances && filteredCount < next * pageSize) {
      const loaded = await fetchMoreAppearances();
      if (!loaded || filteredCount < pageIndex * pageSize) return;
    }
    setPageIndex(next);
  };

  return { hasMoreAppearances, loadingMoreAppearances, needsMoreAppearances, changePage };
}

function resolveDefaultReleaseTab(
  isAppearsOn: boolean,
  artist: ReturnType<typeof useArtistDetails>["artist"],
) {
  if (!isAppearsOn && artist?.hasArchive && !artist["release-groups"]?.length) {
    return "archive";
  }
  return "all";
}

function resolveReleasePageMetrics({
  archiveTab,
  archiveData,
  filteredReleaseGroups,
  pageIndex,
  pageSize,
}: {
  archiveTab: boolean;
  archiveData: { total: number; pageCount: number; items: LibraryReleaseGroup[] } | undefined;
  filteredReleaseGroups: LibraryReleaseGroup[];
  pageIndex: number;
  pageSize: number;
}) {
  if (archiveTab) {
    return {
      total: archiveData?.total ?? 0,
      pageCount: archiveData?.pageCount ?? 0,
      renderedReleaseGroups: archiveData?.items ?? [],
    };
  }
  const total = filteredReleaseGroups.length;
  return {
    total,
    pageCount: Math.ceil(total / pageSize),
    renderedReleaseGroups: filteredReleaseGroups.slice(
      (pageIndex - 1) * pageSize,
      pageIndex * pageSize,
    ),
  };
}

function useReleaseListData({
  isAppearsOn,
  artist,
  loadingReleases,
  loadingAppearsOn,
  loadingLibrary,
  appearsOn,
  libraryReleaseGroups,
  requestedTab,
  otherReleasesParam,
  searchTerm,
  sortKey,
  sortDirection,
  pageIndex,
  requestedSize,
  setPageIndex,
}: {
  isAppearsOn: boolean;
  artist: ReturnType<typeof useArtistDetails>["artist"];
  loadingReleases: boolean;
  loadingAppearsOn: boolean;
  loadingLibrary: boolean;
  appearsOn: ReturnType<typeof useArtistDetails>["appearsOn"];
  libraryReleaseGroups: LibraryReleaseGroup[];
  requestedTab: string | undefined;
  otherReleasesParam: string | null;
  searchTerm: string;
  sortKey: SortKey;
  sortDirection: SortDirection;
  pageIndex: number;
  requestedSize: number;
  setPageIndex: (page: number) => void;
}) {
  const hasArchive = artist?.hasArchive;
  const defaultTab = resolveDefaultReleaseTab(isAppearsOn, artist);
  const selectedTab = resolveSelectedReleaseTab({
    isAppearsOn,
    requestedTab,
    otherReleasesParam,
    defaultTab,
  });
  const archiveTab = selectedTab === "archive";
  const { hasFeature } = useAuth();
  const pageOptions = releasePageOptions(
    requestedSize,
    !archiveTab || hasFeature("artistArchivePageSize"),
  );
  const { pageSize } = pageOptions;
  const { archive, archiveData, archiveError } = useArtistArchiveTabQuery({
    archiveTab,
    artistId: artist?.id,
    loadingReleases,
    searchTerm,
    pageIndex,
    pageSize,
    sortKey,
    sortDirection,
  });
  const archiveLoading = archiveTab && !archiveData && !archiveError;
  const loadingList = isAppearsOn ? loadingAppearsOn : loadingReleases || archiveLoading;
  const releaseGroups = useMemo(
    () => artist?.[isAppearsOn ? "appears-on-release-groups" : "release-groups"] ?? [],
    [artist, isAppearsOn],
  );
  const libraryTab = !isAppearsOn && selectedTab === "library";
  const showOtherReleases = otherReleasesParam !== "0";
  const filteredReleaseGroups = useMemo(
    () =>
      filterAndSortReleaseGroups({
        archiveTab,
        libraryTab,
        isAppearsOn,
        libraryReleaseGroups,
        releaseGroups,
        selectedTab,
        showOtherReleases,
        searchTerm,
        sortKey,
        sortDirection,
      }),
    [
      libraryReleaseGroups,
      archiveTab,
      isAppearsOn,
      libraryTab,
      releaseGroups,
      searchTerm,
      selectedTab,
      showOtherReleases,
      sortDirection,
      sortKey,
    ],
  );
  const { total, pageCount, renderedReleaseGroups } = resolveReleasePageMetrics({
    archiveTab,
    archiveData,
    filteredReleaseGroups,
    pageIndex,
    pageSize,
  });
  const pagination = useAppearancesPagination({
    isAppearsOn,
    appearsOn,
    loadingList,
    libraryTab,
    loadingLibrary,
    archiveTab,
    archiveLoaded: Boolean(archiveData),
    filteredCount: filteredReleaseGroups.length,
    pageIndex,
    pageSize,
    pageCount,
    releaseGroupCount: releaseGroups.length,
    setPageIndex,
  });

  return {
    hasArchive,
    defaultTab,
    selectedTab,
    archiveTab,
    archive,
    archiveData,
    archiveError,
    loadingList,
    showOtherReleases,
    total,
    pageCount,
    pageOptions,
    renderedReleaseGroups,
    ...pagination,
  };
}

function releaseListCopy(isAppearsOn: boolean) {
  return {
    noun: isAppearsOn ? "appearance" : "release",
    searchLabel: isAppearsOn ? "Search appearances" : "Search releases",
  };
}

function resolveReleaseListPage(
  archiveTab: boolean,
  archivePage: number | undefined,
  pageIndex: number,
) {
  return archiveTab ? (archivePage ?? pageIndex) : pageIndex;
}

function ArtistReleaseListPage(rawProps: { mode?: string }) {
  const isAppearsOn = rawProps.mode === "appearsOn";
  const { mbid } = useParams();
  const { state, artistName: rawArtistName, inLibrary } = useArtistRouteState();
  const artistNameFromNav = rawArtistName ?? "";
  const { showSuccess, showError, showInfo } = useToast();
  const { isAlbumDownloading } = useActiveDownloads();
  const { hasPermission } = useAuth();
  const {
    requestedTab,
    otherReleasesParam,
    searchTerm,
    sortKey,
    sortDirection,
    requestedSize,
    updateFilters,
  } = useReleaseListQueryParams(state);
  const [viewMode, setViewMode] = useState(() => readReleaseListViewMode());
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const [pageIndex, setPageIndex] = usePageParam();
  const toolbarRef = useRef<HTMLDivElement>(null);
  const activeTabRef = useRef<HTMLButtonElement>(null);
  const canAddAlbum = hasPermission("addAlbum");

  const details = useArtistDetails(mbid, artistNameFromNav, { inLibrary });
  const {
    artist,
    error,
    loadingReleases,
    loadingAppearsOn,
    loadingLibrary,
    coverImages,
    appearsOn,
  } = details;
  const library = useArtistDetailsLibrary({ ...details, showSuccess, showError, showInfo });
  const listData = useReleaseListData({
    isAppearsOn,
    artist,
    loadingReleases,
    loadingAppearsOn,
    loadingLibrary,
    appearsOn,
    libraryReleaseGroups: library.libraryReleaseGroups,
    requestedTab,
    otherReleasesParam,
    searchTerm,
    sortKey,
    sortDirection,
    pageIndex,
    requestedSize,
    setPageIndex,
  });

  const artistId = artist?.id;
  useEffect(() => {
    activeTabRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [artistId, listData.selectedTab]);
  useSortMenuDismiss(sortMenuOpen, toolbarRef, setSortMenuOpen);

  const artistCoverImage = getCoverImage(coverImages);
  const artistDisplayName = artist?.name || artistNameFromNav;
  useDocumentTitle(formatReleaseListDocumentTitle(artistDisplayName, isAppearsOn));

  const handleViewModeChange = (next: ReleaseListViewMode) => {
    setViewMode(next);
    writeReleaseListViewMode(next);
  };

  const currentPage = resolveReleaseListPage(
    listData.archiveTab,
    listData.archiveData?.page,
    pageIndex,
  );

  const handlePageSizeChange = (size: number) => {
    const { pageSize, pageSizes } = listData.pageOptions;
    const { size: nextSize, page } = pageSizeParams(currentPage, pageSize, size, pageSizes[0]);
    updateFilters({
      size: nextSize ? String(nextSize) : null,
      page: page ? String(page) : null,
    });
  };

  const handleSortOptionClick = (option: (typeof sortOptions)[number]) => {
    updateFilters({
      sort: option.value,
      dir: nextSortDirection(sortKey, sortDirection, option),
    });
    setSortMenuOpen(false);
  };

  if (error || !artist) {
    return (
      <StatePanel
        role="alert"
        icon={<AlertCircle />}
        title={error ? "Couldn't load this artist" : "Artist not found"}
        message={error}
      />
    );
  }

  const { noun, searchLabel } = releaseListCopy(isAppearsOn);
  const awaitingReleases = listData.loadingList && listData.renderedReleaseGroups.length === 0;

  return (
    <div className="artist-details-page">
      <div className="artist-page-header">
        <div>
          <Link
            to={`/artist/${artist.id}`}
            state={{ artistName: artist.name, inLibrary: details.existsInLibrary }}
            className="artist-title-link"
          >
            <span>{artist.name}</span>
            <CornerUpLeft className="artist-icon-lg" />
          </Link>
        </div>
      </div>

      <div className="artist-release-page__controls artist-page-header">
        <ReleaseListToolbar
          toolbarRef={toolbarRef}
          noun={noun}
          sortKey={sortKey}
          sortDirection={sortDirection}
          sortMenuOpen={sortMenuOpen}
          onToggleSortMenu={() => setSortMenuOpen((open) => !open)}
          onSelectSortOption={handleSortOptionClick}
          searchTerm={searchTerm}
          searchLabel={searchLabel}
          archiveTab={listData.archiveTab}
          onSearchChange={(q) => updateFilters({ q })}
          viewMode={viewMode}
          onViewModeChange={handleViewModeChange}
        />

        <ReleaseListFilters
          selectedTab={listData.selectedTab}
          defaultTab={listData.defaultTab}
          isAppearsOn={isAppearsOn}
          hasArchive={listData.hasArchive}
          libraryCount={library.libraryReleaseGroups.length}
          showOtherReleases={listData.showOtherReleases}
          activeTabRef={activeTabRef}
          onUpdateFilters={updateFilters}
        />
      </div>

      <ReleaseListBody
        archiveTab={listData.archiveTab}
        archiveError={listData.archiveError}
        onRetryArchive={() => void listData.archive.refetch()}
        awaitingReleases={awaitingReleases}
        total={listData.total}
        noun={noun}
        loadingList={listData.loadingList}
        isAppearsOn={isAppearsOn}
        viewMode={viewMode}
        searchTerm={searchTerm}
        renderedReleaseGroups={listData.renderedReleaseGroups}
        artistCoverImage={artistCoverImage}
        canAddAlbum={canAddAlbum}
        library={library}
        isAlbumDownloading={isAlbumDownloading}
        albumArtist={{ id: mbid, name: artistDisplayName }}
        needsMoreAppearances={listData.needsMoreAppearances}
        loadingMoreAppearances={listData.loadingMoreAppearances}
        page={currentPage}
        pageCount={listData.pageCount}
        pageOptions={listData.pageOptions}
        hasMoreAppearances={listData.hasMoreAppearances}
        onChangePage={(next) => void listData.changePage(next)}
        onChangePageSize={handlePageSizeChange}
      />
    </div>
  );
}

export default ArtistReleaseListPage;
