import { Hono } from "hono";
import * as v from "valibot";
import { UUID_REGEX } from "../../../../lib/uuid.ts";
import { noCache } from "../../../middleware/cacheHeaders.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import {
  buildLibraryArtworkUrl,
  getLibraryArtworkVersions,
} from "../../../services/libraryArtwork.ts";
import {
  buildCustomArtworkUrl,
  getCustomArtworkMap,
} from "../../../services/customArtworkService.ts";
import { buildQueueTrack } from "../../../services/queueTracks.ts";
import { getReleaseFeed, getReleaseRail } from "../../../services/discovery/releaseFeed.ts";
import {
  getLibraryReadModelForAlbumReferences,
  getLibraryReadModelForArtists,
} from "../../../services/libraryReadModel.ts";
import {
  getLibraryArtistMbids,
  getLibraryArtistProjection,
  getRecentlyAddedLibraryArtists,
} from "../../../services/libraryQueryService.ts";
import { asAppError } from "../../../../lib/errors.ts";

const ARTIST_LOOKUP_BATCH_MAX = 100;
const ALBUM_LOOKUP_BATCH_MAX = 100;
const RAIL_RELEASE_LIMIT = 24;

const releaseFeedQuery = v.object({
  when: v.picklist(["released", "upcoming"]),
  offset: v.optional(v.pipe(v.string(), v.toNumber(), v.integer(), v.minValue(0))),
  limit: v.optional(v.pipe(v.string(), v.toNumber(), v.integer(), v.minValue(1), v.maxValue(100))),
});

type ReadAlbum = ReturnType<typeof getLibraryReadModelForAlbumReferences>["albums"][number];
type ReadTrack = ReturnType<typeof getLibraryReadModelForAlbumReferences>["tracks"][number];
type ReadArtist = ReturnType<typeof getLibraryReadModelForArtists>["artists"][number];

const libraryAlbumLookup = (albums: ReadAlbum[], reference: string) => {
  const value = String(reference || "").trim();
  if (!value) return undefined;
  return albums.find((album) =>
    [album.mbid, album.releaseGroupMbid, album.identityKey].some(
      (candidate) => String(candidate || "").trim() === value,
    ),
  );
};

const libraryAlbumStatus = (album: ReadAlbum) => {
  const { trackCount, trackFileCount } = album.statistics;
  if (album.trackListComplete === false || trackCount > trackFileCount) return "partial";
  return album.available ? "available" : "partial";
};

const libraryAlbumResult = (album: ReadAlbum, ownedTrackMbids: string[] = []) => {
  const { trackCount, trackFileCount, sizeOnDisk, percentOfTracks } = album.statistics;
  return {
    inLibrary: true,
    fromLibraryIndex: true,
    libraryAlbumId: String(album.id),
    libraryArtistId: String(album.artistId),
    status: libraryAlbumStatus(album),
    monitored: album.monitored,
    managed: Boolean(album.managed),
    trackListComplete: album.trackListComplete !== false,
    ...(album.trackListComplete !== false && { percentOfTracks }),
    sizeOnDisk,
    trackCount,
    trackFileCount,
    ownedTrackMbids,
    albumName: String(album.albumName || album.title || "").trim(),
    releaseDate: String(album.releaseDate || "").trim(),
  };
};

const toLibraryArtist = (
  artist: ReturnType<typeof getLibraryArtistProjection>[number] | ReadArtist,
  libraryId?: string | number,
) => ({
  ...artist,
  ...(libraryId != null && { libraryId: String(libraryId) }),
  added: artist.addedAt,
});

const toLibraryAlbum = (album: ReadAlbum, libraryId?: string | number) => ({
  ...album,
  ...(libraryId != null && { libraryId: String(libraryId) }),
  title: album.albumName,
  albumType: "Album",
});

const ownedLibraryAlbums = (albums: ReadAlbum[]) => {
  const owned = albums.filter((album) => album.statistics.trackFileCount > 0);
  const versions = getLibraryArtworkVersions(
    "album",
    owned.map((album) => album.id),
  );
  const customArtwork = getCustomArtworkMap(
    "album",
    owned.map((album) => album.id),
  );
  return owned.map((album) => {
    const custom = customArtwork.get(String(album.id));
    return {
      libraryId: String(album.id),
      releaseGroupMbid: album.releaseGroupMbid,
      title: album.title,
      releaseDate: album.releaseDate,
      partial:
        album.trackListComplete === false ||
        album.statistics.trackCount > album.statistics.trackFileCount,
      coverUrl: custom
        ? buildCustomArtworkUrl("album", album.id, custom)
        : buildLibraryArtworkUrl("album", album.id, versions.get(String(album.id))),
    };
  });
};

const ownedLibraryTracks = (
  mbid: string,
  albums: ReadAlbum[],
  tracks: ReadTrack[],
  ownedAlbums: ReturnType<typeof ownedLibraryAlbums>,
) => {
  const albumsById = new Map(albums.map((album) => [album.id, album]));
  const albumCoverById = new Map(ownedAlbums.map((album) => [album.libraryId, album.coverUrl]));
  const candidates = tracks
    .flatMap((track) => {
      if (!track.available) return [];
      const album = albumsById.get(track.albumId);
      if (!album) return [];
      return [{ track, album, directlyOwned: album.artistMbid === mbid }];
    })
    .sort((left, right) => Number(right.directlyOwned) - Number(left.directlyOwned));
  const customTrackArtwork = getCustomArtworkMap(
    "track",
    candidates.map(({ track }) => track.id),
  );
  return candidates.map(({ track, album }) => {
    const custom = customTrackArtwork.get(String(track.id));
    return buildQueueTrack({
      id: track.id,
      title: track.title,
      artistName: track.artistName,
      trackArtistMbid: track.artistMbid ?? null,
      trackArtistMbids: track.artistMbids ?? null,
      trackLibraryArtistId: track.libraryArtistId ?? null,
      mbid: track.mbid,
      albumId: album.id,
      albumTitle: album.title,
      albumMbid: album.mbid,
      albumReleaseGroupMbid: album.releaseGroupMbid,
      artistId: album.artistId,
      artistMbid: album.artistMbid,
      ownerArtistName: album.artistName,
      streamFormat: track.streamFormat,
      quality: track.quality,
      durationMs: track.durationMs,
      trackArtworkUrl: custom ? buildCustomArtworkUrl("track", track.id, custom) : null,
      albumCoverUrl: albumCoverById.get(String(album.id)) ?? null,
    });
  });
};

export function getArtistLibraryLookup(mbid: string) {
  const { artists, albums, tracks } = getLibraryReadModelForArtists({
    source: "all",
    availableOnly: false,
    mbids: [mbid],
    includeSharedAlbums: true,
  });
  const artist = artists.find((candidate) => candidate.mbid === mbid);
  const libraryArtistId = artist ? String(artist.id) : null;
  const ownedAlbums = ownedLibraryAlbums(albums);
  const ownedTracks = ownedLibraryTracks(mbid, albums, tracks, ownedAlbums);
  const found =
    getLibraryArtistProjection({ reference: mbid }).find(
      (candidate) => candidate.mbid === mbid && candidate.managed,
    ) ?? artist;
  if (found) {
    return {
      exists: true,
      artist: toLibraryArtist(found, found.id),
      albums: albums.map((album) => toLibraryAlbum(album, album.id)),
      fromLibraryIndex: true,
      libraryArtistId,
      ownedAlbums,
      ownedTracks,
    };
  }
  return {
    exists: false,
    artist: null,
    albums: [],
    fromLibraryIndex: true,
    libraryArtistId,
    ownedAlbums,
    ownedTracks,
  };
}

const mbidsInput = v.object({ mbids: v.optional(v.array(v.nullable(v.string()))) });

const uniqueMbids = (mbids: (string | null)[]) => [
  ...new Set(mbids.map((mbid) => String(mbid || "").trim()).filter(Boolean)),
];

export default new Hono<AppEnv>()
  .basePath("/library")
  .get("/lookup/:mbid", async (c) => {
    try {
      const mbid = c.req.param("mbid");
      if (!UUID_REGEX.test(mbid)) return c.json({ error: "Invalid MBID format" }, 400);
      return c.json(getArtistLibraryLookup(mbid), 200);
    } catch (error) {
      return c.json({ error: "Failed to lookup artist", message: asAppError(error)?.message }, 500);
    }
  })
  .post("/lookup/batch", validate("json", mbidsInput), (c) => {
    try {
      const { mbids } = c.req.valid("json");
      if (!mbids) return c.json({ error: "mbids must be an array" }, 400);
      const wanted = uniqueMbids(mbids);
      if (wanted.length > ARTIST_LOOKUP_BATCH_MAX) {
        return c.json(
          { error: `mbids must contain at most ${ARTIST_LOOKUP_BATCH_MAX} unique values` },
          400,
        );
      }
      const existingArtistIds = getLibraryArtistMbids({
        source: "all",
        availableOnly: false,
        mbids: wanted,
      });
      const results: Record<string, boolean> = {};
      for (const mbid of wanted) {
        results[mbid] = existingArtistIds.has(mbid);
      }
      return c.json(results, 200);
    } catch (error) {
      return c.json(
        { error: "Failed to batch lookup artists", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .post("/albums/lookup/batch", validate("json", mbidsInput), async (c) => {
    try {
      const { mbids } = c.req.valid("json");
      if (!mbids) return c.json({ error: "mbids must be an array" }, 400);
      const wanted = uniqueMbids(mbids);
      const results: Record<string, ReturnType<typeof libraryAlbumResult>> = {};
      if (wanted.length === 0) return c.json(results, 200);
      if (wanted.length > ALBUM_LOOKUP_BATCH_MAX) {
        return c.json(
          { error: `mbids must contain at most ${ALBUM_LOOKUP_BATCH_MAX} unique values` },
          400,
        );
      }
      const { albums: libraryAlbums, tracks: libraryTracks } =
        getLibraryReadModelForAlbumReferences({
          source: "all",
          availableOnly: false,
          references: wanted,
        });
      const tracksByAlbumId = new Map<string, ReadTrack[]>();
      for (const track of libraryTracks) {
        const albumTracks = tracksByAlbumId.get(String(track.albumId)) || [];
        albumTracks.push(track);
        tracksByAlbumId.set(String(track.albumId), albumTracks);
      }
      for (const foreignAlbumId of wanted) {
        const album = libraryAlbumLookup(libraryAlbums, foreignAlbumId);
        if (album) {
          const albumTracks = tracksByAlbumId.get(String(album.id)) || [];
          const trackCount = albumTracks.length;
          const trackFileCount = albumTracks.filter((track) => track.available).length;
          results[foreignAlbumId] = libraryAlbumResult(
            {
              ...album,
              available: trackFileCount > 0,
              statistics: {
                ...album.statistics,
                trackCount,
                trackFileCount,
                percentOfTracks: trackCount > 0 ? (trackFileCount / trackCount) * 100 : 0,
              },
            },
            albumTracks
              .filter((track) => track.available && track.mbid)
              .map((track) => String(track.mbid).trim())
              .filter(Boolean),
          );
        }
      }

      return c.json(results, 200);
    } catch (error) {
      return c.json(
        { error: "Failed to batch lookup albums", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .get("/recent", noCache, (c) => {
    try {
      const artists = getRecentlyAddedLibraryArtists({ availableOnly: true, limit: 20 });
      const versions = getLibraryArtworkVersions(
        "artist",
        artists.map((artist) => artist.id),
      );
      const recent = artists.map((artist) => ({
        ...artist,
        added: artist.addedAt,
        coverUrl: buildLibraryArtworkUrl("artist", artist.id, versions.get(artist.id)),
      }));
      return c.json(recent, 200);
    } catch (error) {
      return c.json(
        { error: "Failed to fetch recent artists", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .get("/recent-releases", async (c) => {
    try {
      const releases = await getReleaseRail({
        userId: c.var.user?.id ?? null,
        limit: RAIL_RELEASE_LIMIT,
      });
      c.header("Cache-Control", "private, no-store");
      return c.json(releases, 200);
    } catch (error) {
      return c.json(
        { error: "Failed to fetch recent releases", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .get("/releases", validate("query", releaseFeedQuery), async (c) => {
    const { when, offset = 0, limit = 24 } = c.req.valid("query");
    try {
      const feed = await getReleaseFeed({ userId: c.var.user?.id ?? null, when, offset, limit });
      c.header("Cache-Control", "private, no-store");
      return c.json(feed, 200);
    } catch (error) {
      return c.json(
        { error: "Failed to fetch releases", message: asAppError(error)?.message },
        500,
      );
    }
  });
