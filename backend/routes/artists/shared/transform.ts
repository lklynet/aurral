import { buildImageProxyUrl } from "../../../services/imageProxyService.ts";
import { deezerPreviewSearchPath } from "../../../../lib/deezerPreview.ts";
import { getSimilarArtists } from "../../../services/musicDataSource/index.ts";
import { guessArtistMbid } from "../../../services/artistMatch.ts";
import { mapWithConcurrency } from "../../../services/discovery/helpers.ts";
import { withCoverUrls } from "../../../services/releaseGroupCoverService.ts";
import {
  similarScoreToMatch,
  type NormalizedAppearsOnAlbum,
  type NormalizedArtist,
  type NormalizedArtistAlbum,
} from "../../../services/providers/metadataMappers.ts";

export function toArtistReleaseGroup(
  album: NormalizedArtistAlbum,
  artist: Pick<NormalizedArtist, "id" | "name">,
) {
  return {
    id: album.id,
    title: album.title || "",
    "first-release-date": album.firstReleaseDate || null,
    "primary-type": album.type || "Album",
    "secondary-types": Array.isArray(album.secondaryTypes) ? album.secondaryTypes : [],
    ...(!album.typeKnown && { typeKnown: false }),
    rating: album.rating || null,
    listenerCount: album.listeners > 0 ? album.listeners : null,
    coverUrl: buildImageProxyUrl(album.cover),
    "artist-credit": artist.name
      ? [
          {
            name: artist.name,
            artist: artist.id ? { id: artist.id, name: artist.name } : { name: artist.name },
          },
        ]
      : [],
  };
}

type AppearsOnReleaseGroup = {
  id: string;
  title: string;
  "first-release-date": string | null;
  "primary-type": string;
  "secondary-types": string[];
  typeKnown?: boolean;
  rating: { count: number; value: number } | null;
  listenerCount?: number | null;
  coverUrl?: string | null;
  "artist-credit": { name?: string; artist?: { id?: string; name?: string } }[];
  releases: { id: string; status: string | null; date: string | null; title: string }[];
};

export function toAppearsOnReleaseGroup(album: NormalizedAppearsOnAlbum): AppearsOnReleaseGroup {
  const artistName = album.artistName || "";
  return {
    id: album.id,
    title: album.title || "Untitled release",
    "first-release-date": album.firstReleaseDate || null,
    "primary-type": album.type || "Album",
    "secondary-types": Array.isArray(album.secondaryTypes) ? album.secondaryTypes : [],
    ...(!album.typeKnown && { typeKnown: false }),
    rating: album.rating || null,
    listenerCount: album.listeners > 0 ? album.listeners : null,
    coverUrl: buildImageProxyUrl(album.cover),
    "artist-credit": artistName
      ? [
          {
            name: artistName,
            artist: album.artistId
              ? { id: album.artistId, name: artistName }
              : { name: artistName },
          },
        ]
      : [],
    releases: [],
  };
}

export const listedReleaseGroup = ({
  title,
  "artist-credit": credits,
}: Pick<AppearsOnReleaseGroup, "title" | "artist-credit">) => ({
  artistName: credits[0]?.name ?? "",
  albumTitle: title,
});

function toLegacyRelations(metadataArtist: NormalizedArtist | null) {
  return Array.isArray(metadataArtist?.links)
    ? metadataArtist.links
        .filter((link): link is NonNullable<typeof link> => Boolean(link.target))
        .map((link) => ({
          type: link.type || "external",
          url: { resource: link.target },
        }))
    : [];
}

export function getArtistTagPayload(metadataArtist: NormalizedArtist | null = null) {
  const genres = Array.isArray(metadataArtist?.genres) ? metadataArtist.genres.filter(Boolean) : [];
  return {
    tags: genres.map((genre) => ({ name: genre, count: 0 })),
    genres,
  };
}

export async function getSimilarArtistCards(
  mbid: string,
  { artistName = "", limit = 10 }: { artistName?: string; limit?: number } = {},
) {
  const artists = await getSimilarArtists({ mbid, name: artistName }, { limit });
  const cards = await mapWithConcurrency(artists.slice(0, limit), 4, async (artist) => ({
    id: artist.mbid || (await guessArtistMbid(artist.name)),
    name: artist.name,
    image: buildImageProxyUrl(artist.image),
    match: Math.round(artist.match * 100),
  }));
  return cards.filter((card) => card.id);
}

export function toDirectSimilarArtists(metadataArtist: NormalizedArtist | null, limit = 30) {
  return (metadataArtist?.similar ?? [])
    .filter((entry) => Boolean(entry.id))
    .slice(0, limit)
    .map((entry) => ({
      id: entry.id,
      name: entry.name,
      image: buildImageProxyUrl(entry.image),
      match: Math.round(similarScoreToMatch(entry.score) * 100),
    }));
}

function resolveTopTrackCovers(
  tracks: NormalizedArtist["topTracks"],
  albumsById: ReadonlyMap<string, NormalizedArtist["albums"][number]>,
  artistName: string,
  resolvedCovers?: ReadonlyMap<string, string | null>,
) {
  const covers = new Map<string, string | null>(resolvedCovers);
  const unresolved: { id: string; title: string; coverUrl: string | null }[] = [];
  for (const track of tracks) {
    const albumId = track.albumId;
    if (!albumId || covers.has(albumId)) continue;
    const album = albumsById.get(albumId);
    const direct = buildImageProxyUrl(album?.cover);
    if (direct) {
      covers.set(albumId, direct);
      continue;
    }
    covers.set(albumId, null);
    unresolved.push({ id: albumId, title: album?.title || "", coverUrl: null });
  }
  for (const { id, coverUrl } of withCoverUrls(unresolved, ({ title }) => ({
    artistName,
    albumTitle: title,
  }))) {
    covers.set(id, coverUrl);
  }
  return covers;
}

export function toArtistTopTracks(
  metadataArtist: NormalizedArtist | null,
  fallbackArtistName = "",
  limit = 20,
  resolvedCovers?: ReadonlyMap<string, string | null>,
) {
  if (!metadataArtist?.topTracks.length) return [];
  const artistName = metadataArtist.name || fallbackArtistName;
  const albumsById = new Map(metadataArtist.albums.map((album) => [album.id, album]));
  const sliced = metadataArtist.topTracks.slice(0, limit);
  const coversByAlbumId = resolveTopTrackCovers(sliced, albumsById, artistName, resolvedCovers);
  return sliced.flatMap((track) => {
    const title = track.title.trim();
    if (!title) return [];
    const album = track.albumId ? albumsById.get(track.albumId) : undefined;
    return [
      {
        id: track.recordingId || `${metadataArtist.id}:${title}`,
        title,
        duration_ms: track.durationMs ?? null,
        album: album?.title || null,
        albumMbid: track.albumId || null,
        trackMbid: track.recordingId || null,
        artworkUrl: track.albumId ? (coversByAlbumId.get(track.albumId) ?? null) : null,
        preview_url: artistName
          ? deezerPreviewSearchPath(artistName, title, track.durationMs)
          : null,
      },
    ];
  });
}

function extractArtistFields(name: string, metadataArtist: NormalizedArtist | null) {
  if (!metadataArtist) {
    return {
      name,
      sortName: name,
      disambiguation: "",
      type: null as NormalizedArtist["type"] | null,
      genres: [] as NormalizedArtist["genres"],
      links: [] as NormalizedArtist["links"],
      rating: null as NormalizedArtist["rating"] | null,
      listeners: null as NormalizedArtist["listeners"] | null,
      overview: "",
    };
  }
  const resolvedName = metadataArtist.name || name;
  return {
    name: resolvedName,
    sortName: metadataArtist.sortName || resolvedName,
    disambiguation: metadataArtist.disambiguation || "",
    type: metadataArtist.type || null,
    genres: Array.isArray(metadataArtist.genres) ? metadataArtist.genres : [],
    links: Array.isArray(metadataArtist.links) ? metadataArtist.links : [],
    rating: metadataArtist.rating || null,
    listeners: metadataArtist.listeners || null,
    overview: metadataArtist.overview || "",
  };
}

export function buildArtistBase(
  name: string,
  resolvedMbid: string,
  metadataArtist: NormalizedArtist | null = null,
) {
  const fields = extractArtistFields(name, metadataArtist);
  const artistRelations = metadataArtist?.artistRelations ?? [];
  return {
    id: resolvedMbid,
    name: fields.name,
    ...(metadataArtist?.nativeName && { nativeName: metadataArtist.nativeName }),
    "sort-name": fields.sortName,
    disambiguation: fields.disambiguation,
    "type-id": null,
    type: fields.type,
    country: null,
    "life-span": { begin: null, end: null, ended: false },
    genres: fields.genres,
    links: fields.links,
    relations: toLegacyRelations(metadataArtist),
    ...(artistRelations.length > 0 && { artistRelations }),
    rating: fields.rating,
    listeners: fields.listeners,
    ...(fields.overview && { bio: fields.overview }),
  };
}
