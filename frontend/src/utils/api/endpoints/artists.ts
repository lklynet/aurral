import { queryOptions } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { apiFetchWithin, createCoverCache } from "../core.ts";
import { RELEASE_PAGE_SIZE } from "../../../../../lib/artistDiscography.ts";
import { artistsClient } from "../clients/artists.ts";
import { queryClient, queryKeys } from "../../../queryClient.ts";

export type ArtistDetailsResponse = InferResponseType<(typeof artistsClient)[":mbid"]["$get"], 200>;
export type ReleaseGroupTrack = InferResponseType<
  (typeof artistsClient)["release-group"][":mbid"]["tracks"]["$get"],
  200
>[number];
export type SimilarArtistsResponse = InferResponseType<
  (typeof artistsClient)[":mbid"]["similar"]["$get"],
  200
>;
type ArtistCoverResponse = InferResponseType<(typeof artistsClient)[":mbid"]["cover"]["$get"], 200>;
type ReleaseGroupCoverResponse = InferResponseType<
  (typeof artistsClient)["release-group"][":mbid"]["cover"]["$get"],
  200
>;
const artistCoverCache = createCoverCache<ArtistCoverResponse>();
const releaseGroupCoverCache = createCoverCache<ReleaseGroupCoverResponse>();
type ArtistVideo = InferResponseType<
  (typeof artistsClient)[":mbid"]["videos"]["$get"],
  200
>["videos"][number];

const YOUTUBE_CHANNEL_URL =
  /^https?:\/\/(?:(?:www|m|music)\.)?youtube\.com\/channel\/(UC[a-zA-Z0-9_-]{22})(?:[/?#]|$)/i;

export function extractYoutubeChannelId(
  artist: Partial<ArtistDetailsResponse> | null | undefined,
): string | undefined {
  if (!artist) return undefined;
  const urls: string[] = [];
  if (Array.isArray(artist.links)) {
    for (const link of artist.links) {
      if (link.target) urls.push(link.target);
    }
  }
  if (Array.isArray(artist.relations)) {
    for (const relation of artist.relations) {
      if (relation.url.resource) urls.push(relation.url.resource);
    }
  }
  for (const url of urls) {
    const match = YOUTUBE_CHANNEL_URL.exec(url);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

const coverFetch = apiFetchWithin(4000);

const getReleaseGroupTracks = (
  mbid: string,
  { release, signal }: { release?: string; signal?: AbortSignal } = {},
) =>
  parseResponse(
    artistsClient["release-group"][":mbid"].tracks.$get(
      { param: { mbid: encodeURIComponent(mbid) }, query: { release: release || undefined } },
      { init: { signal } },
    ),
  );

export const releaseTracksQueryOptions = (mbid: string | null, release?: string) =>
  queryOptions({
    queryKey: queryKeys.releaseGroupTracks(mbid, release),
    queryFn: ({ signal }) => getReleaseGroupTracks(mbid ?? "", { release, signal }),
    enabled: Boolean(mbid),
    staleTime: 5 * 60 * 1000,
  });

export const getReleaseGroupEditions = (mbid: string, { signal }: { signal?: AbortSignal } = {}) =>
  parseResponse(
    artistsClient["release-group"][":mbid"].editions.$get(
      { param: { mbid: encodeURIComponent(mbid) } },
      { init: { signal } },
    ),
  );

export const getArtistPreview = (
  mbid: string | number,
  artistName?: string | null,
  { signal }: { signal?: AbortSignal } = {},
) =>
  parseResponse(
    artistsClient[":mbid"].preview.$get(
      { param: { mbid: encodeURIComponent(mbid) }, query: { artistName: artistName || undefined } },
      { init: { signal } },
    ),
  );

const normalizeCoverPart = (value: string | null | undefined) =>
  String(value || "")
    .trim()
    .toLowerCase();

const releaseGroupCoverCacheKey = (
  mbid: string,
  artistName: string | null | undefined = "",
  albumTitle: string | null | undefined = "",
) => `release-group:${mbid}:${normalizeCoverPart(artistName)}:${normalizeCoverPart(albumTitle)}`;

export const getArtistCover = async (
  mbid: string | number,
  artistName?: string | null,
  refresh = false,
) => {
  const trimmedName = typeof artistName === "string" ? artistName.trim() : "";
  return artistCoverCache.fetch(
    `artist:${mbid}`,
    () =>
      parseResponse(
        artistsClient[":mbid"].cover.$get(
          {
            param: { mbid: encodeURIComponent(mbid) },
            query: {
              artistName: trimmedName || undefined,
              refresh: refresh ? "true" : undefined,
            },
          },
          { fetch: coverFetch },
        ),
      ),
    { bypassCache: refresh },
  );
};

export const getReleaseGroupCover = async (
  mbid: string,
  {
    artistName = "",
    albumTitle = "",
    bypassCache = false,
  }: { artistName?: string; albumTitle?: string; bypassCache?: boolean } = {},
): Promise<ReleaseGroupCoverResponse> =>
  releaseGroupCoverCache.fetch(
    releaseGroupCoverCacheKey(mbid, artistName, albumTitle),
    () =>
      parseResponse(
        artistsClient["release-group"][":mbid"].cover.$get({
          param: { mbid: encodeURIComponent(mbid) },
          query: {
            artistName: artistName.trim() || undefined,
            albumTitle: albumTitle.trim() || undefined,
            refresh: bypassCache ? "true" : undefined,
          },
        }),
      ),
    { bypassCache, shouldCache: (data) => !data.transientError },
  );

export const artistSimilarQueryOptions = (mbid: string, artistName = "", limit = 20) =>
  queryOptions({
    queryKey: queryKeys.artistSimilar(mbid, artistName, limit),
    queryFn: ({ signal }) =>
      parseResponse(
        artistsClient[":mbid"].similar.$get(
          {
            param: { mbid: encodeURIComponent(mbid) },
            query: { limit: String(limit), artistName: artistName.trim() || undefined },
          },
          { init: { signal, cache: "no-cache" } },
        ),
      ),
    staleTime: 5 * 60 * 1000,
  });

export const artistArchiveQueryOptions = (
  mbid: string,
  {
    q = "",
    page = 1,
    size = RELEASE_PAGE_SIZE,
    sort = "date",
    dir = sort === "name" ? "asc" : "desc",
  }: {
    q?: string;
    page?: number;
    size?: number;
    sort?: "date" | "name" | "popularity";
    dir?: "asc" | "desc";
  } = {},
) =>
  queryOptions({
    queryKey: queryKeys.artistArchive(mbid, { q, page, size, sort, dir }),
    queryFn: ({ signal }) =>
      parseResponse(
        artistsClient[":mbid"].archive.$get(
          {
            param: { mbid },
            query: {
              q,
              page: String(page),
              size: size === RELEASE_PAGE_SIZE ? undefined : String(size),
              sort,
              dir,
            },
          },
          { init: { signal } },
        ),
      ),
    staleTime: 5 * 60_000,
  });

export const artistPlaylistsQueryOptions = (mbid: string, artistName: string) =>
  queryOptions({
    queryKey: queryKeys.artistPlaylists(mbid, artistName),
    queryFn: ({ signal }) =>
      parseResponse(
        artistsClient[":mbid"].playlists.$get(
          {
            param: { mbid: encodeURIComponent(mbid) },
            query: { artistName: artistName.trim() || undefined, catalog: "aurral" },
          },
          { init: { signal } },
        ),
      ),
    staleTime: 60 * 60 * 1000,
  });

export const artistShowsQueryOptions = (mbid: string) =>
  queryOptions({
    queryKey: queryKeys.artistShows(mbid),
    queryFn: ({ signal }) =>
      parseResponse(
        artistsClient[":mbid"].shows.$get(
          { param: { mbid: encodeURIComponent(mbid) } },
          { init: { signal } },
        ),
      ),
    staleTime: 60 * 60 * 1000,
  });

export const artistListeningQueryOptions = (mbid: string, artistName: string) =>
  queryOptions({
    queryKey: queryKeys.artistListening(mbid, artistName),
    queryFn: ({ signal }) =>
      parseResponse(
        artistsClient[":mbid"].listening.$get(
          {
            param: { mbid: encodeURIComponent(mbid) },
            query: { artistName: artistName.trim() || undefined },
          },
          { init: { signal } },
        ),
      ),
    staleTime: 5 * 60 * 1000,
  });

export async function getArtistVideos(
  mbid: string,
  artistName: string,
  {
    trackTitle,
    channelId,
    limit,
    signal,
  }: {
    trackTitle?: string;
    channelId?: string;
    limit?: number;
    signal?: AbortSignal;
  } = {},
): Promise<{ videos: ArtistVideo[]; failed: boolean }> {
  signal?.throwIfAborted();
  try {
    const data = await parseResponse(
      artistsClient[":mbid"].videos.$get(
        {
          param: { mbid: encodeURIComponent(mbid) },
          query: {
            artistName,
            trackTitle: trackTitle || undefined,
            channelId: channelId || undefined,
            limit: limit != null ? String(limit) : undefined,
          },
        },
        { init: { signal } },
      ),
    );
    signal?.throwIfAborted();
    return { videos: data.videos, failed: false };
  } catch {
    signal?.throwIfAborted();
    return { videos: [], failed: true };
  }
}

export const updateArtistOverrides = async (
  mbid: string,
  {
    musicbrainzId = null,
    deezerArtistId = null,
  }: { musicbrainzId?: string | null; deezerArtistId?: string | null } = {},
) => {
  const result = await parseResponse(
    artistsClient[":mbid"].overrides.$put({
      param: { mbid: encodeURIComponent(mbid) },
      json: { musicbrainzId, deezerArtistId },
    }),
  );
  queryClient.setQueryData(queryKeys.artistOverrides(mbid), result);
  await queryClient.invalidateQueries({ queryKey: queryKeys.artistDetailsPrefix });
  await queryClient.invalidateQueries({ queryKey: queryKeys.artistSimilarPrefix });
  await queryClient.invalidateQueries({ queryKey: queryKeys.artistAppearsOn(mbid) });
  await queryClient.invalidateQueries({ queryKey: queryKeys.artistArchive(mbid) });
  await queryClient.invalidateQueries({ queryKey: queryKeys.artistPlaylistsPrefix });
  return result;
};
