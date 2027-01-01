import { readFault } from "../fault.ts";
import { tourFor } from "./shows.ts";
import { createHash } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { selectAlbumCover } from "../../backend/services/imageRanking.ts";
import { genreSlug } from "../../backend/services/providers/metadataMappers.ts";
import {
  artistAliases,
  toV1Album,
  toV1Images,
  toV1Links,
  toV1Rating,
  type CatalogueAlbum,
  type CatalogueArtist,
  shownListeners,
} from "../catalogue/catalogue.ts";
import { catalogue, music } from "../catalogue/fixtures.ts";
import { originalName } from "../catalogue/names.ts";
import { releaseDate, type Music } from "../outside/music.ts";
import { buildPlaylistPools } from "./playlistPools.ts";
import {
  relatedTracks,
  searchAlbums,
  searchArtists,
  searchV1Albums,
  searchV1Artists,
  searchV1Tracks,
} from "./search.ts";

const fresh = new Map(music.fresh.map((album) => [album.id, album]));

function labelUuid(name: string) {
  const hex = createHash("sha256").update(`eden-label:${name.toLowerCase()}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

type EdenLabelRelease = {
  id: string;
  title: string;
  artistId: string | null;
  artistName: string;
  type: string;
  secondaryTypes: string[];
  releaseDate: string | null;
  cover: string | null;
  catalogNumber: string | null;
  listeners: number;
};

type EdenLabel = {
  id: string;
  name: string;
  type: string | null;
  country: string | null;
  disambiguation: string;
  aliases: string[];
  links: { type: string; target: string }[];
  listeners: number;
  releases: EdenLabelRelease[];
};

function albumLabelNames(album: CatalogueAlbum) {
  const names = new Set<string>();
  for (const release of album.releases ?? []) {
    for (const name of release.label ?? []) {
      const trimmed = String(name || "").trim();
      if (trimmed) names.add(trimmed);
    }
  }
  return names;
}

function getOrCreateLabel(
  byKey: Map<string, EdenLabel>,
  byId: Map<string, EdenLabel>,
  name: string,
) {
  const key = name.toLowerCase();
  const existing = byKey.get(key);
  if (existing) return existing;
  const created: EdenLabel = {
    id: labelUuid(name),
    name,
    type: "Original Production",
    country: null,
    disambiguation: "",
    aliases: [],
    links: [],
    listeners: 0,
    releases: [],
  };
  byKey.set(key, created);
  byId.set(created.id, created);
  return created;
}

function indexLabels(catalogueData: typeof catalogue) {
  const byId = new Map<string, EdenLabel>();
  const byKey = new Map<string, EdenLabel>();
  for (const raw of catalogueData.albums.values()) {
    const album = withFreshDate(raw);
    const owner = album.artistid ? catalogueData.artists.get(album.artistid) : undefined;
    const listeners = shownListeners(album.rating);
    const entry: EdenLabelRelease = {
      id: album.id,
      title: album.title,
      artistId: owner ? owner.id : (album.artistid ?? null),
      artistName: owner ? owner.artistname : "",
      type: album.type ?? "Album",
      secondaryTypes: album.secondarytypes ?? [],
      releaseDate: album.releasedate ?? null,
      cover: albumCoverUrl(album),
      catalogNumber: null,
      listeners,
    };
    for (const name of albumLabelNames(album)) {
      const label = getOrCreateLabel(byKey, byId, name);
      label.listeners += listeners;
      label.releases.push(entry);
    }
  }
  for (const label of byId.values()) {
    label.releases.sort(
      (a, b) =>
        (b.releaseDate ?? "").localeCompare(a.releaseDate ?? "") || a.title.localeCompare(b.title),
    );
  }
  return { byId, all: [...byId.values()] };
}

function searchV1Labels(query: string, limit: number) {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  return edenLabels.all
    .filter((label) => label.name.toLowerCase().includes(needle))
    .sort((a, b) => b.listeners - a.listeners || b.releases.length - a.releases.length)
    .slice(0, limit)
    .map((label) => ({
      id: label.id,
      name: label.name,
      type: label.type,
      country: label.country,
      disambiguation: label.disambiguation,
      aliases: label.aliases,
      releaseCount: label.releases.length,
      listeners: label.listeners,
    }));
}

function linkedIds(key: string) {
  const [kind, value = ""] = key.split(":");
  if (kind === "isrc") {
    const track = music.trackByNumber.get(Number.parseInt(value.slice(2), 36));
    return track
      ? [{ recordingId: track.id, albumId: track.album.id, artistId: track.artist.id }]
      : [];
  }
  if (kind === "deezer-album") {
    const album = music.albumByNumber.get(Number(value));
    return album ? [{ recordingId: null, albumId: album.id, artistId: album.artist.id }] : [];
  }
  const artist =
    kind === "deezer-artist" || kind === "apple-artist"
      ? music.artistByNumber.get(Number(value))
      : null;
  return artist ? [{ recordingId: null, albumId: null, artistId: artist.id }] : [];
}

const withFreshDate = (album: CatalogueAlbum) => {
  const entry = fresh.get(album.id);
  if (!entry) return album;
  const date = releaseDate(entry);
  return {
    ...album,
    releasedate: date,
    releases: album.releases?.map((release) => ({ ...release, releasedate: date })),
  };
};

const edenLabels = indexLabels(catalogue);

function albumReleaseStatuses(album?: CatalogueAlbum | null) {
  const releases = album?.releases ?? [];
  return [...new Set(releases.map((release) => release.status).filter(Boolean))];
}

function artistAlbumClassification(
  album?: CatalogueAlbum | null,
  ref?: NonNullable<CatalogueArtist["Albums"]>[number],
) {
  return {
    type: album?.type ?? ref?.Type ?? "Album",
    secondaryTypes: album?.secondarytypes ?? ref?.SecondaryTypes ?? [],
    releaseStatuses: ref?.ReleaseStatuses ?? albumReleaseStatuses(album),
  };
}

function recordAppearsOnTracks(
  album: CatalogueAlbum,
  catalogueData: typeof catalogue,
  byArtist: Map<string, Map<string, CatalogueAlbum>>,
) {
  const ownerIds = new Set(
    [album.artistid, ...(album.artists ?? []).map((a) => a.id)].filter(Boolean),
  );
  for (const release of album.releases ?? []) {
    for (const track of release.tracks ?? []) {
      const artistId = track.artistid ?? "";
      if (!artistId || ownerIds.has(artistId) || !catalogueData.artists.has(artistId)) continue;
      let seen = byArtist.get(artistId);
      if (!seen) {
        seen = new Map();
        byArtist.set(artistId, seen);
      }
      seen.set(album.id, album);
    }
  }
}

function collectAppearsOnAlbums(catalogueData: typeof catalogue) {
  const byArtist = new Map<string, Map<string, CatalogueAlbum>>();
  for (const album of catalogueData.albums.values()) {
    recordAppearsOnTracks(album, catalogueData, byArtist);
  }
  return byArtist;
}

function albumCoverUrl(album: CatalogueAlbum | null | undefined) {
  return selectAlbumCover(toV1Images(album?.images))?.url ?? null;
}

function albumTrackCount(
  album: CatalogueAlbum | null | undefined,
  indexedAlbum: ReturnType<Music["albumById"]["get"]>,
) {
  if (indexedAlbum) return indexedAlbum.tracks.length;
  return album?.releases?.[0]?.track_count ?? null;
}

function buildAppearsOnEntry(raw: CatalogueAlbum, catalogueData: typeof catalogue, indexed: Music) {
  const album = withFreshDate(raw);
  const owner = album.artistid ? catalogueData.artists.get(album.artistid) : undefined;
  return {
    id: album.id,
    title: album.title,
    ...artistAlbumClassification(album),
    firstReleaseDate: album.releasedate ?? null,
    rating: toV1Rating(album.rating),
    cover: albumCoverUrl(album),
    trackCount: albumTrackCount(album, indexed.albumById.get(album.id)),
    listeners: shownListeners(album.rating),
    artistId: owner ? owner.id : (album.artistid ?? null),
    artistName: owner ? owner.artistname : "",
  };
}

function buildAppearsOn(catalogueData: typeof catalogue, indexed: Music) {
  const byArtist = collectAppearsOnAlbums(catalogueData);
  const result = new Map<string, Record<string, unknown>[]>();
  for (const [artistId, albums] of byArtist) {
    result.set(
      artistId,
      [...albums.values()].map((raw) => buildAppearsOnEntry(raw, catalogueData, indexed)),
    );
  }
  return result;
}

const appearsOnByArtist = buildAppearsOn(catalogue, music);

function buildV1ArtistAlbumRef(ref: NonNullable<CatalogueArtist["Albums"]>[number]) {
  const rawAlbum = catalogue.albums.get(ref.Id);
  const album = rawAlbum ? withFreshDate(rawAlbum) : null;
  return {
    id: ref.Id,
    title: album ? album.title : (ref.Title ?? ""),
    nativeTitle: originalName(ref.Id),
    ...artistAlbumClassification(album, ref),
    firstReleaseDate: album ? (album.releasedate ?? null) : null,
    rating: toV1Rating(album?.rating),
    cover: albumCoverUrl(album),
    trackCount: albumTrackCount(album, music.albumById.get(ref.Id)),
    listeners: shownListeners(album?.rating),
  };
}

function buildV1Artist(artist: CatalogueArtist) {
  const indexed = music.artistById.get(artist.id);
  const albums = (artist.Albums ?? []).map(buildV1ArtistAlbumRef);
  const topTracks = (indexed?.albums ?? [])
    .flatMap((album) =>
      album.tracks.slice(0, 3).map((track, index) => ({
        recordingId: track.id,
        title: track.title,
        albumId: album.id,
        durationMs: track.durationMs || null,
        listeners: Math.max(100, (album.votes + 1) * 200 - index * 20),
      })),
    )
    .slice(0, 20);
  const similar = (indexed ? music.related(indexed) : []).map((entry, index) => ({
    id: entry.id,
    name: entry.name,
    score: Number((1.5 - index * 0.12).toFixed(4)),
    image: entry.image,
    genres: catalogue.artists.get(entry.id)?.genres ?? [],
  }));
  return {
    id: artist.id,
    name: artist.artistname,
    nativeName: originalName(artist.id),
    sortName: artist.sortname ?? artist.artistname,
    type: artist.type ?? null,
    status: "active",
    disambiguation: artist.disambiguation ?? "",
    overview: artist.overview ?? "",
    genres: artist.genres ?? [],
    aliases: artistAliases(artist),
    images: toV1Images(artist.images),
    links: toV1Links(artist.links),
    rating: toV1Rating(artist.rating),
    listeners: shownListeners(artist.rating),
    albums,
    appearsOn: appearsOnByArtist.get(artist.id) ?? [],
    topTracks,
    similar,
  };
}

function buildGenres() {
  const bySlug = new Map<
    string,
    {
      name: string;
      artists: { id: string; name: string; image: string | null; listeners: number }[];
    }
  >();
  for (const name of music.genres) {
    const key = genreSlug(name);
    if (!key || bySlug.has(key)) continue;
    const members = music
      .inGenre(name)
      .slice(0, 200)
      .map((artist) => ({
        id: artist.id,
        name: artist.name,
        image: artist.image,
        listeners: artist.votes * 300,
      }));
    bySlug.set(key, { name, artists: members });
  }
  const index = [...bySlug.entries()]
    .map(([key, genre]) => ({ key, name: genre.name, artists: genre.artists.length }))
    .sort((left, right) => left.name.toLowerCase().localeCompare(right.name.toLowerCase()));
  return { bySlug, index };
}

const genres = buildGenres();
const playlistPools = buildPlaylistPools(music, (id) => music.artistById.get(id)?.image ?? null);
const port = Number(process.env.EDEN_PORT_METADATA || 5002);

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

const limitOf = (params: URLSearchParams, fallback: number) => {
  const limit = Number.parseInt(params.get("limit") ?? "", 10);
  return Number.isFinite(limit) && limit > 0 ? Math.min(limit, 100) : fallback;
};

const POOL_STATS_RESPONSE = {
  version: 1,
  artists: {
    total: 412000,
    medianListeners: 14000,
    percentiles: [
      { p: 10, listeners: 300 },
      { p: 25, listeners: 2000 },
      { p: 50, listeners: 14000 },
      { p: 75, listeners: 50000 },
      { p: 90, listeners: 120000 },
      { p: 95, listeners: 200000 },
      { p: 99, listeners: 400000 },
    ],
    buckets: [
      { min: 10, max: 50, share: 0.032 },
      { min: 50, max: 200, share: 0.068 },
      { min: 200, max: 1000, share: 0.145 },
      { min: 1000, max: 5000, share: 0.225 },
      { min: 5000, max: 25000, share: 0.265 },
      { min: 25000, max: 100000, share: 0.185 },
      { min: 100000, max: null, share: 0.08 },
    ],
  },
  genres: [
    { key: "rock", name: "Rock", share: 0.184 },
    { key: "pop", name: "Pop", share: 0.162 },
    { key: "indie-rock", name: "Indie rock", share: 0.118 },
    { key: "electronic", name: "Electronic", share: 0.112 },
    { key: "hip-hop", name: "Hip hop", share: 0.095 },
    { key: "alternative-rock", name: "Alternative rock", share: 0.081 },
    { key: "metal", name: "Metal", share: 0.068 },
    { key: "jazz", name: "Jazz", share: 0.044 },
    { key: "ambient", name: "Ambient", share: 0.039 },
    { key: "post-punk", name: "Post-punk", share: 0.035 },
    { key: "shoegaze", name: "Shoegaze", share: 0.029 },
    { key: "folk", name: "Folk", share: 0.033 },
  ],
  decades: [
    { decade: 1960, share: 0.034 },
    { decade: 1970, share: 0.088 },
    { decade: 1980, share: 0.129 },
    { decade: 1990, share: 0.181 },
    { decade: 2000, share: 0.21 },
    { decade: 2010, share: 0.198 },
    { decade: 2020, share: 0.16 },
  ],
};

function respondCatalogueEntity(
  response: ServerResponse,
  kind: string,
  id: string,
  entity: unknown,
) {
  if (entity) {
    send(response, 200, entity);
    return;
  }
  console.log(`not in the Eden catalogue: ${kind} ${id}`);
  send(response, 404, { error: "Not in the Eden catalogue" });
}

function handleEntityLookup(url: URL, response: ServerResponse): boolean {
  const [, kind, id] = /^\/v1\/(artist|album)\/([0-9a-f-]{36})$/.exec(url.pathname) ?? [];
  if (kind && id) {
    const entity =
      kind === "artist"
        ? (() => {
            const artist = catalogue.artists.get(id);
            return artist ? buildV1Artist(artist) : null;
          })()
        : (() => {
            const album = catalogue.albums.get(id);
            return album ? toV1Album(withFreshDate(album), catalogue) : null;
          })();
    respondCatalogueEntity(response, kind, id, entity);
    return true;
  }
  const [, legacyKind, legacyId] = /^.*\/(artist|album)\/([0-9a-f-]{36})$/.exec(url.pathname) ?? [];
  if (!legacyKind || !legacyId) return false;
  const album = legacyKind === "album" ? catalogue.albums.get(legacyId) : undefined;
  const entity =
    legacyKind === "artist" ? catalogue.artists.get(legacyId) : album && withFreshDate(album);
  // Lidarr waits for each remote cover to time out on its private network.
  respondCatalogueEntity(response, legacyKind, legacyId, entity && { ...entity, images: [] });
  return true;
}

function handleSearchRoute(url: URL, response: ServerResponse): boolean {
  const query = url.searchParams.get("q") ?? url.searchParams.get("query") ?? "";
  const limit = limitOf(url.searchParams, 24);
  const artist = url.searchParams.get("artist") ?? "";
  const v1SearchHandlers: Record<string, () => unknown> = {
    "/v1/search": () => ({
      artists: searchV1Artists(catalogue, query, limit),
      albums: searchV1Albums(catalogue, query, "", limit),
      tracks: searchV1Tracks(catalogue, query, "", limit),
      labels: searchV1Labels(query, limit),
    }),
    "/v1/search/artist": () => ({ artists: searchV1Artists(catalogue, query, limit) }),
    "/v1/search/album": () => ({ albums: searchV1Albums(catalogue, query, artist, limit) }),
    "/v1/search/track": () => ({ tracks: searchV1Tracks(catalogue, query, artist, limit) }),
    "/v1/search/label": () => ({ labels: searchV1Labels(query, limit) }),
  };
  const v1Handler = v1SearchHandlers[url.pathname];
  if (v1Handler) {
    send(response, 200, v1Handler());
    return true;
  }
  if (url.pathname.endsWith("/search/artist")) {
    send(response, 200, searchArtists(catalogue, query, limit));
    return true;
  }
  if (url.pathname.endsWith("/search/album")) {
    send(response, 200, searchAlbums(catalogue, query, artist, limit));
    return true;
  }
  return false;
}

const EDEN_LABEL_COMPARATORS: Record<string, (a: EdenLabelRelease, b: EdenLabelRelease) => number> =
  {
    popular: (a, b) =>
      b.listeners - a.listeners || (b.releaseDate ?? "").localeCompare(a.releaseDate ?? ""),
    dateAsc: (a, b) =>
      (a.releaseDate ?? "9999").localeCompare(b.releaseDate ?? "9999") ||
      a.title.localeCompare(b.title),
    titleAsc: (a, b) => a.title.localeCompare(b.title),
    dateDesc: (a, b) =>
      (b.releaseDate ?? "").localeCompare(a.releaseDate ?? "") || a.title.localeCompare(b.title),
  };

function handleLabelRoute(url: URL, response: ServerResponse): boolean {
  const [, labelId] = /^\/v1\/label\/([0-9a-f-]{36})$/.exec(url.pathname) ?? [];
  if (!labelId) return false;
  const label = edenLabels.byId.get(labelId);
  if (!label) {
    send(response, 404, { error: "Label not found" });
    return true;
  }
  const typeFilter = url.searchParams.get("type") ?? "";
  const sort = url.searchParams.get("sort") ?? "dateDesc";
  const comparator = EDEN_LABEL_COMPARATORS[sort] ?? EDEN_LABEL_COMPARATORS.dateDesc;
  const filtered = (
    typeFilter === "Album" || typeFilter === "EP" || typeFilter === "Single"
      ? label.releases.filter((release) => release.type === typeFilter)
      : [...label.releases]
  ).sort(comparator);
  const limit = limitOf(url.searchParams, 100);
  const offset = Math.max(0, Number.parseInt(url.searchParams.get("offset") ?? "0", 10) || 0);
  send(response, 200, {
    id: label.id,
    name: label.name,
    type: label.type,
    country: label.country,
    disambiguation: label.disambiguation,
    aliases: label.aliases,
    links: label.links,
    releaseCount: label.releases.length,
    filteredCount: filtered.length,
    offset,
    limit,
    listeners: label.listeners,
    releases: filtered.slice(offset, offset + limit),
  });
  return true;
}

function handleEditorial(url: URL, response: ServerResponse): boolean {
  if (url.pathname === "/v1/editorial") {
    send(response, 200, playlistPools.editorial);
    return true;
  }
  if (url.pathname.startsWith("/v1/editorial/")) {
    const edition = playlistPools.editions.get(url.pathname.slice("/v1/editorial/".length));
    if (edition) send(response, 200, { ...edition, description: "", relatedIds: [] });
    else send(response, 404, { error: "Editorial playlist not found" });
    return true;
  }
  if (url.pathname.startsWith("/v1/editorial-artists/")) {
    const prefix = url.pathname.slice("/v1/editorial-artists/".length);
    send(response, 200, { artists: playlistPools.membership.get(prefix) ?? {} });
    return true;
  }
  return false;
}

function handlePlaylistPools(url: URL, response: ServerResponse): boolean {
  if (handleEditorial(url, response)) return true;
  if (url.pathname === "/v1/playlists") {
    send(response, 200, { genres: playlistPools.genres, playlists: playlistPools.playlists });
    return true;
  }
  if (url.pathname.startsWith("/v1/playlists/")) {
    const edition = playlistPools.editions.get(url.pathname.slice("/v1/playlists/".length));
    if (edition) send(response, 200, edition);
    else send(response, 404, { error: "Playlist not found" });
    return true;
  }
  if (url.pathname.startsWith("/v1/playlist-artists/")) {
    const prefix = url.pathname.slice("/v1/playlist-artists/".length);
    send(response, 200, { artists: playlistPools.membership.get(prefix) ?? {} });
    return true;
  }
  if (url.pathname.startsWith("/v1/playlist-pools/")) {
    const pool = playlistPools.pools.get(url.pathname.slice("/v1/playlist-pools/".length));
    if (pool) send(response, 200, pool);
    else send(response, 404, { error: "Playlist pool not found" });
    return true;
  }
  return false;
}

function chartResults(kind: string) {
  if (kind === "songs")
    return music.hits.slice(0, 100).map((track) => ({
      id: String(track.number),
      name: track.title,
      durationMs: track.durationMs,
      artistName: track.artist.name,
      artistId: String(track.artist.number),
      artworkUrl100: track.album.cover ?? "",
      releaseDate: releaseDate(track.album),
      genres: track.artist.genres.slice(0, 2).map((name) => ({ name })),
    }));
  return music.popular
    .flatMap((artist) =>
      artist.albums.slice(0, 1).map((album) => ({
        id: String(album.number),
        name: album.title,
        artistName: artist.name,
        artistId: String(artist.number),
        artworkUrl100: album.cover ?? "",
        releaseDate: releaseDate(album),
        genres: artist.genres.slice(0, 2).map((name) => ({ name })),
      })),
    )
    .slice(0, 100);
}

function handleChartRoute(url: URL, response: ServerResponse) {
  const kind = /^\/v1\/charts\/[a-z]{2}\/(songs|albums)$/.exec(url.pathname)?.[1];
  if (!kind) return false;
  send(response, 200, { feed: { results: chartResults(kind) } });
  return true;
}

function namesFor(params: URLSearchParams) {
  const ids = (key: string) => (params.get(key) ?? "").split(",").filter(Boolean);
  return {
    albums: ids("albums").filter((id) => originalName(id)),
    artists: ids("artists").flatMap((id) => {
      const nativeName = originalName(id);
      const name = catalogue.artists.get(id)?.artistname;
      return name && nativeName ? [{ id, name, nativeName }] : [];
    }),
  };
}

function handleLookupRoute(url: URL, response: ServerResponse): boolean {
  if (url.pathname === "/v1/ids") {
    const keys = (url.searchParams.get("keys") ?? "").split(",");
    send(response, 200, {
      ids: Object.fromEntries(keys.flatMap((key) => linkedIds(key).map((ids) => [key, ids]))),
    });
    return true;
  }
  if (url.pathname === "/v1/name-lookup") {
    send(response, 200, namesFor(url.searchParams));
    return true;
  }
  return false;
}

function handleCatalogueInfoRoute(url: URL, response: ServerResponse): boolean {
  if (url.pathname === "/v1/pool-stats") {
    send(response, 200, POOL_STATS_RESPONSE);
    return true;
  }
  if (url.pathname === "/v1/genres") {
    send(response, 200, { genres: genres.index });
    return true;
  }
  if (url.pathname === "/v1/shows") {
    const id = url.searchParams.get("artist");
    const artists = id
      ? music.popular.filter((artist) => artist.id === id)
      : music.popular.slice(0, 24);
    send(response, 200, { shows: artists.flatMap(tourFor) });
    return true;
  }
  if (handleLookupRoute(url, response)) return true;
  if (url.pathname === "/v1/fresh-releases") {
    send(response, 200, {
      releases: music.fresh.map((album) => {
        const artist = catalogue.artists.get(album.artist.id);
        const ref = artist?.Albums?.find(({ Id }) => Id === album.id);
        return {
          id: album.id,
          title: album.title,
          ...artistAlbumClassification(catalogue.albums.get(album.id), ref),
          releaseDate: releaseDate(album),
          cover: null,
          artistIds: [album.artist.id],
          artistName: album.artist.name,
        };
      }),
    });
    return true;
  }
  if (handleLabelRoute(url, response)) return true;
  const [, rawSlug] = /^\/v1\/genre\/([^/]+)$/.exec(url.pathname) ?? [];
  if (!rawSlug) return false;
  const genre = genres.bySlug.get(decodeURIComponent(rawSlug));
  if (genre) send(response, 200, genre);
  else send(response, 404, { error: "Genre not found" });
  return true;
}

const routes = [
  handleEntityLookup,
  handlePlaylistPools,
  handleChartRoute,
  handleCatalogueInfoRoute,
  handleSearchRoute,
];

createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://eden");
  const fault = readFault();
  if (url.pathname !== "/health") {
    if (fault === "metadata") return send(response, 503, { error: "Eden metadata is unavailable" });
    if (fault === "rate-limit") {
      response.setHeader("Retry-After", "2");
      return send(response, 429, { error: "Eden rate limit" });
    }
  }
  const [, recordingId] = /^\/v1\/recording\/([0-9a-f-]{36})\/similar$/.exec(url.pathname) ?? [];
  if (recordingId) {
    return send(response, 200, { tracks: relatedTracks(music, recordingId) });
  }
  if (routes.some((handle) => handle(url, response))) return;
  if (url.pathname === "/health") {
    return send(response, 200, { artists: catalogue.artists.size, albums: catalogue.albums.size });
  }
  send(response, 404, { error: "Unknown path" });
}).listen(port, process.env.EDEN_PORT_METADATA ? "127.0.0.1" : undefined, () => {
  console.log(
    `Eden metadata: ${catalogue.artists.size} artists, ${catalogue.albums.size} albums on :${port}`,
  );
});
