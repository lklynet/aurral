import type { profileListening } from "./wrapped/profileListening.ts";
import * as v from "valibot";
import { db } from "../config/db-sqlite.ts";
import type { LibraryAlbumsRow } from "../db/rows.ts";
import { dbOps } from "../db/helpers/index.ts";
import { findItunesAlbumCover } from "./apiClients/itunes.ts";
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

async function lookupAlbumArt(
  artist: string,
  album: string,
  track: string | undefined,
  mbid: string | null,
) {
  let found: string | null = null;
  const state = { transientError: false };
  if (mbid) {
    const metadata = await getAlbumByMbid(mbid).catch((error: unknown) => {
      if (!isMetadataNotFoundError(error)) state.transientError = true;
      return null;
    });
    const cover = metadata?.cover || selectAlbumCover(metadata?.images)?.url;
    found = buildStableImageProxyUrl(cover);
  }
  found ||= await findItunesAlbumCover({ artistName: artist, albumTitle: album, trackName: track });
  return { found, transientError: state.transientError };
}

async function lookupArt(key: string, { artist, album, track }: ArtQuery, mbid: string | null) {
  try {
    let found: string | null = null;
    if (album) {
      const result = await lookupAlbumArt(artist, album, track, mbid);
      if (!result.found && result.transientError) return null;
      found = result.found;
    } else {
      const artistMbid = mbid || (await guessArtistMbid(artist));
      if (artistMbid) {
        const result = await getArtistImage(artistMbid);
        if (result.transientError) return null;
        found = result.url;
      }
    }
    dbOps.setImage(key, found ?? NOT_FOUND);
    return found;
  } catch {
    return null;
  }
}

function findLocalFriendArtTarget(query: ArtQuery, id: string | null) {
  if (query.album) {
    const albumByMbid = id
      ? libraryAlbumByMbid.get(id, id, id) || libraryAlbumByMbidNocase.get(id, id, id)
      : undefined;
    return {
      local: albumByMbid || libraryAlbum.get(query.album, query.artist) || null,
      catalogueId: albumByMbid?.groupMbid?.toLowerCase() || id,
    };
  }
  const localArtist = id
    ? libraryArtistByMbid.get(id) || libraryArtistByMbidNocase.get(id)
    : libraryArtist.get(query.artist);
  return { local: localArtist || null, catalogueId: id };
}

function buildFriendArtCacheKey(query: ArtQuery, id: string | null) {
  const trackKey = query.album && query.track ? `\u0000${wrappedKey(query.track)}` : "";
  if (id) return `friend:${query.album ? "album" : "artist"}:${id}${trackKey}`;
  const albumPart = query.album ? wrappedKey(query.album) : "";
  return `friend:${wrappedKey(query.artist)}\u0000${albumPart}${trackKey}`;
}

export async function friendArt(query: ArtQuery, requestedWidth = 0) {
  const id = query.mbid && MBID_PATTERN.test(query.mbid) ? query.mbid.toLowerCase() : null;
  const { local, catalogueId } = findLocalFriendArtTarget(query, id);
  const file = local
    ? await getLibraryArtwork(
        query.album ? "album" : "artist",
        String(local.id),
        requestedWidth,
      ).catch(() => null)
    : null;
  if (file) return { file };
  const key = buildFriendArtCacheKey(query, id);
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
        v.array(
          v.object({
            key: v.string(),
            name: v.string(),
            share: v.number(),
            artists: v.optional(
              v.array(v.object({ name: v.string(), mbid: v.nullish(v.string()) })),
            ),
          }),
        ),
      ),
      decades: v.optional(v.array(v.object({ decade: v.number(), share: v.number() }))),
      obscurity: v.optional(v.nullish(obscuritySchema)),
    }),
  ),
});

export type TopPlays = v.InferOutput<typeof topPlaysSchema>;

const namedAlbumGroups = db.prepare<
  [string],
  Pick<LibraryAlbumsRow, "release_group_mbid" | "identity_key"> & { position: number }
>(
  `SELECT wanted.key AS position, album.release_group_mbid, album.identity_key
   FROM json_each(?) AS wanted
   CROSS JOIN library_albums AS album ON album.title = (wanted.value ->> 'title') COLLATE NOCASE
   JOIN library_artists AS artist ON artist.id = album.artist_id
   WHERE artist.name = (wanted.value ->> 'artist') COLLATE NOCASE AND (wanted.value ->> 'mbid') IS NULL
   GROUP BY wanted.key HAVING count(*) = 1`,
);

function profileAlbums(
  albums: TopPlays["albums"],
  local?: ReturnType<typeof profileListening>["albums"],
) {
  const matches = albums.some((album, index) => !album.mbid && !local?.[index]?.libraryKey)
    ? namedAlbumGroups.all(JSON.stringify(albums))
    : [];
  const groups = new Map(matches.map((row) => [row.position, row]));
  return albums.map((album, index) => {
    const known = local?.[index];
    const match = known?.libraryKey ? undefined : groups.get(index);
    const mbid = album.mbid || match?.release_group_mbid || null;
    return {
      ...album,
      mbid,
      libraryKey: known?.libraryKey ?? (!mbid ? match?.identity_key : undefined),
      bpm: known?.bpm,
      artworkUrl: friendArtUrl({ artist: album.artist, album: album.title, mbid }),
    };
  });
}

export const topPlaysWithArt = (
  top: TopPlays,
  local?: ReturnType<typeof profileListening> & {
    songs: { album: string | null; durationMs?: number | null }[];
  },
) => {
  const songs = local?.songs ?? [];
  const ownedTracks = withOwnedTracks(
    top.tracks.map((track, index) => ({
      albumName: songs[index]?.album,
      durationMs: songs[index]?.durationMs,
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
    albums: profileAlbums(top.albums, local?.albums),
    ...(local && {
      listening: {
        ...local.listening,
        periods: local.listening.periods.map(({ album, ...period }) => ({
          ...period,
          album: album && { ...album, artworkUrl: friendArtUrl({ ...album, album: album.title }) },
        })),
      },
    }),
    tracks: top.tracks.map((track, index) => ({
      ...track,
      owned: ownedTracks[index]?.owned ?? null,
      ...(!ownedTracks[index]?.owned &&
        songs[index]?.album && {
          artworkUrl: friendArtUrl({
            artist: track.artist,
            album: songs[index].album,
            track: track.title,
            mbid: track.albumMbid,
          }),
        }),
    })),
    ...(top.stats?.genres && {
      stats: {
        ...top.stats,
        genres: top.stats.genres.map((genre) => ({
          ...genre,
          ...(genre.artists?.length && {
            artists: genre.artists.map((artist) => ({
              ...artist,
              artworkUrl: friendArtUrl({ artist: artist.name, mbid: artist.mbid }),
            })),
          }),
        })),
      },
    }),
  };
};
