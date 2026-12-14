import { queryKeys } from "../queryClient.ts";
import { MainScrollContext } from "../contexts/mainScrollContext.ts";
import { useInfiniteQuery } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { use, useEffect, useMemo, useRef, useState } from "react";
import { artistMatchKeys, matchesArtistKeys } from "../../../lib/artistMatch.ts";
import { useAuth } from "../contexts/AuthContext";
import { discoveryClient } from "../utils/api/clients/discovery";
import type { DiscoverArtist, DiscoverData } from "../utils/discoverUtils";

const PAGE_SIZE = 36;
type Page = InferResponseType<typeof discoveryClient.explore.$get, 200>;

export function matchesGenre(artist: DiscoverArtist, genre: string) {
  const match = (tag: string) => tag.toLowerCase().includes(genre.toLowerCase());
  return artist.matchedTags.some(match) || artist.tags.some(match);
}

function collectArtists(
  data: DiscoverData | null,
  pages: Page[],
  genre: string,
  hidden: Set<string>,
) {
  const seen = new Set<string>();
  const consumed = new Set(pages.flatMap((page) => page.consumed));
  const artists: DiscoverArtist[] = [];
  let empty = 0;
  function append(list: DiscoverArtist[]) {
    const start = artists.length;
    for (const artist of list) {
      if (
        (genre && !matchesGenre(artist, genre)) ||
        matchesArtistKeys(artist, hidden) ||
        matchesArtistKeys(artist, seen)
      )
        continue;
      artists.push(artist);
      for (const key of artistMatchKeys(artist)) seen.add(key);
    }
    empty = start === artists.length ? empty + 1 : 0;
  }
  append(data?.recommendations ?? []);
  for (const seed of data?.basedOn ?? []) for (const key of artistMatchKeys(seed)) seen.add(key);
  for (const page of pages) append(page.recommendations);
  const seeds: string[] = [];
  for (const artist of artists) {
    if (artist.id && !consumed.has(artist.id)) seeds.push(artist.id);
    if (seeds.length === 12) break;
  }
  return { artists, next: { seeds, position: artists.length }, empty };
}

export function useExploreArtists(data: DiscoverData | null, genre: string, hidden: Set<string>) {
  const { user, hasFeature } = useAuth();
  const scroller = use(MainScrollContext);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const sentinel = useRef<HTMLDivElement>(null);
  const initial = useMemo(() => collectArtists(data, [], genre, hidden), [data, genre, hidden]);
  const query = useInfiniteQuery({
    queryKey: [
      ...queryKeys.exploreArtists(user?.id),
      data?.discoveryRunId ?? data?.lastUpdated,
      genre,
    ],
    enabled: false,
    retry: false,
    initialPageParam: initial.next,
    queryFn: ({ pageParam, signal }) =>
      parseResponse(
        discoveryClient.explore.$get(
          {
            query: {
              seeds: pageParam.seeds.join(","),
              position: hasFeature("discoveryPosition") ? String(pageParam.position) : undefined,
            },
          },
          { init: { signal } },
        ),
      ),
    getNextPageParam: (_, pages) => {
      const { next } = collectArtists(data, pages, genre, hidden);
      return next.seeds.length ? next : undefined;
    },
  });
  const pages = query.data?.pages;
  const {
    artists,
    next: { seeds },
    empty,
  } = useMemo(
    () => (pages ? collectArtists(data, pages, genre, hidden) : initial),
    [data, pages, genre, hidden, initial],
  );
  const more = artists.length > limit;
  const { fetchNextPage, isFetching, isError } = query;
  const manual = !more && (isError || empty >= 3);
  const observe = !isFetching && !manual && (more || seeds.length > 0);
  useEffect(() => {
    if (!observe || !sentinel.current) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        observer.disconnect();
        if (more) setLimit((count) => count + PAGE_SIZE);
        else void fetchNextPage({ cancelRefetch: false });
      },
      { root: scroller?.current, rootMargin: "0px 0px 500px" },
    );
    observer.observe(sentinel.current);
    return () => observer.disconnect();
  }, [observe, more, limit, fetchNextPage, pages, scroller]);
  return {
    artists,
    limit,
    sentinel,
    isFetching,
    isError,
    manual: manual && seeds.length > 0,
    fetchNextPage,
  };
}
