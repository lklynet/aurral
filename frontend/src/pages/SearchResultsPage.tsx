import { useState, useEffect, useCallback, useMemo, useRef, type ReactNode } from "react";
import { useInfiniteQuery, useQueries, useQuery } from "@tanstack/react-query";
import type { InfiniteData, QueryKey } from "@tanstack/react-query";
import type { ApiError } from "../utils/api/core.ts";
import { getApiErrorMessage, getApiErrorText } from "../utils/api/errors.ts";
import {
  LIBRARY_LOOKUP_BATCH_SIZE,
  libraryLookupBatchQuery,
  lookupAlbumsInLibraryBatch,
  requestAlbumFromSearch,
  type ArtistsInLibrary,
} from "../utils/api/endpoints/library.ts";
import { parseResponse } from "hono/client";
import { staticPlaylistsClient } from "../utils/api/clients/staticPlaylists.ts";
import { DotLoader } from "../components/DotLoader";
import { SkeletonSearchResults, SkeletonStatus } from "../components/Skeletons";
import {
  labelSearchQuery,
  librarySearchQuery,
  playlistSearchQuery,
  searchCatalog,
  unifiedSearchQuery,
  type LabelSearchItem,
} from "../utils/api/endpoints/search.ts";
import SearchAlbumResults, { isSearchAlbum } from "../components/SearchAlbumResults";
import SearchArtistResults from "../components/SearchArtistResults";
import { TrackPlaylistPickerContent, type QueueMenuItem } from "../components/TrackPlaylistMenu";
import { groupMenuItems, LibraryItemMenu } from "../components/LibraryItemMenu";
import {
  buildSearchSections,
  getTrackAlbumLink,
  getTrackArtistLink,
  type SearchItem,
} from "../utils/searchNavigation";
import SearchUnifiedResults, { hasUnifiedResults } from "./SearchUnifiedResults";
import { useCollectionTint } from "../hooks/useCollectionTint.ts";
import { topResultArtwork } from "../components/SearchTopResult";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { allReleaseTypes } from "./ArtistDetails/constants";
import { readReleaseListViewMode, writeReleaseListViewMode } from "./ArtistDetails/utils";
import { useArtistTasteFeedback } from "../hooks/useArtistTasteFeedback";
import { useBlockedGenres } from "../hooks/useBlockedGenres";
import type { ArtistFeedbackAction, ArtistFeedbackSource } from "../utils/artistTaste";
import { queryKeys } from "../queryClient.ts";
import { useStaticPlaylists } from "../hooks/useStaticPlaylists";
import { getArtistRecordId } from "../utils/artistTaste";
import { describeAlbumRequestResult } from "../utils/albumAddAction";
import {
  PAGE_SIZE,
  DEFAULT_ALBUM_SORT,
  ALBUM_SORT_OPTIONS,
  ALBUM_RELEASE_TABS,
  UNIFIED_FILTER_OPTIONS,
  matchesAlbumReleaseTab,
  dedupeArtists,
  dedupeAlbums,
  readUnifiedFilter,
  searchTrackPayload,
  type UnifiedFilter,
} from "./searchPageUtils";
import { Link, Navigate, useSearchParams } from "react-router";
import { RECOMMENDED_PATH, recommendedListPath } from "../navigation/recommendedPath.ts";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import {
  Ban,
  Grid3X3,
  LayoutGrid,
  List,
  MoreVertical,
  Music,
  Plus,
  Search,
  SlidersHorizontal,
  User,
  AlertCircle,
} from "../components/icons";
import TooltipButton from "../components/TooltipButton";
import Tooltip from "../components/Tooltip";
import StatePanel from "../components/StatePanel";
import "./LabelPage.css";

type CatalogSearchPage = Awaited<ReturnType<typeof searchCatalog>>;
type SearchResultItem = SearchItem & {
  monitored?: boolean;
  trackFileCount?: number;
};
type AlbumActionTarget = Pick<
  SearchResultItem,
  "id" | "title" | "artistMbid" | "artistName" | "inLibrary" | "monitored"
> & { status?: string | null };
type PlaylistTarget = { mode: "new"; name: string } | { mode: "existing"; playlistId: string };
type AlbumLibraryState =
  | boolean
  | {
      inLibrary?: boolean;
      status?: string;
      monitored?: boolean;
      trackFileCount?: number;
      releaseDate?: string;
    };

const EMPTY_SEARCH_PAGES: CatalogSearchPage[] = [];
const combineLibraryLookup = (queries: { data?: ArtistsInLibrary }[]): ArtistsInLibrary =>
  queries.reduce<ArtistsInLibrary>((merged, query) => ({ ...merged, ...query.data }), {});
const LIBRARY_RESULT_LIMIT = 6;
const UNIFIED_RESULT_LIMIT = 20;
const PLAYLISTS_UNAVAILABLE = "Deezer did not answer. Try again in a moment.";
const UNIFIED_SKELETON_MODES = {
  all: "all",
  tracks: "songs",
  albums: "albums",
  singles: "albums",
  artists: "round-artists",
  playlists: "albums",
  labels: "artist-list",
} as const;

const getArtistName = (artist: SearchResultItem | null | undefined) =>
  String(artist?.name || "").trim();

function resolveNormalizedSearchType(type: string | null, trimmedQuery: string) {
  if (type === "album") return "album";
  if (type === "tag" || trimmedQuery.startsWith("#")) return "tag";
  if (type === "artist") return "artist";
  return "unified";
}

function resolveSearchPageTitle(
  isTagSearch: boolean,
  isAlbumSearch: boolean,
  trimmedQuery: string,
) {
  if (isTagSearch && trimmedQuery) {
    return trimmedQuery.startsWith("#") ? trimmedQuery : `#${trimmedQuery.replace(/^#/, "")}`;
  }
  if (isAlbumSearch) return trimmedQuery || "Album results";
  return trimmedQuery || "Search results";
}

function resolveSearchEmptyMessage(
  isAlbumSearch: boolean,
  isTagSearch: boolean,
  trimmedQuery: string,
) {
  if (isAlbumSearch) return `No albums for "${trimmedQuery}".`;
  if (isTagSearch) return `No results for #${trimmedQuery.replace(/^#/, "")}.`;
  return `No results for "${trimmedQuery}".`;
}

function resolveSearchPageSubtitle({
  isUnifiedSearch,
  isTagSearch,
  isAlbumSearch,
  trimmedQuery,
  displayedCount,
}: {
  isUnifiedSearch: boolean;
  isTagSearch: boolean;
  isAlbumSearch: boolean;
  trimmedQuery: string;
  displayedCount: number;
}) {
  if (!trimmedQuery || isUnifiedSearch || isAlbumSearch) return null;
  if (isTagSearch) return `Results for tag "${trimmedQuery.replace(/^#/, "")}"`;
  return `${displayedCount} results`;
}

function resolveSearchSkeletonMode({
  isUnifiedSearch,
  isAlbumSearch,
  isTagSearch,
  activeFilter,
  tagViewMode,
}: {
  isUnifiedSearch: boolean;
  isAlbumSearch: boolean;
  isTagSearch: boolean;
  activeFilter: UnifiedFilter;
  tagViewMode: string;
}) {
  if (isUnifiedSearch) return UNIFIED_SKELETON_MODES[activeFilter];
  if (isAlbumSearch) return "albums" as const;
  if (isTagSearch && tagViewMode === "list") return "artist-list" as const;
  return "artists" as const;
}

function resolveSearchLoading({
  isPlaylistTab,
  isLabelTab,
  isUnifiedSearch,
  libraryLoading,
  playlistsLoading,
  labelsLoading,
  unifiedLoading,
  catalogLoading,
}: {
  isPlaylistTab: boolean;
  isLabelTab: boolean;
  isUnifiedSearch: boolean;
  libraryLoading: boolean;
  playlistsLoading: boolean;
  labelsLoading: boolean;
  unifiedLoading: boolean;
  catalogLoading: boolean;
}) {
  if (isLabelTab) return labelsLoading;
  if (isPlaylistTab) return libraryLoading || playlistsLoading;
  if (isUnifiedSearch) return unifiedLoading || libraryLoading;
  return catalogLoading;
}

function resolveSearchError({
  isPlaylistTab,
  isLabelTab,
  isUnifiedSearch,
  playlistsIsError,
  playlistsCount,
  labelsError,
  catalogError,
}: {
  isPlaylistTab: boolean;
  isLabelTab: boolean;
  isUnifiedSearch: boolean;
  playlistsIsError: boolean;
  playlistsCount: number;
  labelsError: ApiError | null;
  catalogError: ApiError | null;
}) {
  if (isLabelTab) {
    return getApiErrorText(labelsError, "message") || labelsError?.message || null;
  }
  if (isPlaylistTab) {
    return playlistsIsError && playlistsCount === 0 ? PLAYLISTS_UNAVAILABLE : null;
  }
  if (isUnifiedSearch) return null;
  return getApiErrorText(catalogError, "message") || catalogError?.message || null;
}

function useSearchRouteParams() {
  const [searchParams, setSearchParams] = useSearchParams();
  const query = searchParams.get("q") || "";
  const type = searchParams.get("type");
  const activeFilter = readUnifiedFilter(searchParams.get("filter"));
  const trimmedQuery = useMemo(() => query.trim(), [query]);
  const normalizedType = useMemo(
    () => resolveNormalizedSearchType(type, trimmedQuery),
    [type, trimmedQuery],
  );
  const isTagSearch = normalizedType === "tag";
  const isAlbumSearch = normalizedType === "album";
  const isUnifiedSearch = normalizedType === "unified" && Boolean(trimmedQuery);
  const isPlaylistTab = isUnifiedSearch && activeFilter === "playlists";
  const isLabelTab = isUnifiedSearch && activeFilter === "labels";
  const pageTitle = useMemo(
    () => resolveSearchPageTitle(isTagSearch, isAlbumSearch, trimmedQuery),
    [isTagSearch, isAlbumSearch, trimmedQuery],
  );
  const albumSort = searchParams.get("sort") || DEFAULT_ALBUM_SORT;
  const tagName = isTagSearch ? trimmedQuery.replace(/^#/, "").trim() : "";

  const updateAlbumSort = useCallback(
    (nextSort: string) => {
      const params = new URLSearchParams(searchParams);
      if (nextSort === DEFAULT_ALBUM_SORT) params.delete("sort");
      else params.set("sort", nextSort);
      setSearchParams(params);
    },
    [searchParams, setSearchParams],
  );

  const updateUnifiedFilter = useCallback(
    (nextFilter: UnifiedFilter) => {
      const params = new URLSearchParams(searchParams);
      if (nextFilter === "all") params.delete("filter");
      else params.set("filter", nextFilter);
      setSearchParams(params);
    },
    [searchParams, setSearchParams],
  );

  const filterPath = useCallback(
    (filter: UnifiedFilter) => {
      const params = new URLSearchParams(searchParams);
      params.set("filter", filter);
      return `/search?${params}`;
    },
    [searchParams],
  );

  return {
    query,
    trimmedQuery,
    normalizedType,
    activeFilter,
    isTagSearch,
    isAlbumSearch,
    isUnifiedSearch,
    isPlaylistTab,
    isLabelTab,
    pageTitle,
    albumSort,
    tagName,
    updateAlbumSort,
    updateUnifiedFilter,
    filterPath,
  };
}

function useSearchAlbumLibraryStatus({
  catalogQueryKey,
  statusAlbums,
}: {
  catalogQueryKey: QueryKey;
  statusAlbums: SearchResultItem[] | null;
}) {
  const { showSuccess, showError, showInfo } = useToast();
  const [albumLibraryLookup, setAlbumLibraryLookup] = useState<Record<string, AlbumLibraryState>>(
    {},
  );
  const [pendingAlbumIds, setPendingAlbumIds] = useState<Record<string, boolean>>({});

  const [prevCatalogQueryKey, setPrevCatalogQueryKey] = useState(catalogQueryKey);
  if (prevCatalogQueryKey !== catalogQueryKey) {
    setPrevCatalogQueryKey(catalogQueryKey);
    setAlbumLibraryLookup({});
    setPendingAlbumIds({});
  }

  useEffect(() => {
    if (!statusAlbums?.length) return undefined;
    let cancelled = false;
    const missingAlbumIds = statusAlbums.flatMap((album) =>
      typeof album.id === "string" && album.id && albumLibraryLookup[album.id] === undefined
        ? [album.id]
        : [],
    );
    if (missingAlbumIds.length === 0) return undefined;

    const hydrateLibraryStatus = async () => {
      try {
        const lookup = await lookupAlbumsInLibraryBatch(missingAlbumIds);
        if (cancelled) return;
        const resolvedLookup: Record<string, AlbumLibraryState> = {};
        for (const albumId of missingAlbumIds) {
          resolvedLookup[albumId] = lookup[albumId] || false;
        }
        setAlbumLibraryLookup((prev) => ({ ...prev, ...resolvedLookup }));
      } catch {
        if (cancelled) return;
        setAlbumLibraryLookup((prev) => {
          const next = { ...prev };
          for (const albumId of missingAlbumIds) {
            if (next[albumId] === undefined) next[albumId] = false;
          }
          return next;
        });
      }
    };

    void hydrateLibraryStatus();
    return () => {
      cancelled = true;
    };
  }, [albumLibraryLookup, statusAlbums]);

  const withAlbumLibraryState = useCallback(
    (album: SearchResultItem) => {
      const match = album.id ? albumLibraryLookup[album.id] : null;
      return match && typeof match === "object" ? { ...album, ...match } : album;
    },
    [albumLibraryLookup],
  );

  const handleAlbumAction = useCallback(
    async (album: AlbumActionTarget) => {
      if (!album.id) return;
      const albumId = String(album.id);
      setPendingAlbumIds((prev) => ({ ...prev, [albumId]: true }));
      try {
        const result = await requestAlbumFromSearch({
          albumMbid: albumId,
          albumName: album.title,
          artistMbid: album.artistMbid,
          artistName: album.artistName,
        });
        setAlbumLibraryLookup((prev) => ({
          ...prev,
          [albumId]: {
            inLibrary: true,
            libraryAlbumId: result.album.id,
            libraryArtistId: result.artist.id,
            status: result.queued ? "processing" : result.status,
          },
        }));
        const outcome = describeAlbumRequestResult(result, album.title);
        (outcome.kind === "info" ? showInfo : showSuccess)(outcome.message);
      } catch (err) {
        showError(`Could not download the album: ${getApiErrorMessage(err, "Unknown error")}`);
      } finally {
        setPendingAlbumIds(({ [albumId]: _, ...prev }) => prev);
      }
    },
    [showError, showInfo, showSuccess],
  );

  return { pendingAlbumIds, withAlbumLibraryState, handleAlbumAction };
}

function useSearchSongMenu() {
  const { showSuccess, showError } = useToast();
  const {
    staticPlaylists,
    setStaticPlaylists,
    playlistsLoading: playlistModalLoading,
    playlistsError: playlistModalError,
    setPlaylistsError: setPlaylistModalError,
    loadStaticPlaylists,
  } = useStaticPlaylists();
  const [playlistMenuSavingKey, setPlaylistMenuSavingKey] = useState("");

  const handleSearchTrackAdd = useCallback(
    async (track: SearchItem, target: PlaylistTarget) => {
      const payload = searchTrackPayload(track);
      if (!payload.artistName || !payload.trackName) {
        showError("Track details are incomplete");
        return;
      }
      const savingKey = String(track.id ?? track.trackMbid ?? "");
      setPlaylistModalError("");
      setPlaylistMenuSavingKey(savingKey);
      try {
        if (target.mode === "new") {
          const name = String(target.name || "").trim() || "Playlist";
          await parseResponse(
            staticPlaylistsClient["static-playlists"].$post({ json: { name, tracks: [payload] } }),
          );
          showSuccess(`Track saved to ${name}`);
        } else {
          const targetPlaylist = staticPlaylists.find(
            (playlist) => playlist.id === target.playlistId,
          );
          await parseResponse(
            staticPlaylistsClient["static-playlists"][":playlistId"].tracks.$post({
              param: { playlistId: encodeURIComponent(target.playlistId) },
              json: { tracks: [payload] },
            }),
          );
          showSuccess(`Track added to ${targetPlaylist?.name || "playlist"}`);
        }
        const nextPlaylists = await loadStaticPlaylists();
        if (nextPlaylists) setStaticPlaylists(nextPlaylists);
      } catch (err) {
        const message = getApiErrorMessage(err, "Failed to save track to playlist");
        setPlaylistModalError(message);
        showError(message);
      } finally {
        setPlaylistMenuSavingKey("");
      }
    },
    [
      loadStaticPlaylists,
      setPlaylistModalError,
      setStaticPlaylists,
      staticPlaylists,
      showError,
      showSuccess,
    ],
  );

  return useCallback(
    (song: SearchItem, queueItems: QueueMenuItem[]) => {
      const savingKey = String(
        song.id ?? song.trackMbid ?? `${song.artistName || ""}:${song.title || ""}`,
      );
      const artistLink = getTrackArtistLink(song);
      const albumLink = song.albumTitle ? getTrackAlbumLink(song) : null;
      return (
        <LibraryItemMenu
          label={song.title || "Track"}
          onMenuOpen={loadStaticPlaylists}
          items={groupMenuItems(queueItems, [
            {
              id: "add-to-playlist",
              label: "Add to playlist",
              icon: Plus,
              submenuContent: ({ closeMenu }) => (
                <TrackPlaylistPickerContent
                  track={song}
                  playlists={staticPlaylists}
                  loading={playlistModalLoading}
                  saving={playlistMenuSavingKey === savingKey}
                  error={playlistModalError}
                  defaultNewPlaylistName={`${song.artistName || "Artist"} Picks`}
                  onSelect={async (target: PlaylistTarget) => {
                    await handleSearchTrackAdd(song, target);
                    closeMenu();
                  }}
                />
              ),
            },
            artistLink
              ? {
                  id: "go-to-artist",
                  label: "Go to artist",
                  icon: User,
                  to: artistLink.to,
                  state: artistLink.state,
                }
              : null,
            albumLink
              ? {
                  id: "go-to-album",
                  label: "Go to album",
                  icon: Music,
                  to: albumLink.to,
                  state: albumLink.state,
                }
              : null,
          ])}
        />
      );
    },
    [
      handleSearchTrackAdd,
      loadStaticPlaylists,
      playlistMenuSavingKey,
      playlistModalError,
      playlistModalLoading,
      staticPlaylists,
    ],
  );
}

function useSearchQueries(route: ReturnType<typeof useSearchRouteParams>) {
  const {
    trimmedQuery,
    normalizedType,
    isTagSearch,
    isAlbumSearch,
    isUnifiedSearch,
    isPlaylistTab,
    activeFilter,
    albumSort,
  } = route;
  const catalogQueryKey = useMemo(() => {
    const searchTerm = isTagSearch ? trimmedQuery.replace(/^#/, "") : trimmedQuery;
    return queryKeys.searchCatalog(searchTerm, normalizedType, {
      limit: PAGE_SIZE,
      offset: 0,
      releaseTypes: isAlbumSearch ? allReleaseTypes : [],
      sort: isAlbumSearch ? albumSort : undefined,
    });
  }, [albumSort, isAlbumSearch, isTagSearch, normalizedType, trimmedQuery]);

  const unifiedQuery = useQuery({
    ...unifiedSearchQuery(trimmedQuery, UNIFIED_RESULT_LIMIT),
    enabled: isUnifiedSearch && !route.isLabelTab,
  });
  const catalogQuery = useInfiniteQuery<
    CatalogSearchPage,
    ApiError,
    InfiniteData<CatalogSearchPage, number>,
    QueryKey,
    number
  >({
    queryKey: catalogQueryKey,
    enabled: Boolean(trimmedQuery) && !isUnifiedSearch,
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => {
      const searchTerm = isTagSearch ? trimmedQuery.replace(/^#/, "") : trimmedQuery;
      return searchCatalog(searchTerm, normalizedType, {
        limit: PAGE_SIZE,
        offset: pageParam,
        releaseTypes: isAlbumSearch ? allReleaseTypes : [],
        sort: isAlbumSearch ? albumSort : undefined,
        signal,
      });
    },
    getNextPageParam: (lastPage, pages) => {
      const loaded = pages.reduce((count, page) => count + page.items.length, 0);
      if (!lastPage.items.length) return undefined;
      if (!("hasMore" in lastPage && lastPage.hasMore) && !(Number(lastPage.count) > loaded))
        return undefined;
      return loaded;
    },
    placeholderData: (previous, previousQuery) => {
      const previousKey = previousQuery?.queryKey;
      return previousKey &&
        previousKey[1] === catalogQueryKey[1] &&
        previousKey[2] === catalogQueryKey[2]
        ? previous
        : undefined;
    },
    staleTime: 30_000,
  });
  const libraryQuery = useQuery({
    ...librarySearchQuery(trimmedQuery, LIBRARY_RESULT_LIMIT),
    enabled: isUnifiedSearch && !route.isLabelTab,
  });
  const playlistsQuery = useQuery({
    ...playlistSearchQuery(trimmedQuery),
    enabled: isUnifiedSearch && (activeFilter === "all" || isPlaylistTab),
  });
  const labelsQuery = useQuery({
    ...labelSearchQuery(trimmedQuery),
    enabled: route.isLabelTab,
  });

  const searchPages = catalogQuery.data?.pages || EMPTY_SEARCH_PAGES;
  const rawUnifiedResults = isUnifiedSearch ? unifiedQuery.data || null : null;
  const rawResults = useMemo((): SearchResultItem[] => {
    if (isUnifiedSearch) return [];
    const items: SearchResultItem[] = searchPages.flatMap((page): SearchResultItem[] => page.items);
    return isAlbumSearch ? dedupeAlbums(items) : dedupeArtists(items);
  }, [isAlbumSearch, isUnifiedSearch, searchPages]);

  const statusAlbums = useMemo(() => {
    if (isUnifiedSearch) {
      return [...(libraryQuery.data?.albums ?? []), ...(rawUnifiedResults?.albums ?? [])];
    }
    return isAlbumSearch ? rawResults : null;
  }, [isAlbumSearch, isUnifiedSearch, libraryQuery.data, rawResults, rawUnifiedResults]);

  return {
    catalogQueryKey,
    unifiedQuery,
    catalogQuery,
    libraryQuery,
    playlistsQuery,
    labelsQuery,
    rawUnifiedResults,
    rawResults,
    statusAlbums,
  };
}

function useSearchLibraryLookup(
  isAlbumSearch: boolean,
  isUnifiedSearch: boolean,
  results: SearchResultItem[],
) {
  const batches = useMemo(() => {
    if (isAlbumSearch || isUnifiedSearch) return [];
    const ids = results.map((artist) => getArtistRecordId(artist));
    const uniqueIds = [...new Set<string>(ids.filter((id): id is string => Boolean(id)))];
    const chunks = [];
    for (let index = 0; index < uniqueIds.length; index += LIBRARY_LOOKUP_BATCH_SIZE) {
      chunks.push(uniqueIds.slice(index, index + LIBRARY_LOOKUP_BATCH_SIZE));
    }
    return chunks;
  }, [isAlbumSearch, isUnifiedSearch, results]);

  return useQueries({
    queries: batches.map((ids) => libraryLookupBatchQuery(ids)),
    combine: combineLibraryLookup,
  });
}

function SearchGenreMenu({
  tagName,
  tagBlocked,
  pendingGenre,
  onToggleBlock,
}: {
  tagName: string;
  tagBlocked: boolean;
  pendingGenre: string | null;
  onToggleBlock: (genre: string, nextBlocked: boolean) => Promise<boolean>;
}) {
  const [genreMenuOpen, setGenreMenuOpen] = useState(false);
  if (!tagName) return null;
  return (
    <div className="artist-relative search-page__genre-menu">
      <TooltipButton
        type="button"
        onClick={() => setGenreMenuOpen((open) => !open)}
        className="btn btn-surface btn-icon-square"
        aria-label="More genre actions"
        title="More genre actions"
        aria-expanded={genreMenuOpen}
      >
        {pendingGenre === tagName ? (
          <DotLoader size="sm" label={null} />
        ) : (
          <MoreVertical className="artist-icon-md" />
        )}
      </TooltipButton>
      {genreMenuOpen ? (
        <>
          <button
            type="button"
            className="artist-backdrop-button"
            onClick={() => setGenreMenuOpen(false)}
            aria-label="Close genre actions"
          />
          <div className="artist-dropdown artist-dropdown--right">
            <button
              type="button"
              onClick={() => {
                setGenreMenuOpen(false);
                void onToggleBlock(tagName, !tagBlocked);
              }}
              disabled={pendingGenre === tagName}
              className="artist-menu-item artist-menu-item--danger"
            >
              <span className="artist-menu-item__main">
                <Ban className="artist-icon-sm" />
                {tagBlocked ? "Unblock genre" : "Block genre"}
              </span>
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
}

function SearchTagToolbar({
  tagFilterTerm,
  tagViewMode,
  tagGridColumns,
  onFilterTermChange,
  onViewModeChange,
  onGridColumnsChange,
}: {
  tagFilterTerm: string;
  tagViewMode: string;
  tagGridColumns: number;
  onFilterTermChange: (value: string) => void;
  onViewModeChange: (value: string) => void;
  onGridColumnsChange: (value: number) => void;
}) {
  return (
    <div className="library-page__toolbar global-search">
      <div className="global-search__box">
        <div className="global-search__input-wrap">
          <Search className="global-search__icon" />
          <input
            type="text"
            value={tagFilterTerm}
            onChange={(event) => onFilterTermChange(event.target.value)}
            placeholder=""
            className="global-search__input"
            autoComplete="off"
            aria-label="Search results"
          />
          {!tagFilterTerm && <div className="global-search__placeholder">Search results...</div>}
        </div>
      </div>

      <div className="library-page__view-controls">
        {tagViewMode === "grid" && (
          <Tooltip content={`${tagGridColumns} columns`}>
            <input
              type="range"
              min="2"
              max="10"
              value={tagGridColumns}
              onChange={(event) => {
                const value = parseInt(event.target.value, 10);
                onGridColumnsChange(value);
                localStorage.setItem("libraryGridColumns", String(value));
              }}
              className="library-page__grid-slider"
              aria-label="Grid columns"
            />
          </Tooltip>
        )}
        <TooltipButton
          type="button"
          onClick={() => {
            const next = tagViewMode === "grid" ? "list" : "grid";
            onViewModeChange(next);
            localStorage.setItem("libraryViewMode", next);
          }}
          className="btn btn-icon-square library-page__view-toggle"
          aria-label={tagViewMode === "grid" ? "Switch to list view" : "Switch to grid view"}
          title={tagViewMode === "grid" ? "List view" : "Grid view"}
        >
          {tagViewMode === "grid" ? (
            <List className="artist-icon-sm" />
          ) : (
            <LayoutGrid className="artist-icon-sm" />
          )}
        </TooltipButton>
      </div>
    </div>
  );
}

function SearchAlbumControls({
  albumReleaseTab,
  albumSort,
  albumViewMode,
  displayedCount,
  onReleaseTabChange,
  onAlbumSortChange,
  onAlbumViewModeChange,
}: {
  albumReleaseTab: string;
  albumSort: string;
  albumViewMode: "grid" | "list";
  displayedCount: number;
  onReleaseTabChange: (tab: string) => void;
  onAlbumSortChange: (sort: string) => void;
  onAlbumViewModeChange: (mode: "grid" | "list") => void;
}) {
  const [albumOptionsOpen, setAlbumOptionsOpen] = useState(false);
  const albumOptionsMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!albumOptionsOpen) return undefined;
    const handlePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && albumOptionsMenuRef.current?.contains(event.target)) {
        return;
      }
      setAlbumOptionsOpen(false);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, [albumOptionsOpen]);

  return (
    <>
      <div className="artist-heading-row">
        <div className="artist-min-0">
          <div className="artist-tabs">
            {ALBUM_RELEASE_TABS.map((tab) => (
              <button
                key={tab.value}
                type="button"
                onClick={() => onReleaseTabChange(tab.value)}
                className={`artist-tab${albumReleaseTab === tab.value ? " is-active" : ""}`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div className="artist-options" ref={albumOptionsMenuRef}>
          <TooltipButton
            type="button"
            onClick={() => setAlbumOptionsOpen((current) => !current)}
            className="btn btn-surface btn-icon-square"
            aria-label="Album search options"
            title="Album search options"
            aria-expanded={albumOptionsOpen}
          >
            <SlidersHorizontal className="artist-icon-sm" />
          </TooltipButton>
          {albumOptionsOpen && (
            <div className="artist-options-menu">
              {ALBUM_SORT_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => {
                    onAlbumSortChange(option.value);
                    setAlbumOptionsOpen(false);
                  }}
                  className={`artist-menu-item${albumSort === option.value ? " is-active" : ""}`}
                >
                  <span>{option.label}</span>
                </button>
              ))}
              <div className="native-library-item-menu__separator" role="separator" />
              <div className="artist-options-view-grid">
                <TooltipButton
                  type="button"
                  onClick={() => {
                    onAlbumViewModeChange("grid");
                    writeReleaseListViewMode("grid");
                  }}
                  className={`btn btn-icon-square btn-surface${albumViewMode === "grid" ? " is-active" : ""}`}
                  aria-label="Grid view"
                  title="Grid view"
                  aria-pressed={albumViewMode === "grid"}
                >
                  <Grid3X3 className="artist-icon-sm" />
                </TooltipButton>
                <TooltipButton
                  type="button"
                  onClick={() => {
                    onAlbumViewModeChange("list");
                    writeReleaseListViewMode("list");
                  }}
                  className={`btn btn-icon-square btn-surface${albumViewMode === "list" ? " is-active" : ""}`}
                  aria-label="List view"
                  title="List view"
                  aria-pressed={albumViewMode === "list"}
                >
                  <List className="artist-icon-sm" />
                </TooltipButton>
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="artist-count">
        {displayedCount.toLocaleString()} release
        {displayedCount === 1 ? "" : "s"}
      </div>
    </>
  );
}

function SearchPageHeader({
  pageTitle,
  pageSubtitle,
  tagName,
  tagBlocked,
  pendingGenre,
  onToggleBlockGenre,
  isTagSearch,
  tagFilterTerm,
  tagViewMode,
  tagGridColumns,
  onTagFilterTermChange,
  onTagViewModeChange,
  onTagGridColumnsChange,
  isUnifiedSearch,
  trimmedQuery,
  activeFilter,
  onUpdateUnifiedFilter,
  catalogFailed,
  loading,
  onRetryUnified,
  isAlbumSearch,
  albumReleaseTab,
  albumSort,
  albumViewMode,
  displayedCount,
  onReleaseTabChange,
  onAlbumSortChange,
  onAlbumViewModeChange,
}: {
  pageTitle: string;
  pageSubtitle: string | null;
  tagName: string;
  tagBlocked: boolean;
  pendingGenre: string | null;
  onToggleBlockGenre: (genre: string, nextBlocked: boolean) => Promise<boolean>;
  isTagSearch: boolean;
  tagFilterTerm: string;
  tagViewMode: string;
  tagGridColumns: number;
  onTagFilterTermChange: (value: string) => void;
  onTagViewModeChange: (value: string) => void;
  onTagGridColumnsChange: (value: number) => void;
  isUnifiedSearch: boolean;
  trimmedQuery: string;
  activeFilter: UnifiedFilter;
  onUpdateUnifiedFilter: (nextFilter: UnifiedFilter) => void;
  catalogFailed: boolean;
  loading: boolean;
  onRetryUnified: () => void;
  isAlbumSearch: boolean;
  albumReleaseTab: string;
  albumSort: string;
  albumViewMode: "grid" | "list";
  displayedCount: number;
  onReleaseTabChange: (tab: string) => void;
  onAlbumSortChange: (sort: string) => void;
  onAlbumViewModeChange: (mode: "grid" | "list") => void;
}) {
  return (
    <header className="search-page__header">
      <div className="search-page__title-row">
        <h1 className="search-page__title">{pageTitle}</h1>
        {tagBlocked ? (
          <span className="search-page__genre-blocked">
            <Ban aria-hidden="true" />
            Blocked
          </span>
        ) : null}
        <SearchGenreMenu
          tagName={tagName}
          tagBlocked={tagBlocked}
          pendingGenre={pendingGenre}
          onToggleBlock={onToggleBlockGenre}
        />
      </div>

      {pageSubtitle && (
        <div className="search-page__subtitle-row">
          <p className="search-page__subtitle">{pageSubtitle}</p>
        </div>
      )}

      {isTagSearch && (
        <SearchTagToolbar
          tagFilterTerm={tagFilterTerm}
          tagViewMode={tagViewMode}
          tagGridColumns={tagGridColumns}
          onFilterTermChange={onTagFilterTermChange}
          onViewModeChange={onTagViewModeChange}
          onGridColumnsChange={onTagGridColumnsChange}
        />
      )}

      {isUnifiedSearch && trimmedQuery && (
        <div className="search-page__filters">
          {UNIFIED_FILTER_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              onClick={() => onUpdateUnifiedFilter(option.value)}
              className={`search-page__filter${activeFilter === option.value ? " is-active" : ""}`}
              aria-pressed={activeFilter === option.value}
            >
              {option.label}
            </button>
          ))}
        </div>
      )}

      {catalogFailed && !loading && (
        <div className="search-page__notice" role="alert">
          <AlertCircle aria-hidden="true" />
          <span>Couldn’t load catalog results.</span>
          <button type="button" className="search-page__notice-action" onClick={onRetryUnified}>
            Try again
          </button>
        </div>
      )}

      {isAlbumSearch && trimmedQuery && (
        <SearchAlbumControls
          albumReleaseTab={albumReleaseTab}
          albumSort={albumSort}
          albumViewMode={albumViewMode}
          displayedCount={displayedCount}
          onReleaseTabChange={onReleaseTabChange}
          onAlbumSortChange={onAlbumSortChange}
          onAlbumViewModeChange={onAlbumViewModeChange}
        />
      )}
    </header>
  );
}

function SearchLabelResults({ labels }: { labels: LabelSearchItem[] }) {
  return (
    <div className="search-label-list">
      {labels.map((label) => {
        const meta = [label.country, label.labelType, label.disambiguation]
          .filter(Boolean)
          .join(" · ");
        return (
          <Link key={label.id} to={`/label/${label.id}`} className="search-label-row">
            <div className="search-label-row__main">
              <span className="search-label-row__name">{label.name}</span>
              {meta ? <span className="search-label-row__meta">{meta}</span> : null}
            </div>
            {label.releaseCount > 0 ? (
              <span className="search-label-row__count">
                {label.releaseCount.toLocaleString()}{" "}
                {label.releaseCount === 1 ? "release" : "releases"}
              </span>
            ) : null}
          </Link>
        );
      })}
    </div>
  );
}

function SearchResultsBody({
  isEmpty,
  catalogFailed,
  emptyMessage,
  isUnifiedSearch,
  isLabelTab,
  isAlbumSearch,
  isTagSearch,
  sections,
  labels,
  activeFilter,
  trimmedQuery,
  filterPath,
  canAddAlbum,
  pendingAlbumIds,
  onAlbumAction,
  renderSongMenu,
  onArtistFeedback,
  artistFeedbackLookup,
  displayedResults,
  albumViewMode,
  libraryLookup,
  tagViewMode,
  tagGridColumns,
  showLoadMore,
  sentinelRef,
}: {
  isEmpty: boolean;
  catalogFailed: boolean;
  emptyMessage: string;
  isUnifiedSearch: boolean;
  isLabelTab: boolean;
  isAlbumSearch: boolean;
  isTagSearch: boolean;
  sections: ReturnType<typeof buildSearchSections<SearchResultItem>>;
  labels: LabelSearchItem[];
  activeFilter: UnifiedFilter;
  trimmedQuery: string;
  filterPath: (filter: UnifiedFilter) => string;
  canAddAlbum: boolean;
  pendingAlbumIds: Record<string, boolean>;
  onAlbumAction: (album: AlbumActionTarget) => Promise<void>;
  renderSongMenu: (song: SearchItem, queueItems: QueueMenuItem[]) => ReactNode;
  onArtistFeedback: (
    artist: ArtistFeedbackSource,
    action: ArtistFeedbackAction,
    options?: Parameters<ReturnType<typeof useArtistTasteFeedback>["submitFeedback"]>[2],
  ) => Promise<boolean>;
  artistFeedbackLookup: ReturnType<typeof useArtistTasteFeedback>["lookup"];
  displayedResults: SearchResultItem[];
  albumViewMode: "grid" | "list";
  libraryLookup: ArtistsInLibrary;
  tagViewMode: string;
  tagGridColumns: number;
  showLoadMore: boolean;
  sentinelRef: { current: HTMLDivElement | null };
}) {
  if (isEmpty) {
    if (catalogFailed) return null;
    return (
      <StatePanel
        icon={<Music className="artist-icon-lg" />}
        title="No results found"
        message={emptyMessage}
      />
    );
  }

  let resultsContent: ReactNode;
  if (isLabelTab) {
    resultsContent = <SearchLabelResults labels={labels} />;
  } else if (isUnifiedSearch) {
    resultsContent = (
      <div className="search-page__unified">
        <SearchUnifiedResults
          sections={sections}
          filter={activeFilter}
          query={trimmedQuery}
          filterPath={filterPath}
          canAddAlbum={canAddAlbum}
          pendingAlbumIds={pendingAlbumIds}
          onAlbumAction={onAlbumAction}
          renderSongMenu={renderSongMenu}
          onArtistFeedback={onArtistFeedback}
          artistFeedbackLookup={artistFeedbackLookup}
        />
      </div>
    );
  } else if (isAlbumSearch) {
    resultsContent = (
      <SearchAlbumResults
        albums={displayedResults.filter(isSearchAlbum)}
        canAddAlbum={canAddAlbum}
        pendingAlbumIds={pendingAlbumIds}
        onAlbumAction={onAlbumAction}
        viewMode={albumViewMode}
      />
    );
  } else {
    resultsContent = (
      <SearchArtistResults
        artists={displayedResults}
        libraryLookup={libraryLookup}
        onArtistFeedback={onArtistFeedback}
        artistFeedbackLookup={artistFeedbackLookup}
        variant={isTagSearch ? tagViewMode : "square"}
        gridColumns={isTagSearch && tagViewMode === "grid" ? tagGridColumns : undefined}
      />
    );
  }

  return (
    <>
      {resultsContent}
      {showLoadMore && (
        <div ref={sentinelRef} className="search-load-more">
          <span className="search-load-more__inner">
            <DotLoader size="xl" label={null} />
            Loading...
          </span>
        </div>
      )}
    </>
  );
}

function useSearchDisplayResults({
  isAlbumSearch,
  isTagSearch,
  results,
  albumReleaseTab,
  tagFilterTerm,
}: {
  isAlbumSearch: boolean;
  isTagSearch: boolean;
  results: SearchResultItem[];
  albumReleaseTab: string;
  tagFilterTerm: string;
}) {
  const albumResultsForTab = useMemo(() => {
    if (!isAlbumSearch) return results;
    return results.filter((album) => matchesAlbumReleaseTab(album, albumReleaseTab));
  }, [albumReleaseTab, isAlbumSearch, results]);

  const tagArtists = useMemo(() => {
    if (!isTagSearch) return [];
    const normalizedSearch = tagFilterTerm.trim().toLowerCase();
    return normalizedSearch
      ? results.filter((artist) => getArtistName(artist).toLowerCase().includes(normalizedSearch))
      : results;
  }, [isTagSearch, tagFilterTerm, results]);

  if (isTagSearch) return tagArtists;
  if (isAlbumSearch) return albumResultsForTab;
  return results;
}

function useSearchInfiniteScroll({
  sentinelRef,
  enabled,
  loading,
  loadingMore,
  hasMore,
  fetchNextPage,
}: {
  sentinelRef: { current: HTMLDivElement | null };
  enabled: boolean;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  fetchNextPage: () => Promise<unknown>;
}) {
  const loadMore = useCallback(async () => {
    if (loading || loadingMore || !hasMore) return;
    try {
      await fetchNextPage();
    } catch (err) {
      console.warn("Failed to load more search results:", err);
    }
  }, [hasMore, loading, loadingMore, fetchNextPage]);

  useEffect(() => {
    const element = sentinelRef.current;
    if (!element || !enabled) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) void loadMore();
      },
      { rootMargin: "200px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [enabled, loadMore, sentinelRef]);
}

function useSearchSections({
  isUnifiedSearch,
  rawUnifiedResults,
  libraryData,
  playlists,
  withAlbumLibraryState,
}: {
  isUnifiedSearch: boolean;
  rawUnifiedResults: ReturnType<typeof useSearchQueries>["rawUnifiedResults"];
  libraryData: ReturnType<typeof useSearchQueries>["libraryQuery"]["data"];
  playlists:
    | NonNullable<ReturnType<typeof useSearchQueries>["playlistsQuery"]["data"]>["playlists"]
    | undefined;
  withAlbumLibraryState: (album: SearchResultItem) => SearchResultItem;
}) {
  const catalogUnavailable = rawUnifiedResults?.status === "unavailable";
  const unifiedResults = useMemo(() => {
    if (!rawUnifiedResults) return null;
    return {
      ...rawUnifiedResults,
      top:
        rawUnifiedResults.top?.type === "album"
          ? withAlbumLibraryState(rawUnifiedResults.top)
          : rawUnifiedResults.top,
      albums: rawUnifiedResults.albums.map(withAlbumLibraryState),
    };
  }, [rawUnifiedResults, withAlbumLibraryState]);

  const libraryResults = useMemo(
    () =>
      isUnifiedSearch && libraryData
        ? { ...libraryData, albums: libraryData.albums.map(withAlbumLibraryState) }
        : null,
    [isUnifiedSearch, libraryData, withAlbumLibraryState],
  );

  const sections = useMemo(
    () =>
      buildSearchSections<SearchResultItem>({
        library: libraryResults,
        catalog: catalogUnavailable ? null : unifiedResults,
        playlists,
      }),
    [catalogUnavailable, libraryResults, playlists, unifiedResults],
  );

  return { catalogUnavailable, sections };
}

function useSearchViewState(trimmedQuery: string, isAlbumSearch: boolean) {
  const [albumViewMode, setAlbumViewMode] = useState(() => readReleaseListViewMode());
  const [albumReleaseTab, setAlbumReleaseTab] = useState("all");
  const [tagFilterTerm, setTagFilterTerm] = useState("");
  const [tagViewMode, setTagViewMode] = useState(
    () => localStorage.getItem("libraryViewMode") || "grid",
  );
  const [tagGridColumns, setTagGridColumns] = useState(() => {
    const saved = parseInt(String(localStorage.getItem("libraryGridColumns")), 10);
    return saved >= 2 && saved <= 10 ? saved : 6;
  });

  const [prevSearchScope, setPrevSearchScope] = useState({ trimmedQuery, isAlbumSearch });
  if (
    prevSearchScope.trimmedQuery !== trimmedQuery ||
    prevSearchScope.isAlbumSearch !== isAlbumSearch
  ) {
    setPrevSearchScope({ trimmedQuery, isAlbumSearch });
    if (isAlbumSearch) setAlbumReleaseTab("all");
  }

  return {
    albumViewMode,
    setAlbumViewMode,
    albumReleaseTab,
    setAlbumReleaseTab,
    tagFilterTerm,
    setTagFilterTerm,
    tagViewMode,
    setTagViewMode,
    tagGridColumns,
    setTagGridColumns,
  };
}

function resolveSearchIsEmpty({
  route,
  sections,
  labelCount,
  displayedCount,
}: {
  route: ReturnType<typeof useSearchRouteParams>;
  sections: ReturnType<typeof buildSearchSections<SearchResultItem>>;
  labelCount: number;
  displayedCount: number;
}) {
  if (route.isLabelTab) return labelCount === 0;
  if (route.isUnifiedSearch) return !hasUnifiedResults(sections, route.activeFilter);
  return displayedCount === 0;
}

function isCatalogFailed(
  route: ReturnType<typeof useSearchRouteParams>,
  unifiedIsError: boolean,
  catalogUnavailable: boolean,
) {
  return (
    route.isUnifiedSearch &&
    !route.isPlaylistTab &&
    !route.isLabelTab &&
    (unifiedIsError || catalogUnavailable)
  );
}

function deriveSearchStatus({
  route,
  queries,
  sections,
  catalogUnavailable,
  displayedCount,
}: {
  route: ReturnType<typeof useSearchRouteParams>;
  queries: ReturnType<typeof useSearchQueries>;
  sections: ReturnType<typeof buildSearchSections<SearchResultItem>>;
  catalogUnavailable: boolean;
  displayedCount: number;
}) {
  const searchUpdating = !route.isUnifiedSearch && queries.catalogQuery.isPlaceholderData;
  const loading = resolveSearchLoading({
    isPlaylistTab: route.isPlaylistTab,
    isLabelTab: route.isLabelTab,
    isUnifiedSearch: route.isUnifiedSearch,
    libraryLoading: queries.libraryQuery.isLoading,
    playlistsLoading: queries.playlistsQuery.isLoading,
    labelsLoading: queries.labelsQuery.isLoading,
    unifiedLoading: queries.unifiedQuery.isLoading,
    catalogLoading: queries.catalogQuery.isLoading,
  });
  const catalogFailed = isCatalogFailed(route, queries.unifiedQuery.isError, catalogUnavailable);
  const error = resolveSearchError({
    isPlaylistTab: route.isPlaylistTab,
    isLabelTab: route.isLabelTab,
    isUnifiedSearch: route.isUnifiedSearch,
    playlistsIsError: queries.playlistsQuery.isError,
    playlistsCount: sections.playlists.length,
    labelsError: queries.labelsQuery.error,
    catalogError: queries.catalogQuery.error,
  });
  const hasMore = !searchUpdating && queries.catalogQuery.hasNextPage === true;
  const showContent = !loading && Boolean(route.query) && !(route.isLabelTab && error);
  const isEmpty = resolveSearchIsEmpty({
    route,
    sections,
    labelCount: queries.labelsQuery.data?.items.length ?? 0,
    displayedCount,
  });
  const showLoadMore = hasMore && (route.isTagSearch || displayedCount >= PAGE_SIZE);
  const pageSubtitle = resolveSearchPageSubtitle({
    isUnifiedSearch: route.isUnifiedSearch,
    isTagSearch: route.isTagSearch,
    isAlbumSearch: route.isAlbumSearch,
    trimmedQuery: route.trimmedQuery,
    displayedCount,
  });
  return {
    searchUpdating,
    loading,
    catalogFailed,
    error,
    hasMore,
    showContent,
    isEmpty,
    showLoadMore,
    pageSubtitle,
  };
}

function SearchResultsMain({
  route,
  view,
  status,
  sections,
  labels,
  canAddAlbum,
  pendingAlbumIds,
  onAlbumAction,
  renderSongMenu,
  onArtistFeedback,
  artistFeedbackLookup,
  displayedResults,
  libraryLookup,
  sentinelRef,
}: {
  route: ReturnType<typeof useSearchRouteParams>;
  view: ReturnType<typeof useSearchViewState>;
  status: ReturnType<typeof deriveSearchStatus>;
  sections: ReturnType<typeof buildSearchSections<SearchResultItem>>;
  labels: LabelSearchItem[];
  canAddAlbum: boolean;
  pendingAlbumIds: Record<string, boolean>;
  onAlbumAction: (album: AlbumActionTarget) => Promise<void>;
  renderSongMenu: (song: SearchItem, queueItems: QueueMenuItem[]) => ReactNode;
  onArtistFeedback: (
    artist: ArtistFeedbackSource,
    action: ArtistFeedbackAction,
    options?: Parameters<ReturnType<typeof useArtistTasteFeedback>["submitFeedback"]>[2],
  ) => Promise<boolean>;
  artistFeedbackLookup: ReturnType<typeof useArtistTasteFeedback>["lookup"];
  displayedResults: SearchResultItem[];
  libraryLookup: ArtistsInLibrary;
  sentinelRef: { current: HTMLDivElement | null };
}) {
  const tagGridCols =
    route.isTagSearch && view.tagViewMode === "grid" ? view.tagGridColumns : undefined;

  return (
    <>
      {status.error && (
        <StatePanel
          role="alert"
          icon={<AlertCircle />}
          title="Couldn’t load results"
          message={status.error}
        />
      )}

      {status.loading && (
        <SkeletonStatus label="Loading results">
          <SkeletonSearchResults
            mode={resolveSearchSkeletonMode({
              isUnifiedSearch: route.isUnifiedSearch,
              isAlbumSearch: route.isAlbumSearch,
              isTagSearch: route.isTagSearch,
              activeFilter: route.activeFilter,
              tagViewMode: view.tagViewMode,
            })}
            gridColumns={tagGridCols}
          />
        </SkeletonStatus>
      )}

      {status.showContent && (
        <div
          className={status.searchUpdating ? "query-pending" : undefined}
          aria-busy={status.searchUpdating || undefined}
        >
          <SearchResultsBody
            isEmpty={status.isEmpty}
            catalogFailed={status.catalogFailed}
            emptyMessage={resolveSearchEmptyMessage(
              route.isAlbumSearch,
              route.isTagSearch,
              route.trimmedQuery,
            )}
            isUnifiedSearch={route.isUnifiedSearch}
            isLabelTab={route.isLabelTab}
            isAlbumSearch={route.isAlbumSearch}
            isTagSearch={route.isTagSearch}
            sections={sections}
            labels={labels}
            activeFilter={route.activeFilter}
            trimmedQuery={route.trimmedQuery}
            filterPath={route.filterPath}
            canAddAlbum={canAddAlbum}
            pendingAlbumIds={pendingAlbumIds}
            onAlbumAction={onAlbumAction}
            renderSongMenu={renderSongMenu}
            onArtistFeedback={onArtistFeedback}
            artistFeedbackLookup={artistFeedbackLookup}
            displayedResults={displayedResults}
            albumViewMode={view.albumViewMode}
            libraryLookup={libraryLookup}
            tagViewMode={view.tagViewMode}
            tagGridColumns={view.tagGridColumns}
            showLoadMore={status.showLoadMore}
            sentinelRef={sentinelRef}
          />
        </div>
      )}
    </>
  );
}

function SearchResults() {
  const route = useSearchRouteParams();
  useDocumentTitle(route.pageTitle);

  const view = useSearchViewState(route.trimmedQuery, route.isAlbumSearch);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const { hasPermission } = useAuth();
  const { lookup: artistFeedbackLookup, submitFeedback } = useArtistTasteFeedback();
  const { isGenreBlocked, setGenreBlocked, pendingGenre } = useBlockedGenres();
  const tagBlocked = route.tagName ? isGenreBlocked(route.tagName) : false;

  const queries = useSearchQueries(route);
  const { pendingAlbumIds, withAlbumLibraryState, handleAlbumAction } = useSearchAlbumLibraryStatus(
    { catalogQueryKey: queries.catalogQueryKey, statusAlbums: queries.statusAlbums },
  );
  const { catalogUnavailable, sections } = useSearchSections({
    isUnifiedSearch: route.isUnifiedSearch,
    rawUnifiedResults: queries.rawUnifiedResults,
    libraryData: queries.libraryQuery.data,
    playlists: queries.playlistsQuery.data?.playlists,
    withAlbumLibraryState,
  });

  const results = useMemo(
    () =>
      route.isAlbumSearch ? queries.rawResults.map(withAlbumLibraryState) : queries.rawResults,
    [route.isAlbumSearch, queries.rawResults, withAlbumLibraryState],
  );
  const libraryLookup = useSearchLibraryLookup(route.isAlbumSearch, route.isUnifiedSearch, results);
  const displayedResults = useSearchDisplayResults({
    isAlbumSearch: route.isAlbumSearch,
    isTagSearch: route.isTagSearch,
    results,
    albumReleaseTab: view.albumReleaseTab,
    tagFilterTerm: view.tagFilterTerm,
  });
  const renderSongMenu = useSearchSongMenu();
  const handleArtistFeedback = useCallback(
    (
      artist: ArtistFeedbackSource,
      action: ArtistFeedbackAction,
      options: Parameters<typeof submitFeedback>[2] = {},
    ) => submitFeedback(artist, action, options),
    [submitFeedback],
  );

  const tint = useCollectionTint(
    route.isUnifiedSearch && sections.top ? topResultArtwork(sections.top) : null,
  );
  const status = deriveSearchStatus({
    route,
    queries,
    sections,
    catalogUnavailable,
    displayedCount: displayedResults.length,
  });

  useSearchInfiniteScroll({
    sentinelRef,
    enabled: status.showContent && !status.isEmpty && status.showLoadMore,
    loading: status.loading,
    loadingMore: queries.catalogQuery.isFetchingNextPage,
    hasMore: status.hasMore,
    fetchNextPage: queries.catalogQuery.fetchNextPage,
  });

  return (
    <div className="search-page" style={tint ? { "--collection-tint": tint } : undefined}>
      <SearchPageHeader
        pageTitle={route.pageTitle}
        pageSubtitle={status.pageSubtitle}
        tagName={route.tagName}
        tagBlocked={tagBlocked}
        pendingGenre={pendingGenre}
        onToggleBlockGenre={setGenreBlocked}
        isTagSearch={route.isTagSearch}
        tagFilterTerm={view.tagFilterTerm}
        tagViewMode={view.tagViewMode}
        tagGridColumns={view.tagGridColumns}
        onTagFilterTermChange={view.setTagFilterTerm}
        onTagViewModeChange={view.setTagViewMode}
        onTagGridColumnsChange={view.setTagGridColumns}
        isUnifiedSearch={route.isUnifiedSearch}
        trimmedQuery={route.trimmedQuery}
        activeFilter={route.activeFilter}
        onUpdateUnifiedFilter={route.updateUnifiedFilter}
        catalogFailed={status.catalogFailed}
        loading={status.loading}
        onRetryUnified={() => void queries.unifiedQuery.refetch()}
        isAlbumSearch={route.isAlbumSearch}
        albumReleaseTab={view.albumReleaseTab}
        albumSort={route.albumSort}
        albumViewMode={view.albumViewMode}
        displayedCount={displayedResults.length}
        onReleaseTabChange={view.setAlbumReleaseTab}
        onAlbumSortChange={route.updateAlbumSort}
        onAlbumViewModeChange={view.setAlbumViewMode}
      />

      <SearchResultsMain
        route={route}
        view={view}
        status={status}
        sections={sections}
        labels={queries.labelsQuery.data?.items ?? []}
        canAddAlbum={hasPermission("addAlbum")}
        pendingAlbumIds={pendingAlbumIds}
        onAlbumAction={handleAlbumAction}
        renderSongMenu={renderSongMenu}
        onArtistFeedback={handleArtistFeedback}
        artistFeedbackLookup={artistFeedbackLookup}
        displayedResults={displayedResults}
        libraryLookup={libraryLookup}
        sentinelRef={sentinelRef}
      />
    </div>
  );
}

export default function SearchResultsPage() {
  const [searchParams] = useSearchParams();
  const type = searchParams.get("type");
  if (type === "trending") return <Navigate to="/discover/trending" replace />;
  if (type === "recommended") {
    const tag = searchParams.get("tag");
    return <Navigate to={tag ? recommendedListPath({ genre: tag }) : RECOMMENDED_PATH} replace />;
  }
  return <SearchResults />;
}
