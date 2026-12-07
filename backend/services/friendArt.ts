import * as v from "valibot";
import { db } from "../config/db-sqlite.ts";
import { dbOps } from "../db/helpers/index.ts";
import { findDeezerAlbumCover } from "./apiClients/deezer.ts";
import { guessArtistMbid } from "./artistMatch.ts";
import { getArtistImage } from "./imageService.ts";
import { getLibraryArtwork } from "./libraryArtwork.ts";
import { buildStableImageProxyUrl } from "./imageProxyService.ts";
import { selectAlbumCover } from "./imageRanking.ts";
import { getAlbumByMbid, isMetadataNotFoundError } from "./providers/metadataProvider.ts";
import { MBID_PATTERN } from "../../lib/mbid.ts";
import { withOwnedTracks } from "./queueTracks.ts";
import { wrappedKey } from "./wrapped/metrics.ts";

const NOT_FOUND = "NOT_FOUND";

type AlbumArtRow = { id: number; groupMbid: string | null };

const libraryAlbum = db.prepare<[string, string], AlbumArtRow>(
  `SELECT album.id, album.release_group_mbid AS groupMbid FROM library_albums AS album
   JOIN library_artists AS artist ON artist.id = album.artist_id
   WHERE album.title = ? COLLATE NOCASE AND artist.name = ? COLLATE NOCASE
   LIMIT 1`,
);
const libraryArtist = db.prepare<[string], { id: number }>(
  "SELECT id FROM library_artists WHERE name = ? COLLATE NOCASE LIMIT 1",
);
const libraryAlbumByMbid = db.prepare<[string, string, string], AlbumArtRow>(
  `SELECT id, release_group_mbid AS groupMbid FROM library_albums
   WHERE release_group_mbid = ? OR mbid = ?
   ORDER BY release_group_mbid = ? DESC, id LIMIT 1`,
);
const libraryAlbumByMbidNocase = db.prepare<[string, string, string], AlbumArtRow>(
  `SELECT id, release_group_mbid AS groupMbid FROM library_albums
   WHERE lower(release_group_mbid) = ? OR lower(mbid) = ?
   ORDER BY lower(release_group_mbid) = ? DESC, id LIMIT 1`,
);
const libraryArtistByMbid = db.prepare<[string], { id: number }>(
  "SELECT id FROM library_artists WHERE mbid = ? LIMIT 1",
);
const libraryArtistByMbidNocase = db.prepare<[string], { id: number }>(
  "SELECT id FROM library_artists WHERE lower(mbid) = ? LIMIT 1",
);

const lookups = new Map<string, Promise<string | null>>();

type ArtQuery = { artist: string; album?: string; mbid?: string; track?: string };

async function lookupArt(key: string, { artist, album, track }: ArtQuery, mbid: string | null) {
  try {
    let found: string | null = null;
    let transientError = false;
    if (album) {
      if (mbid) {
        const metadata = await getAlbumByMbid(mbid).catch((error: unknown) => {
          if (!isMetadataNotFoundError(error)) transientError = true;
          return null;
        });
        const cover = metadata?.cover || selectAlbumCover(metadata?.images)?.url;
        found = buildStableImageProxyUrl(cover);
      }
      found ||= await findDeezerAlbumCover(artist, album, track);
    } else {
      const artistMbid = mbid || (await guessArtistMbid(artist));
      if (artistMbid) {
        const result = await getArtistImage(artistMbid);
        if (result.transientError) return null;
        found = result.url;
      }
    }
    if (!found && transientError) return null;
    dbOps.setImage(key, found ?? NOT_FOUND);
    return found;
  } catch {
    return null;
  }
}

export async function friendArt(query: ArtQuery, requestedWidth = 0) {
  const { artist, album, mbid, track } = query;
  const id = mbid && MBID_PATTERN.test(mbid) ? mbid.toLowerCase() : null;
  const albumByMbid =
    album && id
      ? libraryAlbumByMbid.get(id, id, id) || libraryAlbumByMbidNocase.get(id, id, id)
      : undefined;
  const localAlbum = album ? albumByMbid || libraryAlbum.get(album, artist) : null;
  const local = album
    ? localAlbum
    : id
      ? libraryArtistByMbid.get(id) || libraryArtistByMbidNocase.get(id)
      : libraryArtist.get(artist);
  const file = local
    ? await getLibraryArtwork(album ? "album" : "artist", String(local.id), requestedWidth).catch(
        () => null,
      )
    : null;
  if (file) return { file };
  const catalogueId = albumByMbid?.groupMbid?.toLowerCase() || id;
  const trackKey = album && track ? `\u0000${wrappedKey(track)}` : "";
  const key = id
    ? `friend:${album ? "album" : "artist"}:${id}${trackKey}`
    : `friend:${wrappedKey(artist)}\u0000${album ? wrappedKey(album) : ""}${trackKey}`;
  const cached = dbOps.getImage(key)?.imageUrl;
  if (cached) return { url: cached === NOT_FOUND ? null : cached };
  let lookup = lookups.get(key);
  if (!lookup) {
    lookup = lookupArt(key, query, catalogueId).finally(() => lookups.delete(key));
    lookups.set(key, lookup);
  }
  return { url: await lookup };
}

const friendArtUrl = ({
  artist,
  album,
  mbid,
  track,
}: {
  artist: string;
  album?: string | null;
  mbid?: string | null;
  track?: string;
}) =>
  `/api/hub-link/friends/art?${new URLSearchParams({
    artist,
    ...(album && { album }),
    ...(mbid && { mbid }),
    ...(album && track && { track }),
  })}`;

export const withArt = <
  Track extends { title: string; artist: string; album: string | null; albumMbid?: string | null },
>({
  albumMbid,
  ...track
}: Track) => ({
  ...track,
  artworkUrl: friendArtUrl({
    artist: track.artist,
    album: track.album,
    mbid: track.album && albumMbid,
    track: track.title,
  }),
});

const ranked = <Entries extends v.ObjectEntries>(entries: Entries) =>
  v.array(v.object({ ...entries, plays: v.number() }));
const mbid = v.nullish(v.string());

const obscurityArtistSchema = v.object({ name: v.string(), listeners: v.number() });
const obscuritySchema = v.object({
  medianListeners: v.number(),
  sampledArtists: v.number(),
  deepest: v.nullish(obscurityArtistSchema),
  mainstream: v.nullish(obscurityArtistSchema),
});

export const topPlaysSchema = v.object({
  artists: ranked({ name: v.string(), mbid }),
  albums: ranked({ title: v.string(), artist: v.string(), mbid }),
  tracks: ranked({ title: v.string(), artist: v.string(), mbid, albumMbid: mbid }),
  stats: v.nullish(
    v.object({
      plays: v.number(),
      minutes: v.number(),
      artists: v.number(),
      hours: v.array(v.number()),
      uniqueTracks: v.optional(v.number()),
      streakDays: v.optional(v.number()),
      albumPlayRate: v.optional(v.number()),
      discoveryRate: v.optional(v.number()),
      heatmap: v.optional(v.array(v.number())),
      genres: v.optional(
        v.array(v.object({ key: v.string(), name: v.string(), share: v.number() })),
      ),
      decades: v.optional(v.array(v.object({ decade: v.number(), share: v.number() }))),
      obscurity: v.optional(v.nullish(obscuritySchema)),
    }),
  ),
});

export type TopPlays = v.InferOutput<typeof topPlaysSchema>;

export const topPlaysWithArt = (top: TopPlays) => {
  const ownedTracks = withOwnedTracks(
    top.tracks.map((track) => ({
      artistName: track.artist,
      trackName: track.title,
      trackMbid: track.mbid,
      albumMbid: track.albumMbid,
    })),
  );
  return {
    ...top,
    artists: top.artists.map((artist) => ({
      ...artist,
      artworkUrl: friendArtUrl({ artist: artist.name, mbid: artist.mbid }),
    })),
    albums: top.albums.map((album) => ({
      ...album,
      artworkUrl: friendArtUrl({ artist: album.artist, album: album.title, mbid: album.mbid }),
    })),
    tracks: top.tracks.map((track, index) => ({
      ...track,
      owned: ownedTracks[index]?.owned ?? null,
    })),
  };
};
