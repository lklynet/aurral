import { dbOps } from "../../db/helpers/index.ts";
import {
  listArtistAlbums,
  lookupIds,
  resolveAlbumByArtistAndTitle,
  searchTracks,
} from "../providers/metadataProvider.ts";
import { releaseGroupRank, scoreTextMatch } from "../providers/metadataRanking.ts";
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

type ReleaseGroupFacts = {
  type: string;
  secondaryTypes: string[];
  firstReleaseDate: string | null;
};

type ReleaseGroupLookup = {
  artistMbid: string;
  artistName: string;
  trackName: string;
  albumName: string;
};

const releaseGroupKey = (albumId: string) => albumId.trim().toLowerCase();

// A search hit names the release a song is sold as, not what that release is:
// the most listened one is often a hits album or a compilation. The artist's
// own release groups say which is the Album, EP or Single the song came out
// on, and when it came out. A provider that cannot answer leaves the hits
// unknown, which keeps the order the search gave.
async function artistReleaseGroups(artistMbid: string) {
  const facts = new Map<string, ReleaseGroupFacts>();
  if (!artistMbid) return facts;
  try {
    for (const album of await listArtistAlbums(artistMbid)) {
      const id = releaseGroupKey(String(album.id || ""));
      if (!id) continue;
      facts.set(id, {
        type: album.type,
        secondaryTypes: album.secondaryTypes,
        firstReleaseDate: album.firstReleaseDate,
      });
    }
  } catch {}
  return facts;
}

const releaseGroupOrder = (facts: ReleaseGroupFacts | undefined) =>
  releaseGroupRank({ type: facts?.type, secondaryTypes: facts?.secondaryTypes });

const releaseDateOrder = (facts: ReleaseGroupFacts | undefined) =>
  facts?.firstReleaseDate || "9999";

type SearchAlbum = { albumId: string; albumTitle: string | null; score: number };

function searchTrackAlbums(
  tracks: Awaited<ReturnType<typeof searchTracks>>,
  lookup: ReleaseGroupLookup,
) {
  const titleScore = (title: string) => scoreTextMatch(title, lookup.trackName);
  const albums = new Map<string, SearchAlbum>();
  for (const track of tracks) {
    const albumId = String(track.albumId || "").trim();
    const score = titleScore(track.title);
    if (!albumId || track.artistId !== lookup.artistMbid || score < 85) continue;
    const seen = albums.get(albumId);
    if (!seen || score > seen.score) {
      albums.set(albumId, { albumId, albumTitle: track.albumTitle, score });
    }
  }
  return [...albums.values()];
}

// The albums a song's search hits can take, best first: the album the request
// named, then the artist's own earliest Album, EP or Single, then the releases
// that carry the song later, earliest first. A hits album MusicBrainz types as
// a plain Album only loses to the single it followed on its release date.
function rankSearchAlbums(
  albums: SearchAlbum[],
  lookup: ReleaseGroupLookup,
  facts: Map<string, ReleaseGroupFacts>,
) {
  const onAlbum = (title: string | null) => Number(scoreTextMatch(title, lookup.albumName) >= 85);
  return albums
    .toSorted((left, right) => {
      const leftFacts = facts.get(releaseGroupKey(left.albumId));
      const rightFacts = facts.get(releaseGroupKey(right.albumId));
      return (
        onAlbum(right.albumTitle) - onAlbum(left.albumTitle) ||
        releaseGroupOrder(leftFacts) - releaseGroupOrder(rightFacts) ||
        releaseDateOrder(leftFacts).localeCompare(releaseDateOrder(rightFacts)) ||
        right.score - left.score
      );
    })
    .map((album) => album.albumId);
}

// The release group a song is on, found from the song itself, for a song whose
// album is not one of the artist's own, such as a soundtrack credited to the
// game. The album the song came with wins, then the release the artist put out
// themselves, earliest first. `accept` skips a release that does not list the
// song and stops the search when metadata cannot be read at all. MusicBrainz
// answers for a song the search index leaves out.
export async function findTrackReleaseGroup(
  lookup: ReleaseGroupLookup,
  { accept }: { accept?: (albumMbid: string) => Promise<boolean | null> } = {},
) {
  const tracks = await searchTracks(lookup.trackName, { artistName: lookup.artistName }).catch(
    () => [],
  );
  const albums = searchTrackAlbums(tracks, lookup);
  if (!albums.length) return musicbrainzFindTrackReleaseGroup(lookup).catch(() => null);
  const facts = lookup.albumName
    ? new Map<string, ReleaseGroupFacts>()
    : await artistReleaseGroups(lookup.artistMbid);
  for (const albumId of rankSearchAlbums(albums, lookup, facts)) {
    if (!accept) return albumId;
    const accepted = await accept(albumId);
    if (accepted === null) return null;
    if (accepted) return albumId;
  }
  return musicbrainzFindTrackReleaseGroup(lookup).catch(() => null);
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
