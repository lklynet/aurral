import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams, useSearchParams } from "react-router";
import { DotLoader } from "../../components/DotLoader";
import { SkeletonReleaseCard, SkeletonStatus, SkeletonText } from "../../components/Skeletons";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  CornerUpLeft,
  LayoutGrid,
  List,
  Music,
  Search,
  AlertCircle,
} from "../../components/icons";
import { useActiveDownloads } from "../../hooks/useActiveDownloads";
import PillToggle from "../../components/PillToggle";
import { ArtistReleaseCard, ReleaseMeta } from "./components/ArtistReleaseCard";
import { ReleaseMetric } from "./components/ReleaseMetric";
import ReleaseStatusCheck from "./components/ReleaseStatusCheck";
import AddActionButton from "../../components/AddActionButton";
import ReleaseWaitBadge from "../../components/ReleaseWaitBadge";
import { ReleaseCoverImage } from "../../components/ReleaseCoverImage";
import { OptionalLink } from "../../components/RouteLink";
import Tooltip from "../../components/Tooltip";
import { getAlbumAddAction } from "../../utils/albumAddAction";
import { useDebouncedValue } from "../../hooks/useDebouncedValue";
import { useAuth } from "../../contexts/AuthContext";
import { useToast } from "../../contexts/ToastContext";
import { useDocumentTitle } from "../../hooks/useDocumentTitle";
import { useArtistDetails } from "./hooks/useArtistDetails";
import { useArtistRouteState } from "./hooks/useArtistRouteState.ts";
import { useArtistDetailsLibrary } from "./hooks/useArtistDetailsLibrary";
import { getReleaseGroupLink } from "../../utils/searchNavigation";
import { artistArchiveQueryOptions } from "../../utils/api/endpoints/artists.ts";
import {
  getCoverImage,
  getReleaseGroupCoverUrl,
  getReleaseMetric,
  getReleaseTypeLabel,
  readReleaseListViewMode,
  writeReleaseListViewMode,
} from "./utils";
import {
  matchesDiscographyTab,
  matchesReleaseGroupSearch,
  matchesReleaseGroupTab,
} from "./releaseFilters.ts";
import type { LibraryReleaseGroup, ReleaseGroup, ReleaseListViewMode } from "./utils";
import { albumPath } from "../../../../lib/albumPath.ts";
import TooltipButton from "../../components/TooltipButton";
import StatePanel from "../../components/StatePanel";
import Pagination from "../../components/Pagination";
import { useClampPage, usePageParam } from "../../hooks/usePageParam.ts";
import "./ArtistDetailsPage.css";

const RELEASE_PAGE_SIZE = 24;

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

type ReleaseItemLink = ReturnType<typeof getReleaseGroupLink> | { to: string };

function ReleaseListRowStatus({
  status,
  releaseDate,
  canAddAlbum,
  albumBusy,
  onDownload,
}: {
  status: ReturnType<ReturnType<typeof useArtistDetailsLibrary>["getAlbumStatus"]>;
  releaseDate?: string | null;
  canAddAlbum: boolean;
  albumBusy: boolean;
  onDownload: () => void;
}) {
  if (status?.status === "available" || status?.status === "added") {
    return <ReleaseStatusCheck partial={status.partial} />;
  }
  if (status?.status === "waiting") {
    return <ReleaseWaitBadge releaseDate={releaseDate} />;
  }
  if (!canAddAlbum) return null;
  return (
    <div>
      <AddActionButton
        {...getAlbumAddAction({ releaseDate })}
        onAdd={onDownload}
        isLoading={albumBusy}
        loadingLabel="Downloading"
        disabled={albumBusy}
      />
    </div>
  );
}

function ReleaseListItem({
  releaseGroup,
  viewMode,
  isAppearsOn,
  artistCoverImage,
  canAddAlbum,
  library,
  isAlbumDownloading,
  releaseLink,
}: {
  releaseGroup: LibraryReleaseGroup;
  viewMode: ReleaseListViewMode;
  isAppearsOn: boolean;
  artistCoverImage: string | null | undefined;
  canAddAlbum: boolean;
  library: ReturnType<typeof useArtistDetailsLibrary>;
  isAlbumDownloading: (id: string) => boolean;
  releaseLink: (releaseGroup: LibraryReleaseGroup, coverUrl: string) => ReleaseItemLink;
}) {
  const status = library.getAlbumStatus(releaseGroup.id);
  const metric = getReleaseMetric(releaseGroup);
  const cover = getReleaseGroupCoverUrl(releaseGroup);
  const albumBusy =
    library.requestingAlbum === releaseGroup.id || isAlbumDownloading(releaseGroup.id);
  const releaseTypeLabel = getReleaseTypeLabel(releaseGroup);
  const artistCredit = isAppearsOn ? releaseGroup["artist-credit"]?.[0]?.name || "" : "";
  const link = releaseLink(releaseGroup, cover || artistCoverImage || "");
  const onDownload = () => library.handleRequestAlbum(releaseGroup.id, releaseGroup.title ?? "");

  if (viewMode === "list") {
    return (
      <div className="artist-release-list-item">
        <div className="artist-media-cell artist-list-cover">
          <ReleaseCoverImage
            src={cover}
            fallback={artistCoverImage}
            alt=""
            loading="lazy"
            placeholder={
              <div className="artist-media-placeholder">
                <Music className="artist-icon-md" />
              </div>
            }
          />
        </div>
        <OptionalLink link={link} className="artist-min-0 card-link">
          <h2 className="artist-release-card__title artist-truncate">{releaseGroup.title}</h2>
          <p className="artist-release-card__meta artist-truncate">
            <ReleaseMeta
              releaseGroup={releaseGroup}
              credit={artistCredit}
              type={releaseTypeLabel}
            />
          </p>
        </OptionalLink>
        <div className="artist-row-actions">
          {metric.label && (
            <Tooltip content={metric.title}>
              <span className="artist-release-card__metric artist-hidden-mobile">
                <ReleaseMetric metric={metric} />
              </span>
            </Tooltip>
          )}
          <ReleaseListRowStatus
            status={status}
            releaseDate={releaseGroup["first-release-date"]}
            canAddAlbum={canAddAlbum}
            albumBusy={albumBusy}
            onDownload={onDownload}
          />
        </div>
      </div>
    );
  }

  return (
    <ArtistReleaseCard
      releaseGroup={releaseGroup}
      coverUrl={cover}
      fallbackCoverUrl={artistCoverImage}
      link={link}
      credit={artistCredit}
      type={releaseTypeLabel}
      status={status}
      busy={albumBusy}
      onDownload={canAddAlbum ? onDownload : null}
      metric={metric}
      headingLevel="h2"
    />
  );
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
  releaseLink,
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
  releaseLink: (releaseGroup: LibraryReleaseGroup, coverUrl: string) => ReleaseItemLink;
}) {
  if (awaitingReleases && viewMode === "grid") {
    return (
      <SkeletonStatus label={isAppearsOn ? "Loading appearances" : "Loading releases"}>
        <div className="artist-albums-grid">
          {Array.from({ length: 14 }, (_, index) => (
            <SkeletonReleaseCard key={index} index={index} />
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
    <div className={viewMode === "grid" ? "artist-albums-grid" : "artist-release-list"}>
      {renderedReleaseGroups.map((releaseGroup) => (
        <ReleaseListItem
          key={releaseGroup.id}
          releaseGroup={releaseGroup}
          viewMode={viewMode}
          isAppearsOn={isAppearsOn}
          artistCoverImage={artistCoverImage}
          canAddAlbum={canAddAlbum}
          library={library}
          isAlbumDownloading={isAlbumDownloading}
          releaseLink={releaseLink}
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
  releaseLink,
  needsMoreAppearances,
  loadingMoreAppearances,
  page,
  pageCount,
  hasMoreAppearances,
  onChangePage,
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
  releaseLink: (releaseGroup: LibraryReleaseGroup, coverUrl: string) => ReleaseItemLink;
  needsMoreAppearances: boolean;
  loadingMoreAppearances: boolean;
  page: number;
  pageCount: number;
  hasMoreAppearances: boolean;
  onChangePage: (next: number) => void;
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
        releaseLink={releaseLink}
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
    updateFilters,
  };
}

function useArtistArchiveTabQuery({
  archiveTab,
  artistId,
  loadingReleases,
  searchTerm,
  pageIndex,
  sortKey,
  sortDirection,
}: {
  archiveTab: boolean;
  artistId: string | undefined;
  loadingReleases: boolean;
  searchTerm: string;
  pageIndex: number;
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
    filteredCount < pageIndex * RELEASE_PAGE_SIZE,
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
    if (hasMoreAppearances && filteredCount < next * RELEASE_PAGE_SIZE) {
      const loaded = await fetchMoreAppearances();
      if (!loaded || filteredCount < pageIndex * RELEASE_PAGE_SIZE) return;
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
}: {
  archiveTab: boolean;
  archiveData: { total: number; pageCount: number; items: LibraryReleaseGroup[] } | undefined;
  filteredReleaseGroups: LibraryReleaseGroup[];
  pageIndex: number;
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
    pageCount: Math.ceil(total / RELEASE_PAGE_SIZE),
    renderedReleaseGroups: filteredReleaseGroups.slice(
      (pageIndex - 1) * RELEASE_PAGE_SIZE,
      pageIndex * RELEASE_PAGE_SIZE,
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
  const { archive, archiveData, archiveError } = useArtistArchiveTabQuery({
    archiveTab,
    artistId: artist?.id,
    loadingReleases,
    searchTerm,
    pageIndex,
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

function buildArtistReleaseLink(
  releaseGroup: LibraryReleaseGroup,
  coverUrl: string,
  mbid: string | undefined,
  artistDisplayName: string,
): ReleaseItemLink {
  if (releaseGroup.libraryAlbumId) {
    return { to: albumPath(releaseGroup.libraryAlbumId) };
  }
  return getReleaseGroupLink(releaseGroup, {
    artistMbid: mbid,
    artistName: artistDisplayName,
    coverUrl,
  });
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
  const { requestedTab, otherReleasesParam, searchTerm, sortKey, sortDirection, updateFilters } =
    useReleaseListQueryParams(state);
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

  const handleSortOptionClick = (option: (typeof sortOptions)[number]) => {
    updateFilters({
      sort: option.value,
      dir: nextSortDirection(sortKey, sortDirection, option),
    });
    setSortMenuOpen(false);
  };

  const releaseLink = (releaseGroup: LibraryReleaseGroup, coverUrl: string): ReleaseItemLink =>
    buildArtistReleaseLink(releaseGroup, coverUrl, mbid, artistDisplayName);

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
  const currentPage = resolveReleaseListPage(
    listData.archiveTab,
    listData.archiveData?.page,
    pageIndex,
  );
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
        releaseLink={releaseLink}
        needsMoreAppearances={listData.needsMoreAppearances}
        loadingMoreAppearances={listData.loadingMoreAppearances}
        page={currentPage}
        pageCount={listData.pageCount}
        hasMoreAppearances={listData.hasMoreAppearances}
        onChangePage={(next) => void listData.changePage(next)}
      />
    </div>
  );
}

export default ArtistReleaseListPage;
