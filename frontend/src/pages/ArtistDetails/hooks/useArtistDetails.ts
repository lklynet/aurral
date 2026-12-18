import { useMemo } from "react";
import { skipToken, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { artistsClient } from "../../../utils/api/clients/artists.ts";
import {
  artistSimilarQueryOptions,
  getArtistCover,
  type ArtistDetailsResponse,
} from "../../../utils/api/endpoints/artists.ts";
import { lookupArtistInLibrary } from "../../../utils/api/endpoints/library.ts";
import { queryClient, queryKeys } from "../../../queryClient.ts";
import { resolveAuthenticatedApiAssetUrl } from "../../../utils/api/core.ts";
import { getApiErrorMessage } from "../../../utils/api/errors.ts";
import { emptyArtistShape } from "../constants";
import type { ArtistCoverImage } from "../utils";

export type ArtistDetails = Partial<ArtistDetailsResponse>;
type LibraryLookup = Awaited<ReturnType<typeof lookupArtistInLibrary>>;
type LibraryAlbums = LibraryLookup["albums"];
export type LibraryAlbumEntry = LibraryAlbums[number];
export type OwnedAlbum = LibraryLookup["ownedAlbums"][number];
export type OwnedTrack = LibraryLookup["ownedTracks"][number];
export type AppearsOnTrack = LibraryLookup["appearsOnTracks"][number];

const APPEARS_ON_PAGE_SIZE = 24;
const SIMILAR_ARTIST_LIMIT = 10;
const EMPTY_LIBRARY_ALBUMS: LibraryAlbums = [];
const EMPTY_OWNED_ALBUMS: OwnedAlbum[] = [];
const EMPTY_OWNED_TRACKS: OwnedTrack[] = [];
const EMPTY_APPEARS_ON_TRACKS: AppearsOnTrack[] = [];
const EMPTY_SIMILAR_ARTISTS: never[] = [];

const artistCoverImagesOf = (
  cover: { images?: ArtistCoverImage[] } | undefined,
  seedImage: string | null,
  libraryId?: string | null,
): ArtistCoverImage[] => {
  if (libraryId) {
    const image = resolveAuthenticatedApiAssetUrl(
      `/api/library/artists/${encodeURIComponent(libraryId)}/cover`,
    );
    return [{ image, front: true }];
  }
  if (cover?.images?.length) return cover.images;
  return seedImage ? [{ image: seedImage, front: true }] : [];
};

function resolveArtistCoverSource(
  coverData: { images: ArtistCoverImage[] } | undefined,
  inlineCoverImages: ArtistCoverImage[],
) {
  if (coverData?.images.length) return coverData;
  if (inlineCoverImages.length) return { images: inlineCoverImages };
  return undefined;
}

function buildInitialAppearsOn(details: ArtistDetailsResponse | undefined) {
  if (!details) return undefined;
  return {
    pages: [
      {
        items: details["appears-on-release-groups"],
        offset: 0,
        hasMore: details["appears-on-has-more"] === true,
      },
    ],
    pageParams: [[] as string[]],
  };
}

function useArtistLookup(mbid: string | undefined, artistName: string | undefined) {
  return useQuery({
    queryKey: queryKeys.libraryLookupDetails(mbid),
    queryFn: mbid
      ? async ({ signal }) => {
          const lookup = await lookupArtistInLibrary(mbid, { signal, artistName });
          queryClient.setQueryData(queryKeys.libraryLookup(mbid), lookup.exists);
          return lookup;
        }
      : skipToken,
    staleTime: 15_000,
  });
}

function useArtistSupplementalQueries({
  mbid,
  artistName,
  detailsReady,
  inlineCoverImages,
  inlineSimilar,
  similar,
  libraryMbid,
}: {
  mbid: string | undefined;
  artistName: string | undefined;
  detailsReady: boolean;
  inlineCoverImages: ArtistCoverImage[];
  inlineSimilar: ArtistDetailsResponse["similar"];
  similar: boolean;
  libraryMbid: string | undefined;
}) {
  const libraryQuery = useArtistLookup(libraryMbid, artistName);

  const needsCoverFallback =
    Boolean(mbid) &&
    detailsReady &&
    inlineCoverImages.length === 0 &&
    !libraryQuery.isPending &&
    !libraryQuery.data?.libraryArtistId;
  const coverQuery = useQuery({
    queryKey: queryKeys.artistCover(mbid),
    queryFn: mbid ? () => getArtistCover(mbid, artistName) : skipToken,
    enabled: needsCoverFallback,
    staleTime: Infinity,
  });

  const needsSimilarFallback =
    Boolean(mbid) && similar && detailsReady && inlineSimilar.length === 0;
  const similarQuery = useQuery({
    ...artistSimilarQueryOptions(mbid ?? "", "", SIMILAR_ARTIST_LIMIT),
    enabled: needsSimilarFallback,
  });

  return { coverQuery, similarQuery, libraryQuery, needsSimilarFallback };
}

function useArtistDetailsQueries(
  mbid: string | undefined,
  artistNameFromNav: string | undefined,
  similar: boolean,
  libraryMbid: string | undefined,
) {
  const param = { mbid: encodeURIComponent(mbid ?? "") };
  const lookupKey = queryKeys.libraryLookupDetails(libraryMbid);

  const detailsQuery = useQuery({
    queryKey: queryKeys.artistDetails(mbid, {
      mode: "discography",
      appearsOnLimit: APPEARS_ON_PAGE_SIZE,
    }),
    queryFn: mbid
      ? async ({ signal }) => {
          const data = await parseResponse(
            artistsClient[":mbid"].$get(
              {
                param,
                query: {
                  artistName: artistNameFromNav || undefined,
                  mode: "discography",
                  appearsOnLimit: String(APPEARS_ON_PAGE_SIZE),
                },
              },
              { init: { signal, cache: "no-cache" } },
            ),
          );
          queryClient.setQueryData(queryKeys.artistAppearsOn(mbid), {
            pages: [
              {
                items: data["appears-on-release-groups"],
                offset: 0,
                hasMore: data["appears-on-has-more"] === true,
              },
            ],
            pageParams: [[] as string[]],
          });
          return data;
        }
      : skipToken,
    staleTime: 5 * 60_000,
  });

  const details = detailsQuery.data;
  const inlineCoverImages = details?.images ?? [];
  const inlineSimilar = details?.similar ?? [];
  const initialAppearsOn = useMemo(() => buildInitialAppearsOn(details), [details]);

  const appearsOnQuery = useInfiniteQuery({
    queryKey: queryKeys.artistAppearsOn(mbid),
    initialPageParam: [] as string[],
    queryFn: mbid
      ? ({ pageParam, signal }) =>
          parseResponse(
            artistsClient[":mbid"]["appears-on"].$post(
              {
                param,
                json: {
                  offset: pageParam.length,
                  limit: APPEARS_ON_PAGE_SIZE,
                  excludeIds: pageParam,
                },
              },
              { init: { signal } },
            ),
          )
      : skipToken,
    getNextPageParam: (lastPage, _pages, lastPageParam) =>
      lastPage.hasMore && lastPage.items.length
        ? [...lastPageParam, ...lastPage.items.map(({ id }) => id)]
        : undefined,
    ...(initialAppearsOn && { initialData: initialAppearsOn }),
    initialDataUpdatedAt: detailsQuery.dataUpdatedAt || undefined,
    enabled: false,
    staleTime: 5 * 60_000,
  });

  const supplemental = useArtistSupplementalQueries({
    mbid,
    artistName: details?.name || artistNameFromNav,
    detailsReady: detailsQuery.isSuccess,
    inlineCoverImages,
    inlineSimilar,
    similar,
    libraryMbid,
  });

  return {
    lookupKey,
    detailsQuery,
    appearsOnQuery,
    inlineCoverImages,
    inlineSimilar,
    ...supplemental,
  };
}

function buildLibraryLookupSummary(
  lookup: Awaited<ReturnType<typeof lookupArtistInLibrary>> | undefined,
  libraryPending: boolean,
  inLibrary: boolean | undefined,
) {
  if (!lookup) {
    return {
      existsInLibrary: inLibrary === true,
      loadingLibrary: libraryPending && inLibrary === undefined,
      loadingLibraryLookup: libraryPending,
      libraryArtist: null,
      libraryArtistId: null,
      libraryAlbums: EMPTY_LIBRARY_ALBUMS,
      ownedAlbums: EMPTY_OWNED_ALBUMS,
      ownedTracks: EMPTY_OWNED_TRACKS,
      appearsOnTracks: EMPTY_APPEARS_ON_TRACKS,
    };
  }
  return {
    existsInLibrary: lookup.exists,
    loadingLibrary: libraryPending && inLibrary === undefined,
    loadingLibraryLookup: libraryPending,
    libraryArtist: lookup.exists ? lookup.artist : null,
    libraryArtistId: lookup.libraryArtistId ?? null,
    libraryAlbums: lookup.exists ? lookup.albums : EMPTY_LIBRARY_ALBUMS,
    ownedAlbums: lookup.ownedAlbums,
    ownedTracks: lookup.ownedTracks,
    appearsOnTracks: lookup.appearsOnTracks,
  };
}

const ARTIST_DETAILS_DEFAULTS = {
  seedImage: null as string | null,
  similar: false,
};

function resolveAppearsOnReleaseGroups(
  appearsOnPages:
    | Array<{ items: NonNullable<ArtistDetails["appears-on-release-groups"]> }>
    | undefined,
  details: ArtistDetails | undefined,
) {
  return (
    appearsOnPages?.flatMap((page) => page.items) ?? details?.["appears-on-release-groups"] ?? []
  );
}

function resolveSimilarState<TInline, TFallback>({
  inlineSimilar,
  similarData,
  similar,
  detailsPending,
  needsSimilarFallback,
  similarPending,
}: {
  inlineSimilar: TInline[];
  similarData: { artists?: TFallback[] } | undefined;
  similar: boolean;
  detailsPending: boolean;
  needsSimilarFallback: boolean;
  similarPending: boolean;
}) {
  const similarArtists =
    inlineSimilar.length > 0 ? inlineSimilar : (similarData?.artists ?? EMPTY_SIMILAR_ARTISTS);
  const loadingSimilar = similar && (detailsPending || (needsSimilarFallback && similarPending));
  return { similarArtists, loadingSimilar };
}

export function useArtistDetails(
  mbid: string | undefined,
  artistNameFromNav: string | undefined,
  rawOptions: {
    inLibrary?: boolean;
    seedImage?: string | null;
    similar?: boolean;
    libraryMbid?: string;
  } = {},
) {
  const { inLibrary, seedImage, similar } = { ...ARTIST_DETAILS_DEFAULTS, ...rawOptions };
  const {
    lookupKey,
    detailsQuery,
    appearsOnQuery,
    coverQuery,
    similarQuery,
    libraryQuery,
    inlineCoverImages,
    inlineSimilar,
    needsSimilarFallback,
  } = useArtistDetailsQueries(mbid, artistNameFromNav, similar, rawOptions.libraryMbid ?? mbid);

  const details = detailsQuery.data;
  const appearsOnPages = appearsOnQuery.data?.pages;
  const libraryName = libraryQuery.data?.artist?.name;
  const artist = useMemo<ArtistDetails | null>(() => {
    if (!mbid) return null;
    const appearsOn = resolveAppearsOnReleaseGroups(appearsOnPages, details);
    const name = details?.name || artistNameFromNav || libraryName || "Loading artist";
    return {
      id: mbid,
      name,
      "sort-name": name,
      ...emptyArtistShape,
      "release-groups": [],
      ...details,
      "appears-on-release-groups": appearsOn,
    };
  }, [appearsOnPages, artistNameFromNav, details, libraryName, mbid]);

  const detailsError = detailsQuery.isError && !details ? detailsQuery.error : null;
  const resolvedCover = resolveArtistCoverSource(coverQuery.data, inlineCoverImages);
  const { similarArtists, loadingSimilar } = resolveSimilarState({
    inlineSimilar,
    similarData: similarQuery.data,
    similar,
    detailsPending: detailsQuery.isPending,
    needsSimilarFallback,
    similarPending: similarQuery.isPending,
  });

  return {
    artist,
    error: detailsError ? getApiErrorMessage(detailsError, "Failed to fetch artist details") : null,
    loadingReleases: detailsQuery.isPending,
    loadingAppearsOn: detailsQuery.isPending,
    appearsOn: appearsOnQuery,
    coverImages: artistCoverImagesOf(resolvedCover, seedImage, libraryQuery.data?.libraryArtistId),
    refreshCover: async () => {
      if (!mbid) return;
      const cover = await getArtistCover(mbid, details?.name || artistNameFromNav, true).catch(
        () => ({ images: [] }),
      );
      queryClient.setQueryData(queryKeys.artistCover(mbid), cover);
    },
    similarArtists,
    loadingSimilar,
    topTracks: details?.topTracks,
    ...buildLibraryLookupSummary(libraryQuery.data, libraryQuery.isPending, inLibrary),
    refreshLibrary: () => queryClient.invalidateQueries({ queryKey: lookupKey, exact: true }),
  };
}
