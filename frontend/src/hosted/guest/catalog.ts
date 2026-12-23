import * as v from "valibot";
import { selectBestArtistImage } from "../../../../lib/imageRanking.ts";
import { queryClient } from "../../queryClient.ts";
import {
  type NormalizedArtist,
  type NormalizedAlbum,
  albumSchema,
  artistDetailSchema,
  editorialIndexSchema,
  editorialTracksSchema,
  type EditorialEntry,
  genreSchema,
  labelDetailSchema,
  playlistIndexSchema,
  searchAlbumItemSchema,
  searchArtistItemSchema,
  searchLabelItemSchema,
  searchTrackItemSchema,
  toAlbumSearchItem,
  toNormalizedAlbum,
  toNormalizedArtist,
  toNormalizedGenre,
  toNormalizedLabelDetail,
  toNormalizedSearchArtist,
  toNormalizedSearchLabel,
  toNormalizedSearchTrack,
} from "../../../../lib/metadataMappers.ts";
import { parseSearchQuery } from "../../../../lib/searchText.ts";
import {
  artistNamesMatch,
  rankAlbumCandidates,
  scoreTextMatch,
} from "../../../../lib/metadataRanking.ts";
import {
  applyReleaseTypeFilter,
  buildCatalogFromRaw,
  sortAlbumSearchItems,
  toAlbum,
} from "../../../../lib/catalogSearch.ts";
import { HTTPException } from "hono/http-exception";

const documentKey = (path: string) => ["publicCatalog", path] as const;
export const cachedArtist = (id: string) =>
  queryClient.getQueryData<NormalizedArtist>(documentKey("artist/" + id));
export const cachedAlbum = (id: string) =>
  queryClient.getQueryData<NormalizedAlbum>(documentKey("album/" + id));

export function trackArtwork(
  albumMbid?: string | null,
  artistMbid?: string | null,
  artworkUrl?: string | null,
) {
  if (artworkUrl) return artworkUrl;
  if (albumMbid)
    return (
      cachedAlbum(albumMbid)?.cover ||
      `/api/artists/release-group/${encodeURIComponent(albumMbid)}/cover/image`
    );
  if (artistMbid)
    return (
      selectBestArtistImage(cachedArtist(artistMbid)?.images)?.url ||
      `/api/artists/${encodeURIComponent(artistMbid)}/image`
    );
  return null;
}

export function catalogDocument<T>(path: string, schema: v.GenericSchema<unknown, T>) {
  return queryClient.fetchQuery({
    queryKey: documentKey(path),
    queryFn: async ({ signal }) => {
      const res = await fetch("/catalog/" + path, {
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
      });
      if (res.status === 404 && path === "editorial") return v.parse(schema, null);
      if (!res.ok)
        throw new HTTPException(res.status === 404 || res.status === 429 ? res.status : 502);
      return v.parse(schema, await res.json());
    },
    staleTime: 10 * 60_000,
    gcTime: 15 * 60_000,
    retry: false,
  });
}

const artistDoc = v.pipe(artistDetailSchema, v.transform(toNormalizedArtist));
const albumDoc = v.pipe(albumSchema, v.transform(toNormalizedAlbum));
const genreDoc = v.pipe(genreSchema, v.transform(toNormalizedGenre));
const labelDoc = v.pipe(labelDetailSchema, v.transform(toNormalizedLabelDetail));

export const artist = (id: string) =>
  catalogDocument("artist/" + encodeURIComponent(id), artistDoc);
export const artistPhoto = async (id: string) =>
  selectBestArtistImage((await artist(id)).images)?.url;
export const album = (id: string) => catalogDocument("album/" + encodeURIComponent(id), albumDoc);
export const genre = (id: string) => catalogDocument("genre/" + encodeURIComponent(id), genreDoc);
export const label = (id: string, query: URLSearchParams) =>
  catalogDocument("label/" + encodeURIComponent(id) + "?" + new URLSearchParams(query), labelDoc);
export const playlists = () => catalogDocument("playlists", playlistIndexSchema);
export const editorial = () =>
  catalogDocument("editorial", v.nullable(editorialIndexSchema)).catch(() => null);
export const editorialEdition = ({ id, version }: EditorialEntry) =>
  catalogDocument(`editorial/${id}/${version[0]}?v=${version}`, editorialTracksSchema(version));

const searchSchema = v.object({
  artists: v.array(searchArtistItemSchema),
  albums: v.array(searchAlbumItemSchema),
  tracks: v.array(searchTrackItemSchema),
  labels: v.optional(v.array(searchLabelItemSchema), []),
});

function searchDocument(query: string) {
  return catalogDocument("search?" + new URLSearchParams({ q: query }), searchSchema);
}

const normalize = (q: string) => q.trim().replace(/\s+/g, " ").toLowerCase();

export async function searchArtist(name: string) {
  const { artists } = await searchDocument(normalize(name));
  return artists.find((item) =>
    [item.name, ...(item.aliases ?? [])].some((alias) => artistNamesMatch(alias, name)),
  );
}

export async function catalogLinks(name: string, title?: string) {
  const artistName = name.trim();
  if (!artistName) throw new HTTPException(400);
  if (title) {
    const { albums } = await searchDocument(normalize(artistName + " " + title));
    const matches = albums
      .map((item, i) => toAlbumSearchItem(item, i))
      .filter(
        (item) =>
          artistNamesMatch(item.artistName, artistName) &&
          scoreTextMatch(item.title, title) === 100,
      );
    const [album] = rankAlbumCandidates(title, matches, { artistName });
    if (album?.artistId && album.id) return { artistMbid: album.artistId, albumMbid: album.id };
  }
  const artist = await searchArtist(artistName);
  return { artistMbid: artist?.id ?? null, albumMbid: null };
}

export async function searchAlbums(q: string, releaseTypes?: string, sort = "relevance") {
  const query = normalize(q);
  if (!query) return [];
  const data = await searchDocument(query);
  const items = data.albums.map((item, i) => toAlbumSearchItem(item, i));
  return sortAlbumSearchItems(applyReleaseTypeFilter(items, releaseTypes), query, "", sort).map(
    toAlbum,
  );
}

export async function search(q: string, limit = 30) {
  const query = normalize(q);
  const parsed = parseSearchQuery(query);
  const empty = { artists: [], albums: [], tracks: [], labels: [] };
  if (!parsed) return { query, status: "ok" as const, top: null, ...empty };
  const data = await searchDocument(query);
  const ranked = buildCatalogFromRaw(parsed, {
    artists: data.artists.map(toNormalizedSearchArtist),
    albums: data.albums.map((item, i) => toAlbumSearchItem(item, i)),
    tracks: data.tracks.map(toNormalizedSearchTrack),
    labels: data.labels.map(toNormalizedSearchLabel),
  });
  return {
    query,
    status: "ok" as const,
    top: ranked.top,
    artists: ranked.artists.slice(0, limit),
    albums: ranked.albums.slice(0, limit),
    tracks: ranked.tracks.slice(0, limit),
    labels: ranked.labels.slice(0, limit),
  };
}
