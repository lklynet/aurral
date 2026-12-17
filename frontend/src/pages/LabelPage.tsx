import { useCallback, useMemo, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { useParams, useSearchParams } from "react-router";
import { AlertCircle, LayoutGrid, List, ListMusic, Music } from "../components/icons";
import { DotLoader } from "../components/DotLoader";
import RouteLink from "../components/RouteLink";
import SearchAlbumResults, { type SearchAlbum } from "../components/SearchAlbumResults";
import { Select } from "../components/Select";
import { SkeletonSearchResults, SkeletonStatus } from "../components/Skeletons";
import StatePanel from "../components/StatePanel";
import TooltipButton from "../components/TooltipButton";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { browsePlaylistPath } from "../navigation/playlistPaths";
import { queryClient, queryKeys } from "../queryClient";
import { describeAlbumRequestResult } from "../utils/albumAddAction";
import { labelsClient } from "../utils/api/clients/labels.ts";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core.ts";
import { requestAlbumFromSearch } from "../utils/api/endpoints/library.ts";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import "./LabelPage.css";

const PAGE_SIZE = 100;

const TYPE_FILTERS = [
  { value: "", label: "All" },
  { value: "Album", label: "Albums" },
  { value: "EP", label: "EPs" },
  { value: "Single", label: "Singles" },
] as const;

const SORT_OPTIONS = [
  { value: "dateDesc", label: "Newest" },
  { value: "popular", label: "Most popular" },
  { value: "dateAsc", label: "Oldest" },
  { value: "titleAsc", label: "Title (A–Z)" },
];

type LabelPageResponse = InferResponseType<(typeof labelsClient)[":mbid"]["$get"], 200>;

function parseLabelType(raw: string | null) {
  return raw === "Album" || raw === "EP" || raw === "Single" ? raw : "";
}

function parseLabelSort(raw: string | null) {
  return raw === "popular" || raw === "dateAsc" || raw === "titleAsc" ? raw : "dateDesc";
}

function LabelToolbar({
  activeType,
  activeSort,
  viewMode,
  onFilterChange,
  onSortChange,
  onViewModeChange,
}: {
  activeType: string;
  activeSort: string;
  viewMode: "grid" | "list";
  onFilterChange: (nextType: string) => void;
  onSortChange: (nextSort: string) => void;
  onViewModeChange: (nextMode: "grid" | "list") => void;
}) {
  return (
    <div className="label-page__toolbar">
      <div className="label-page__tabs" role="tablist" aria-label="Release type">
        {TYPE_FILTERS.map((option) => (
          <button
            key={option.value || "all"}
            type="button"
            role="tab"
            aria-selected={activeType === option.value}
            className={`label-page__tab${activeType === option.value ? " label-page__tab--active" : ""}`}
            onClick={() => onFilterChange(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
      <div className="label-page__controls">
        <Select
          value={activeSort}
          onChange={onSortChange}
          options={SORT_OPTIONS}
          aria-label="Sort releases"
        />
        <div className="label-page__view-toggle" role="group" aria-label="View mode">
          <TooltipButton
            type="button"
            label="Grid view"
            className={`label-page__view-btn${viewMode === "grid" ? " label-page__view-btn--active" : ""}`}
            aria-pressed={viewMode === "grid"}
            onClick={() => onViewModeChange("grid")}
          >
            <LayoutGrid size={16} aria-hidden="true" />
          </TooltipButton>
          <TooltipButton
            type="button"
            label="List view"
            className={`label-page__view-btn${viewMode === "list" ? " label-page__view-btn--active" : ""}`}
            aria-pressed={viewMode === "list"}
            onClick={() => onViewModeChange("list")}
          >
            <List size={16} aria-hidden="true" />
          </TooltipButton>
        </div>
      </div>
    </div>
  );
}

function LabelCatalogueBody({
  labelName,
  activeType,
  albums,
  canAddAlbum,
  pendingAlbumIds,
  viewMode,
  hasNextPage,
  isFetchingNextPage,
  onAlbumAction,
  onFetchNextPage,
}: {
  labelName: string;
  activeType: string;
  albums: SearchAlbum[];
  canAddAlbum: boolean;
  pendingAlbumIds: Record<string, boolean>;
  viewMode: "grid" | "list";
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  onAlbumAction: (album: SearchAlbum) => Promise<void>;
  onFetchNextPage: () => void;
}) {
  if (albums.length === 0) {
    return (
      <StatePanel
        icon={<Music size={32} aria-hidden="true" />}
        title="No releases"
        message={
          activeType
            ? `No ${activeType.toLowerCase()} releases found for ${labelName}.`
            : `No releases found for ${labelName}.`
        }
      />
    );
  }
  return (
    <>
      <SearchAlbumResults
        albums={albums}
        canAddAlbum={canAddAlbum}
        pendingAlbumIds={pendingAlbumIds}
        onAlbumAction={onAlbumAction}
        viewMode={viewMode}
      />
      {hasNextPage ? (
        <div className="label-page__more">
          <button
            type="button"
            className="btn btn-secondary"
            disabled={isFetchingNextPage}
            onClick={onFetchNextPage}
          >
            {isFetchingNextPage ? <DotLoader size="sm" label="Loading" /> : "Show more"}
          </button>
        </div>
      ) : null}
    </>
  );
}

function LabelHeader({
  id,
  name,
  metaParts,
  showSoundPlaylist,
}: {
  id: string;
  name: string;
  metaParts: string[];
  showSoundPlaylist: boolean;
}) {
  return (
    <header className="label-page__header">
      <div className="label-page__header-row">
        <div>
          <h1 className="page-title">{name}</h1>
          {metaParts.length > 0 ? (
            <div className="label-page__meta">{metaParts.join(" · ")}</div>
          ) : null}
        </div>
        {showSoundPlaylist ? (
          <RouteLink
            className="btn btn-secondary label-page__playlist-btn"
            to={browsePlaylistPath("discovery", `label-${id}`)}
            state={{
              seed: {
                name: `Sound of ${name}`,
                description: `Essential releases from the ${name} catalog.`,
              },
            }}
          >
            <ListMusic size={16} aria-hidden="true" />
            Sound of {name}
          </RouteLink>
        ) : null}
      </div>
    </header>
  );
}

export default function LabelPage() {
  const { mbid = "" } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeType = parseLabelType(searchParams.get("type"));
  const activeSort = parseLabelSort(searchParams.get("sort"));
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [pendingAlbumIds, setPendingAlbumIds] = useState<Record<string, boolean>>({});

  const { hasPermission, hasFeature } = useAuth();
  const canAddAlbum = hasPermission("addAlbum");
  const hasEditorialCatalog = hasFeature("editorialCatalog");
  const { showSuccess, showError, showInfo } = useToast();

  const labelQuery = useInfiniteQuery<LabelPageResponse>({
    queryKey: queryKeys.labelDetail(mbid, activeType, activeSort),
    enabled: Boolean(mbid),
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) =>
      parseResponse(
        labelsClient[":mbid"].$get(
          {
            param: { mbid },
            query: {
              limit: String(PAGE_SIZE),
              offset: String(pageParam),
              ...(activeType && { type: activeType }),
              ...(activeSort !== "dateDesc" && { sort: activeSort }),
            },
          },
          { init: { signal } },
        ),
      ),
    getNextPageParam: (lastPage, pages) => {
      if (!lastPage.hasMore) return undefined;
      return pages.reduce((sum, page) => sum + page.releases.length, 0);
    },
    staleTime: 5 * 60_000,
  });

  const firstPage = labelQuery.data?.pages[0];
  useDocumentTitle(firstPage ? firstPage.name : "Label");

  const albums = useMemo<SearchAlbum[]>(() => {
    const pages = labelQuery.data?.pages ?? [];
    const seen = new Set<string>();
    const out: SearchAlbum[] = [];
    for (const page of pages) {
      for (const release of page.releases) {
        if (seen.has(release.id)) continue;
        seen.add(release.id);
        out.push({
          id: release.id,
          title: release.title,
          artistName: release.artistName,
          artistMbid: release.artistMbid,
          releaseDate: release.releaseDate,
          primaryType: release.primaryType,
          secondaryTypes: release.secondaryTypes,
          coverUrl: release.coverUrl ? resolveAuthenticatedApiAssetUrl(release.coverUrl) : null,
          status: release.status,
          requestable: !release.isVariousArtists && Boolean(release.artistMbid),
        });
      }
    }
    return out;
  }, [labelQuery.data?.pages]);

  const updateParam = (key: string, value: string, defaultValue = "") => {
    const next = new URLSearchParams(searchParams);
    if (!value || value === defaultValue) next.delete(key);
    else next.set(key, value);
    setSearchParams(next);
  };

  const handleAlbumAction = useCallback(
    async (album: SearchAlbum) => {
      if (!album.id) return;
      const albumId = album.id;
      setPendingAlbumIds((prev) => ({ ...prev, [albumId]: true }));
      try {
        const result = await requestAlbumFromSearch({
          albumMbid: albumId,
          albumName: album.title,
          artistMbid: album.artistMbid,
          artistName: album.artistName,
        });
        void queryClient.invalidateQueries({
          queryKey: queryKeys.labelDetail(mbid, activeType, activeSort),
        });
        const outcome = describeAlbumRequestResult(result, album.title);
        (outcome.kind === "info" ? showInfo : showSuccess)(outcome.message);
      } catch (error) {
        showError(`Could not download the album: ${getApiErrorMessage(error, "Unknown error")}`);
      } finally {
        setPendingAlbumIds(({ [albumId]: _, ...prev }) => prev);
      }
    },
    [activeSort, activeType, mbid, showError, showInfo, showSuccess],
  );

  if (labelQuery.isPending) {
    return (
      <div className="label-page">
        <SkeletonStatus label="Loading label">
          <SkeletonSearchResults mode="albums" />
        </SkeletonStatus>
      </div>
    );
  }

  if (labelQuery.isError) {
    return (
      <div className="label-page">
        <StatePanel
          role="alert"
          icon={<AlertCircle size={32} aria-hidden="true" />}
          title="Couldn't load label"
          message={getApiErrorMessage(labelQuery.error, "Could not load this label.")}
          onRetry={() => void labelQuery.refetch()}
        />
      </div>
    );
  }

  if (!firstPage) return null;

  const metaParts = [
    firstPage.country,
    `${firstPage.releaseCount.toLocaleString()} ${firstPage.releaseCount === 1 ? "release" : "releases"}`,
  ].filter((part): part is string => Boolean(part));

  return (
    <div className="label-page">
      <LabelHeader
        id={firstPage.id}
        name={firstPage.name}
        metaParts={metaParts}
        showSoundPlaylist={hasEditorialCatalog && (firstPage.releaseCount > 0 || albums.length > 0)}
      />

      <LabelToolbar
        activeType={activeType}
        activeSort={activeSort}
        viewMode={viewMode}
        onFilterChange={(nextType) => updateParam("type", nextType)}
        onSortChange={(nextSort) => updateParam("sort", nextSort, "dateDesc")}
        onViewModeChange={setViewMode}
      />

      <LabelCatalogueBody
        labelName={firstPage.name}
        activeType={activeType}
        albums={albums}
        canAddAlbum={canAddAlbum}
        pendingAlbumIds={pendingAlbumIds}
        viewMode={viewMode}
        hasNextPage={labelQuery.hasNextPage}
        isFetchingNextPage={labelQuery.isFetchingNextPage}
        onAlbumAction={handleAlbumAction}
        onFetchNextPage={() => void labelQuery.fetchNextPage()}
      />
    </div>
  );
}
