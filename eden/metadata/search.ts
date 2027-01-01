import type { Music } from "../outside/music.ts";
import { selectAlbumCover, selectBestArtistImage } from "../../backend/services/imageRanking.ts";
import {
  artistAliases,
  toV1Images,
  type Catalogue,
  type CatalogueAlbum,
  type CatalogueArtist,
  shownListeners,
} from "../catalogue/catalogue.ts";
import { originalName } from "../catalogue/names.ts";

export const searchKey = (value: string | null | undefined) =>
  (value ?? "")
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[‐-―]/g, "-")
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, " ")
    .trim();

function matchScore(candidate: string, query: string) {
  if (!candidate || !query) return 0;
  if (candidate === query) return 100;
  if (candidate.startsWith(query)) return 80;
  if (candidate.includes(query)) return 60;
  const words = query.split(" ");
  return words.every((word) => candidate.includes(word)) ? 40 : 0;
}

const votes = (entry: { rating?: { Count?: number | null } | null }) => entry.rating?.Count ?? 0;

function ranked<Entry extends { id: string; rating?: { Count?: number | null } | null }>(
  entries: Iterable<Entry>,
  score: (entry: Entry) => number,
  limit: number,
) {
  return [...entries]
    .map((entry) => ({ entry, score: score(entry) }))
    .filter((hit) => hit.score > 0)
    .toSorted(
      (left, right) =>
        right.score - left.score ||
        votes(right.entry) - votes(left.entry) ||
        left.entry.id.localeCompare(right.entry.id),
    )
    .slice(0, limit)
    .map((hit) => hit.entry);
}

export function searchArtists(catalogue: Catalogue, query: string, limit: number) {
  const key = searchKey(query);
  return ranked(
    catalogue.artists.values(),
    (artist) =>
      Math.max(
        matchScore(searchKey(artist.artistname), key),
        ...artistAliases(artist).map((alias) => matchScore(searchKey(alias), key) - 5),
      ),
    limit,
  ).map(({ Albums: _albums, ...artist }): Omit<CatalogueArtist, "Albums"> => artist);
}

export function searchAlbums(
  catalogue: Catalogue,
  query: string,
  artistName: string,
  limit: number,
) {
  const key = searchKey(query);
  const artistKey = searchKey(artistName);
  const creditedTo = (album: CatalogueAlbum) =>
    (album.artists ?? []).some((artist) => searchKey(artist.artistname).includes(artistKey));
  return ranked(
    catalogue.albums.values(),
    (album) =>
      artistKey && !creditedTo(album)
        ? 0
        : Math.max(
            matchScore(searchKey(album.title), key),
            matchScore(searchKey(originalName(album.id)), key),
          ),
    limit,
  ).map((album): CatalogueAlbum => ({ ...album, releases: [] }));
}

export function searchV1Artists(catalogue: Catalogue, query: string, limit: number) {
  const key = searchKey(query);
  return ranked(
    catalogue.artists.values(),
    (artist) =>
      Math.max(
        matchScore(searchKey(artist.artistname), key),
        ...artistAliases(artist).map((alias) => matchScore(searchKey(alias), key) - 5),
      ),
    limit,
  ).map((artist) => ({
    id: artist.id,
    name: artist.artistname,
    sortName: artist.sortname ?? artist.artistname,
    type: artist.type ?? null,
    disambiguation: artist.disambiguation ?? "",
    genres: artist.genres ?? [],
    aliases: artistAliases(artist),
    image: selectBestArtistImage(toV1Images(artist.images))?.url ?? null,
    listeners: shownListeners(artist.rating),
  }));
}

function albumArtistSummary(
  catalogue: Catalogue,
  album: Catalogue["albums"] extends Map<string, infer T> ? T : never,
) {
  const credited =
    (album.artists ?? []).find((artist) => artist.id === album.artistid) ?? album.artists?.[0];
  const owner = album.artistid ? catalogue.artists.get(album.artistid) : undefined;
  return {
    artistId: album.artistid ?? credited?.id ?? null,
    artistName: credited?.artistname ?? owner?.artistname ?? "",
  };
}

export function searchV1Albums(
  catalogue: Catalogue,
  query: string,
  artistName: string,
  limit: number,
) {
  return searchAlbums(catalogue, query, artistName, limit).map((album) => ({
    id: album.id,
    title: album.title,
    ...albumArtistSummary(catalogue, album),
    type: album.type ?? "Album",
    secondaryTypes: album.secondarytypes ?? [],
    releaseDate: album.releasedate ?? null,
    cover: selectAlbumCover(toV1Images(album.images))?.url ?? null,
    listeners: shownListeners(album.rating),
  }));
}

type TrackSearchHit = {
  score: number;
  listeners: number;
  track: {
    recordingId: string;
    title: string;
    artistId: string | null;
    artistName: string;
    albumId: string;
    albumTitle: string;
    cover: string | null;
    durationMs: number | null;
    listeners: number;
  };
};

type AlbumRecord = Catalogue["albums"] extends Map<string, infer T> ? T : never;

function buildTrackHit(
  track: NonNullable<NonNullable<AlbumRecord["releases"]>[number]["tracks"]>[number],
  album: AlbumRecord,
  context: {
    artistName: string;
    artistId: string | null;
    cover: string | null;
    listeners: number;
    key: string;
  },
  seen: Set<string>,
): TrackSearchHit | null {
  const recordingId = track.recordingid ?? track.id;
  const title = track.trackname ?? "";
  if (!recordingId || !title || seen.has(recordingId)) return null;
  const score = Math.max(
    matchScore(searchKey(title), context.key),
    matchScore(searchKey(`${context.artistName} ${title}`), context.key) - 5,
  );
  if (score <= 0) return null;
  seen.add(recordingId);
  return {
    score,
    listeners: context.listeners,
    track: {
      recordingId,
      title,
      artistId: track.artistid ?? context.artistId,
      artistName: context.artistName,
      albumId: album.id,
      albumTitle: album.title,
      cover: context.cover,
      durationMs: track.durationms ?? null,
      listeners: context.listeners,
    },
  };
}

function collectAlbumTrackHits(
  album: AlbumRecord,
  catalogue: Catalogue,
  key: string,
  artistKey: string,
  seen: Set<string>,
  hits: TrackSearchHit[],
) {
  const { artistId, artistName } = albumArtistSummary(catalogue, album);
  if (artistKey && !searchKey(artistName).includes(artistKey)) return;
  const cover = selectAlbumCover(toV1Images(album.images))?.url ?? null;
  const listeners = (album.rating?.Count ?? 0) * 300;
  const tracks = album.releases?.[0]?.tracks ?? [];
  const context = { artistName, artistId, cover, listeners, key };
  for (const track of tracks) {
    const hit = buildTrackHit(track, album, context, seen);
    if (hit) hits.push(hit);
  }
}

export function searchV1Tracks(catalogue: Catalogue, query: string, artist: string, limit: number) {
  const key = searchKey(query);
  const artistKey = searchKey(artist);
  if (!key) return [];
  const hits: TrackSearchHit[] = [];
  const seen = new Set<string>();
  for (const album of catalogue.albums.values()) {
    collectAlbumTrackHits(album, catalogue, key, artistKey, seen, hits);
  }
  return hits
    .toSorted(
      (left, right) =>
        right.score - left.score ||
        right.listeners - left.listeners ||
        left.track.recordingId.localeCompare(right.track.recordingId),
    )
    .slice(0, limit)
    .map((hit) => hit.track);
}

export function relatedTracks(music: Music, id: string) {
  const seed = music.trackByNumber.values().find((track) => track.id === id);
  if (!seed) return [];
  return [seed.artist, ...music.related(seed.artist)]
    .flatMap((artist) => {
      const tracks = artist === seed.artist ? seed.album.tracks : (artist.albums[0]?.tracks ?? []);
      const offset = seed.position % Math.max(1, tracks.length);
      return [...tracks.slice(offset), ...tracks.slice(0, offset)]
        .filter((track) => track.id !== id)
        .slice(0, 2)
        .map((track) => ({
          recordingId: track.id,
          title: track.title,
          artistId: artist.id,
          artistName: artist.name,
          genres: artist.genres,
          albumId: track.album.id,
          albumTitle: track.album.title,
          durationMs: track.durationMs,
          cover: track.album.cover,
          listeners: track.album.votes,
        }));
    })
    .slice(0, 30)
    .map((track, rank) => ({ ...track, score: 1 / (rank + 1) }));
}
