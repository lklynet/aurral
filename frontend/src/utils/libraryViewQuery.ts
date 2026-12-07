import { queryOptions } from "@tanstack/react-query";
import {
  fetchLibraryHome,
  fetchLibraryPage,
  getLibraryPage,
  peekPreloadedLibraryHome,
  type LibraryHomeResponse,
  type LibraryPageResponse,
} from "./api/endpoints/library.ts";
import {
  favoriteId,
  normalizeLibraryPages,
  type LibraryAlbum,
  type LibraryArtist,
  type LibraryTrack,
} from "./libraryPageData.ts";
import {
  DEFAULT_LIBRARY_VIEW,
  LIBRARY_VIEWS,
  type LibraryViewId,
} from "../navigation/libraryNavConfig";
import { libraryPreviewData, libraryPreviewFavorites } from "./libraryPreviewData";
import { queryKeys } from "../queryClient.ts";
import {
  isLibraryStatus,
  LIBRARY_STATUSES,
  type LibraryStatus,
} from "../../../lib/libraryStatus.ts";
import type { SelectOption } from "../components/Select.tsx";

export const LIBRARY_PAGE_SIZE = 100;
// Page sizes a Library list offers; the server serves at most 100 a page.
export const LIBRARY_PAGE_SIZES = [25, 50, 100] as const;

const SORTS = [
  { value: "name", label: "Name" },
  { value: "artist", label: "Artist" },
  { value: "newest", label: "Recently added" },
  { value: "played", label: "Recently played" },
  { value: "plays", label: "Most played" },
  { value: "released", label: "Release date" },
] satisfies SelectOption<string>[];

const ARTIST_SORTS = SORTS.filter((sort) => sort.value !== "artist");

const LIBRARY_SORT_OPTIONS: Partial<Record<LibraryViewId, SelectOption<string>[]>> = {
  favorites: [{ value: "favorited", label: "Date favorited" }, ...SORTS],
  albums: SORTS,
  tracks: SORTS,
  artists: ARTIST_SORTS,
  "album-artists": ARTIST_SORTS,
  genres: SORTS.slice(0, 1),
};

export const librarySortOptions = (section: LibraryViewId) => LIBRARY_SORT_OPTIONS[section] ?? [];

export const libraryDefaultSort = (section: LibraryViewId) =>
  librarySortOptions(section)[0]?.value ?? "name";

export const LIBRARY_STATUS_LABELS = {
  monitored: "Monitored",
  unmonitored: "Not monitored",
  missing: "Missing tracks",
} satisfies Record<LibraryStatus, string>;

export const LIBRARY_STATUS_OPTIONS: SelectOption<"" | LibraryStatus>[] = [
  { value: "", label: "All statuses" },
  ...LIBRARY_STATUSES.map((value) => ({ value, label: LIBRARY_STATUS_LABELS[value] })),
];

const HOME_RAIL_SIZE = 20;
const ARTIST_TOP_TRACKS = 10;

export const HOME_ALBUM_RAILS = [
  { title: "Most played", sort: "plays", path: "/library/albums?sort=plays" },
  { title: "Explore", sort: "random", availableOnly: true },
  { title: "Recently added", sort: "newest", path: "/library/albums?sort=newest" },
  { title: "Recently played", sort: "played", path: "/library/albums?sort=played" },
  {
    title: "Recently released",
    sort: "released",
    availableOnly: true,
    path: "/library/albums?sort=released",
  },
] as const satisfies readonly {
  title: string;
  sort: keyof LibraryHomeResponse["rails"];
  availableOnly?: true;
  path?: string;
}[];

const parseRequestedSource = (raw: string | null) => {
  const source = raw?.trim() || "";
  return source === "local" || source.startsWith("friend:") ? source : "";
};

const parsePositivePageIndex = (raw: string | null) => {
  const page = Number(raw);
  return Number.isSafeInteger(page) && page > 1 ? page : 1;
};

export const libraryListParams = (section: LibraryViewId, searchParams: URLSearchParams) => {
  const requestedSort = searchParams.get("sort");
  const requestedSize = Number(searchParams.get("size"));
  const requestedStatus = searchParams.get("status");
  return {
    sort:
      librarySortOptions(section).find((option) => option.value === requestedSort)?.value ??
      libraryDefaultSort(section),
    direction: searchParams.get("dir") === "desc" ? "desc" : "asc",
    pageIndex: parsePositivePageIndex(searchParams.get("page")),
    pageSize: (LIBRARY_PAGE_SIZES as readonly number[]).includes(requestedSize)
      ? requestedSize
      : LIBRARY_PAGE_SIZE,
    artist: section === "tracks" ? searchParams.get("artist") || "" : "",
    status: section !== "genres" && isLibraryStatus(requestedStatus) ? requestedStatus : null,
    source: parseRequestedSource(searchParams.get("source")),
  };
};

const LIBRARY_VIEW_IDS = new Set<string | undefined>(LIBRARY_VIEWS.map((view) => view.id));

const isLibraryViewId = (value: string | undefined): value is LibraryViewId =>
  LIBRARY_VIEW_IDS.has(value);

export const resolveLibrarySection = (routeSection: string | undefined): LibraryViewId =>
  isLibraryViewId(routeSection) ? routeSection : DEFAULT_LIBRARY_VIEW;

export const libraryTabForSection = (section: LibraryViewId | undefined) =>
  section === "home" || section === "album-artists" ? "artists" : section;

type LibraryPage = Parameters<typeof normalizeLibraryPages>[0][number];
type LibraryEntity = LibraryArtist | LibraryAlbum | LibraryTrack;

const FAVORITE_KIND_MAP = {
  artists: "artist",
  albums: "album",
  tracks: "song",
} as const;

const favoriteIdsFromPages = (pages: LibraryPage[]) =>
  new Set(
    (["artists", "albums", "tracks"] as const).flatMap((kind) =>
      pages
        .flatMap((page): LibraryEntity[] => (Array.isArray(page[kind]) ? page[kind] : []))
        .filter((entity) => entity.userFavorite)
        .map((entity) => favoriteId(FAVORITE_KIND_MAP[kind], entity)),
    ),
  );

// The address for a new page size: the page that keeps the first item of the
// current page in view.
export const pageSizeParams = (pageIndex: number, pageSize: number, nextSize: number) => {
  const nextPage = Math.floor(((pageIndex - 1) * pageSize) / nextSize) + 1;
  return {
    size: nextSize === LIBRARY_PAGE_SIZE ? null : nextSize,
    page: nextPage > 1 ? nextPage : null,
  };
};

type LibraryViewRequest = {
  section?: LibraryViewId;
  albumId?: string | null;
  artistId?: string | null;
  pageIndex?: number;
  pageSize?: number;
  query?: string;
  genre?: string;
  status?: LibraryStatus | null;
  artist?: string;
  sort?: string;
  direction?: string;
  source?: string;
};

const fetchLibraryPages = async (
  {
    section,
    albumId,
    artistId,
    pageIndex,
    pageSize: listPageSize = LIBRARY_PAGE_SIZE,
    query,
    genre,
    status,
    artist,
    sort,
    direction,
    source,
  }: LibraryViewRequest,
  signal: AbortSignal,
) => {
  const tab = libraryTabForSection(section);
  const pageSize = LIBRARY_PAGE_SIZE;
  const sourceParam = source || undefined;
  if (albumId) {
    return fetchLibraryPage(
      {
        kind: "tracks",
        albumId,
        page: 1,
        pageSize,
        // An album detail view shows the full tracklist; owned/missing is
        // shown per row.
        availableOnly: false,
      },
      { signal },
    );
  }
  if (artistId) {
    return Promise.all([
      fetchLibraryPage({ kind: "albums", artistId, page: 1, pageSize }, { signal }),
      fetchLibraryPage(
        { kind: "tracks", artistId, page: 1, pageSize, availableOnly: true },
        { signal },
      ),
      fetchLibraryPage(
        {
          kind: "tracks",
          artistId,
          page: 1,
          pageSize: ARTIST_TOP_TRACKS,
          sort: "plays",
          availableOnly: true,
        },
        { signal },
      ),
    ]);
  }
  if (section === "home") {
    return Promise.all([
      ...HOME_ALBUM_RAILS.map((rail) =>
        fetchLibraryPage(
          {
            kind: "albums",
            page: 1,
            pageSize: HOME_RAIL_SIZE,
            sort: rail.sort,
            source: sourceParam,
            availableOnly: "availableOnly" in rail ? rail.availableOnly : undefined,
          },
          { signal },
        ),
      ),
      fetchLibraryPage(
        {
          kind: "tracks",
          page: 1,
          pageSize: 12,
          sort: "newest",
          source: sourceParam,
          availableOnly: true,
        },
        { signal },
      ),
    ]);
  }
  if (section === "favorites") {
    return Promise.all(
      (["artists", "albums", "tracks"] as const).map((kind) =>
        fetchLibraryPage(
          {
            kind,
            page: pageIndex,
            pageSize: listPageSize,
            query,
            genre,
            status,
            sort,
            direction,
            source: sourceParam,
            favorite: true,
            availableOnly: kind === "tracks" ? true : undefined,
          },
          { signal },
        ),
      ),
    );
  }
  return fetchLibraryPage(
    {
      kind: tab,
      page: pageIndex,
      pageSize: listPageSize,
      query,
      genre,
      status,
      artistId: artist || undefined,
      sort,
      direction,
      source: sourceParam,
      // Albums and artists omit the param, so the server shows what can be
      // played and what Aurral is fetching; tracks show playable files.
      availableOnly: tab === "tracks" ? true : undefined,
    },
    { signal },
  );
};

export type LibraryViewLibrary = ReturnType<typeof normalizeLibraryPages>;

export type LibraryViewData = {
  homeData?: LibraryHomeResponse;
  nextData?: LibraryPageResponse | LibraryPageResponse[];
  pageResults?: (LibraryPage & { total?: number })[];
  isPreview?: boolean;
  library?: LibraryViewLibrary;
  favoriteIds?: Set<string>;
};

const finishLibraryHomeView = (
  source: string | undefined,
  home: LibraryHomeResponse,
): LibraryViewData => {
  const library: LibraryViewLibrary = {
    artists: home.artists,
    albums: home.albums,
    tracks: [],
    genres: home.genres,
  };
  const usePreview =
    import.meta.env.DEV &&
    !home.hasItems &&
    !source &&
    library.artists.length === 0 &&
    library.albums.length === 0;
  return {
    homeData: home,
    isPreview: usePreview,
    library: usePreview ? libraryPreviewData : library,
    favoriteIds: usePreview
      ? new Set(libraryPreviewFavorites)
      : favoriteIdsFromPages([{ artists: home.artists, albums: home.albums, tracks: [] }]),
  };
};

const finishLibraryView = (
  {
    query,
    genre,
    status,
    artist,
    source,
  }: Pick<LibraryViewRequest, "query" | "genre" | "status" | "artist" | "source">,
  {
    nextData,
    pageResults,
    library,
    favoriteIds,
  }: Required<Omit<LibraryViewData, "isPreview" | "homeData">>,
): LibraryViewData => {
  const usePreview =
    import.meta.env.DEV &&
    pageResults.every((page) => Number(page.total || 0) === 0) &&
    !query &&
    !genre &&
    !status &&
    !artist &&
    !source &&
    library.artists.length === 0 &&
    library.albums.length === 0 &&
    library.tracks.length === 0;
  return {
    nextData,
    pageResults,
    isPreview: usePreview,
    library: usePreview ? libraryPreviewData : library,
    favoriteIds: usePreview ? new Set(libraryPreviewFavorites) : favoriteIds,
  };
};

type LibraryViewQueryInput = {
  preview?: boolean;
  section?: LibraryViewId;
  albumId?: string | null;
  artistId?: string | null;
  pageIndex?: number;
  pageSize?: number;
  query?: string;
  genre?: string;
  status?: LibraryStatus | null;
  artist?: string;
  sort?: string;
  direction?: string;
  source?: string;
};

const DEFAULT_LIBRARY_LIST_VIEW = {
  section: DEFAULT_LIBRARY_VIEW as LibraryViewId,
  pageIndex: 1,
  pageSize: LIBRARY_PAGE_SIZE,
  query: "",
  genre: "",
  status: null as LibraryStatus | null,
  artist: "",
  sort: "name",
  direction: "asc",
};

function buildLibraryViewSpec(
  input: LibraryViewQueryInput,
): LibraryViewRequest & { preview: boolean } {
  const preview = input.preview ?? false;
  if (input.albumId || input.artistId) {
    return {
      preview,
      albumId: input.albumId || null,
      artistId: input.albumId ? null : input.artistId || null,
    };
  }
  const { albumId: _albumId, artistId: _artistId, source, ...rest } = input;
  return {
    ...DEFAULT_LIBRARY_LIST_VIEW,
    ...rest,
    preview,
    ...(source && { source }),
  };
}

export function libraryViewQueryOptions(input: LibraryViewQueryInput = {}) {
  const view = buildLibraryViewSpec(input);
  const isHome = !view.albumId && !view.artistId && view.section === "home";
  const initialHome = !view.preview && isHome ? peekPreloadedLibraryHome(view.source) : null;
  return queryOptions({
    queryKey: queryKeys.libraryView(view),
    enabled: !view.preview,
    staleTime: 15_000,
    ...(initialHome && {
      initialData: finishLibraryHomeView(view.source, initialHome),
      initialDataUpdatedAt: Date.now(),
    }),
    queryFn: async ({ signal }) => {
      if (isHome) {
        const home = await fetchLibraryHome(
          { source: view.source || undefined, limit: HOME_RAIL_SIZE },
          { signal },
        );
        return finishLibraryHomeView(view.source, home);
      }
      const needsGenres = !view.albumId && !view.artistId;
      const [nextData, genres] = await Promise.all([
        fetchLibraryPages(view, signal),
        needsGenres
          ? getLibraryPage({
              kind: "genres",
              page: 1,
              pageSize: 1,
              ...(view.source && { source: view.source }),
            })
          : Promise.resolve(null),
      ]);
      const pageResults = Array.isArray(nextData) ? nextData : [nextData];
      return finishLibraryView(view, {
        nextData,
        pageResults,
        library: normalizeLibraryPages(genres ? [...pageResults, genres] : pageResults),
        favoriteIds: favoriteIdsFromPages(pageResults),
      });
    },
  });
}
