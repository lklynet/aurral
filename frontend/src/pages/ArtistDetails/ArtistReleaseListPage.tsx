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
      diff = String(a?.title || "").localeCompare(String(b?.title || ""));
    } else {
      diff = String(a["first-release-date"] || "").localeCompare(
        String(b["first-release-date"] || ""),
      );
    }
    if (diff !== 0) return sortDirection === "asc" ? diff : -diff;
    return String(a?.title || "").localeCompare(String(b?.title || ""));
  });

function ArtistReleaseListPage({ mode = "releases" }) {
  const isAppearsOn = mode === "appearsOn";
  const { mbid } = useParams();
  const { state, artistName: artistNameFromNav = "", inLibrary } = useArtistRouteState();
  const { showSuccess, showError, showInfo } = useToast();
  const { isAlbumDownloading } = useActiveDownloads();
  const { hasPermission } = useAuth();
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
  const [viewMode, setViewMode] = useState(() => readReleaseListViewMode());
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const [pageIndex, setPageIndex] = usePageParam();
  const toolbarRef = useRef<HTMLDivElement>(null);
  const activeTabRef = useRef<HTMLButtonElement>(null);
  const fetchingAppearancesRef = useRef(false);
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
  const hasArchive = artist?.hasArchive;
  const defaultTab =
    !isAppearsOn && hasArchive && !artist?.["release-groups"]?.length ? "archive" : "all";
  const selectedTab = isAppearsOn
    ? requestedTab === "archive"
      ? "all"
      : (requestedTab ?? "all")
    : otherReleasesParam === "1"
      ? "archive"
      : (requestedTab ?? defaultTab);
  const artistId = artist?.id;
  useEffect(() => {
    activeTabRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [artistId, selectedTab]);
  const archiveTab = selectedTab === "archive";
  const archiveSearch = searchTerm.trim().slice(0, 120);
  const debouncedArchiveSearch = useDebouncedValue(archiveTab ? archiveSearch : "", 250);
  const archive = useQuery({
    ...artistArchiveQueryOptions(artistId ?? "", {
      q: debouncedArchiveSearch,
      page: pageIndex,
      sort: sortKey,
      dir: sortDirection,
    }),
    enabled:
      archiveTab &&
      Boolean(artistId) &&
      !loadingReleases &&
      debouncedArchiveSearch === archiveSearch,
  });
  const archiveSearchReady = debouncedArchiveSearch === archiveSearch;
  const archiveData = archiveSearchReady ? archive.data : undefined;
  const archiveError = archiveSearchReady && archive.isError;
  const loadingList = isAppearsOn
    ? loadingAppearsOn
    : loadingReleases || (archiveTab && !archiveData && !archiveError);
  const artistCoverImage = getCoverImage(coverImages);

  const artistDisplayName = artist?.name || artistNameFromNav || "";
  useDocumentTitle(
    artistDisplayName
      ? isAppearsOn
        ? `Featuring ${artistDisplayName}`
        : `${artistDisplayName}'s Releases`
      : "",
  );

  const library = useArtistDetailsLibrary({
    ...details,
    showSuccess,
    showError,
    showInfo,
  });

  const releaseGroups = useMemo(
    () => artist?.[isAppearsOn ? "appears-on-release-groups" : "release-groups"] ?? [],
    [artist, isAppearsOn],
  );
  const { libraryReleaseGroups } = library;
  const libraryTab = !isAppearsOn && selectedTab === "library";
  const showOtherReleases = otherReleasesParam !== "0";
  const filteredReleaseGroups = useMemo(
    () =>
      archiveTab
        ? []
        : sortReleaseGroups<LibraryReleaseGroup>(
            (libraryTab ? libraryReleaseGroups : releaseGroups).filter(
              (releaseGroup) =>
                (libraryTab ||
                  (isAppearsOn
                    ? matchesReleaseGroupTab(releaseGroup, selectedTab, showOtherReleases)
                    : matchesDiscographyTab(releaseGroup, selectedTab))) &&
                matchesReleaseGroupSearch(releaseGroup, searchTerm),
            ),
            sortKey,
            sortDirection,
          ),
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
  const total = archiveTab ? (archiveData?.total ?? 0) : filteredReleaseGroups.length;
  const pageCount = archiveTab
    ? (archiveData?.pageCount ?? 0)
    : Math.ceil(total / RELEASE_PAGE_SIZE);
  const renderedReleaseGroups = archiveTab
    ? (archiveData?.items ?? [])
    : filteredReleaseGroups.slice(
        (pageIndex - 1) * RELEASE_PAGE_SIZE,
        pageIndex * RELEASE_PAGE_SIZE,
      );
  const hasMoreAppearances = isAppearsOn && appearsOn.hasNextPage;
  const loadingMoreAppearances = appearsOn.isFetchingNextPage;
  const listSettled = !loadingList && !(libraryTab && loadingLibrary);
  const needsMoreAppearances =
    hasMoreAppearances &&
    !appearsOn.isFetchNextPageError &&
    filteredReleaseGroups.length < pageIndex * RELEASE_PAGE_SIZE;
  useClampPage(
    pageIndex,
    listSettled && (!archiveTab || archiveData) && !needsMoreAppearances && !loadingMoreAppearances
      ? Math.max(pageCount, 1)
      : undefined,
    setPageIndex,
  );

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
    releaseGroups.length,
  ]);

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
  }, [sortMenuOpen]);

  const changePage = async (next: number) => {
    if (hasMoreAppearances && filteredReleaseGroups.length < next * RELEASE_PAGE_SIZE) {
      const loaded = await fetchMoreAppearances();
      if (!loaded || filteredReleaseGroups.length < pageIndex * RELEASE_PAGE_SIZE) return;
    }
    setPageIndex(next);
  };

  const handleViewModeChange = (next: ReleaseListViewMode) => {
    setViewMode(next);
    writeReleaseListViewMode(next);
  };

  const handleSortOptionClick = (option: (typeof sortOptions)[number]) => {
    updateFilters({
      sort: option.value,
      dir:
        sortKey === option.value
          ? sortDirection === "asc"
            ? "desc"
            : "asc"
          : option.defaultDirection,
    });
    setSortMenuOpen(false);
  };

  const releaseLink = (releaseGroup: LibraryReleaseGroup, coverUrl: string) =>
    releaseGroup.libraryAlbumId
      ? { to: albumPath(releaseGroup.libraryAlbumId) }
      : getReleaseGroupLink(releaseGroup, {
          artistMbid: mbid,
          artistName: artistDisplayName,
          coverUrl,
        });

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

  const renderReleaseCard = (releaseGroup: LibraryReleaseGroup) => {
    const status = library.getAlbumStatus(releaseGroup.id);
    const metric = getReleaseMetric(releaseGroup);
    const cover = getReleaseGroupCoverUrl(releaseGroup);
    const isComplete = status?.status === "available" || status?.status === "added";
    const albumBusy =
      library.requestingAlbum === releaseGroup.id || isAlbumDownloading(releaseGroup.id);
    const releaseTypeLabel = getReleaseTypeLabel(releaseGroup);
    const artistCredit = isAppearsOn ? releaseGroup["artist-credit"]?.[0]?.name || "" : "";

    if (viewMode === "list") {
      return (
        <div key={releaseGroup.id} className="artist-release-list-item">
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
          <OptionalLink
            link={releaseLink(releaseGroup, cover || artistCoverImage || "")}
            className="artist-min-0 card-link"
          >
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
            {isComplete ? (
              <ReleaseStatusCheck partial={status?.partial} />
            ) : status?.status === "waiting" ? (
              <ReleaseWaitBadge releaseDate={releaseGroup["first-release-date"]} />
            ) : canAddAlbum ? (
              <div>
                <AddActionButton
                  {...getAlbumAddAction({ releaseDate: releaseGroup["first-release-date"] })}
                  onAdd={() =>
                    library.handleRequestAlbum(releaseGroup.id, releaseGroup.title ?? "")
                  }
                  isLoading={albumBusy}
                  loadingLabel="Downloading"
                  disabled={albumBusy}
                />
              </div>
            ) : null}
          </div>
        </div>
      );
    }

    return (
      <ArtistReleaseCard
        key={releaseGroup.id}
        releaseGroup={releaseGroup}
        coverUrl={cover}
        fallbackCoverUrl={artistCoverImage}
        link={releaseLink(releaseGroup, cover || artistCoverImage || "")}
        credit={artistCredit}
        type={releaseTypeLabel}
        status={status}
        busy={albumBusy}
        onDownload={
          canAddAlbum
            ? () => library.handleRequestAlbum(releaseGroup.id, releaseGroup.title ?? "")
            : null
        }
        metric={metric}
        headingLevel="h2"
      />
    );
  };

  const noun = isAppearsOn ? "appearance" : "release";
  const awaitingReleases = loadingList && renderedReleaseGroups.length === 0;
  const selectedSort = sortOptions.find((option) => option.value === sortKey) || sortOptions[0];
  const SortDirectionIcon = sortDirection === "asc" ? ArrowUp : ArrowDown;
  const searchLabel = isAppearsOn ? "Search appearances" : "Search releases";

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
        <div ref={toolbarRef} className="library-page__toolbar global-search">
          <div className="global-search__box">
            <div className="global-search__scope-wrap">
              <button
                type="button"
                onClick={() => setSortMenuOpen((open) => !open)}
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
                        onClick={() => handleSortOptionClick(option)}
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
                onChange={(event) => updateFilters({ q: event.target.value || null })}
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
              onClick={() => handleViewModeChange(viewMode === "grid" ? "list" : "grid")}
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

        <div className="artist-release-page__filters">
          <div className="artist-tabs">
            {releaseTabs.map((tab) => {
              const active = selectedTab === tab.value;
              if (tab.value === "archive" && (isAppearsOn || (!active && !hasArchive))) return null;
              if (
                tab.value === "library" &&
                (isAppearsOn || (!active && libraryReleaseGroups.length === 0))
              ) {
                return null;
              }
              return (
                <button
                  key={tab.value}
                  ref={active ? activeTabRef : undefined}
                  type="button"
                  onClick={() =>
                    updateFilters({
                      tab: tab.value === "all" && defaultTab === "all" ? null : tab.value,
                      ...(!isAppearsOn && { other: null }),
                    })
                  }
                  className={`artist-tab${active ? " is-active" : ""}`}
                  aria-pressed={active}
                >
                  {tab.label}
                  {tab.value === "library" && (
                    <span className="artist-tab__count">{libraryReleaseGroups.length}</span>
                  )}
                </button>
              );
            })}
          </div>
          {isAppearsOn ? (
            <div className="artist-release-page__other-toggle">
              <span>Live, remixes, and more</span>
              <PillToggle
                checked={showOtherReleases}
                onChange={(event) => updateFilters({ other: event.target.checked ? "1" : "0" })}
                aria-label="Show live albums, remixes, and other releases"
              />
            </div>
          ) : null}
        </div>
      </div>

      {archiveTab && archiveError ? (
        <StatePanel
          role="alert"
          icon={<AlertCircle />}
          title="Couldn't load live releases and extras"
          onRetry={archive.refetch}
        />
      ) : (
        <>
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

          {awaitingReleases && viewMode === "grid" ? (
            <SkeletonStatus label={isAppearsOn ? "Loading appearances" : "Loading releases"}>
              <div className="artist-albums-grid">
                {Array.from({ length: 14 }, (_, index) => (
                  <SkeletonReleaseCard key={index} index={index} />
                ))}
              </div>
            </SkeletonStatus>
          ) : archiveTab && !loadingList && total === 0 ? (
            <StatePanel
              title={searchTerm.trim() ? "No matching releases" : "No live releases or extras"}
            />
          ) : (
            <div className={viewMode === "grid" ? "artist-albums-grid" : "artist-release-list"}>
              {renderedReleaseGroups.map((releaseGroup) => renderReleaseCard(releaseGroup))}
            </div>
          )}
          {needsMoreAppearances || loadingMoreAppearances ? (
            <div className="artist-loading">
              <DotLoader size="sm" label="Loading appearances" />
            </div>
          ) : (
            <Pagination
              page={archiveTab ? (archiveData?.page ?? pageIndex) : pageIndex}
              pageCount={pageCount}
              hasMore={hasMoreAppearances}
              label={`${isAppearsOn ? "Appearance" : "Release"} pages`}
              onChange={(next) => void changePage(next)}
            />
          )}
        </>
      )}
    </div>
  );
}

export default ArtistReleaseListPage;
