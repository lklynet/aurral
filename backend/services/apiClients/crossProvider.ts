import { dbOps } from "../../db/helpers/index.ts";
import {
  lookupIds,
  resolveAlbumByArtistAndTitle,
  searchTracks,
} from "../providers/metadataProvider.ts";
import { scoreTextMatch } from "../providers/metadataRanking.ts";
import { guessArtistMbid } from "../artistMatch.ts";
import { musicbrainzFindTrackReleaseGroup } from "./musicbrainz.ts";

function normalizeArtistAlbumKey(
  artistName: string | null | undefined,
  albumName: string | null | undefined,
) {
  const a = String(artistName || "")
    .trim()
    .toLowerCase();
  const b = String(albumName || "")
    .trim()
    .toLowerCase();
  return `aa:${a}\0${b}`;
}

async function resolveDeezerIdToMbid(deezerId: string) {
  const key = `deezer-album:${deezerId}`;
  const linked = (await lookupIds([key]).catch(() => null))?.get(key)?.albumMbid;
  const cacheKey = `dz:${deezerId}`;
  const previous = dbOps.getDeezerMbidCache(cacheKey);
  if (linked) {
    if (linked !== previous) dbOps.setDeezerMbidCache(cacheKey, linked);
    return linked;
  }
  return previous || null;
}

const trimText = (value: unknown) => String(value || "").trim();

export async function resolveDeezerAlbumToMbid(
  artistName: string | null | undefined,
  albumName: string | null | undefined,
  deezerAlbumId: string | number | null | undefined,
  artistMbid: string | null = null,
) {
  const deezerId = trimText(deezerAlbumId).replace(/^dz-/, "").trim();
  if (deezerId) {
    const resolved = await resolveDeezerIdToMbid(deezerId);
    if (resolved) return resolved;
  }

  const aaKey = normalizeArtistAlbumKey(artistName, albumName);
  const cached = dbOps.getDeezerMbidCache(aaKey);
  if (cached) return cached;

  const artist = trimText(artistName);
  const album = trimText(albumName);
  if (!artist || !album) return null;

  try {
    const id = await resolveAlbumByArtistAndTitle({
      artistName: artist,
      artistMbid: artistMbid ?? "",
      albumTitle: album,
    });
    if (!id) return null;
    dbOps.setDeezerMbidCache(aaKey, id);
    return id;
  } catch {
    return null;
  }
}

// The release group a song is on, found from the song itself, for a song whose
// album is not one of the artist's own, such as a soundtrack credited to the
// game. The album the song came with wins. MusicBrainz answers for a song the
// search index leaves out.
export async function findTrackReleaseGroup(lookup: {
  artistMbid: string;
  artistName: string;
  trackName: string;
  albumName: string;
}) {
  const tracks = await searchTracks(lookup.trackName, { artistName: lookup.artistName }).catch(
    () => [],
  );
  const onAlbum = (title: string | null) => Number(scoreTextMatch(title, lookup.albumName) >= 85);
  const titleScore = (title: string) => scoreTextMatch(title, lookup.trackName);
  const [best] = tracks
    .filter(
      (track) =>
        track.albumId && track.artistId === lookup.artistMbid && titleScore(track.title) >= 85,
    )
    .toSorted(
      (left, right) =>
        onAlbum(right.albumTitle) - onAlbum(left.albumTitle) ||
        titleScore(right.title) - titleScore(left.title),
    );
  return best?.albumId ?? musicbrainzFindTrackReleaseGroup(lookup).catch(() => null);
}

interface ArtistAlbumLookup {
  artistName?: string | null;
  albumName?: unknown;
  deezerAlbumId?: string | number | null;
  trackName?: string | null;
}

export async function resolveArtistAndAlbumMbids({
  artistName,
  albumName,
  deezerAlbumId,
  trackName,
}: ArtistAlbumLookup) {
  const artist = String(artistName || "").trim();
  const album = String(albumName || "").trim();
  const track = String(trackName || "").trim();
  const artistMbid = await guessArtistMbid(artist, { album });
  const albumMbid = album
    ? await resolveDeezerAlbumToMbid(artist, album, deezerAlbumId, artistMbid)
    : null;
  const trackAlbumMbid =
    !albumMbid && artistMbid && track
      ? await findTrackReleaseGroup({
          artistMbid,
          artistName: artist,
          trackName: track,
          albumName: album,
        })
      : null;
  return { artistMbid: artistMbid || null, albumMbid: albumMbid || trackAlbumMbid || null };
}
