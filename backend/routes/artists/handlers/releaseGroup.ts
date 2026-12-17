import { Hono, type Context } from "hono";
import * as v from "valibot";
import { UUID_REGEX } from "../../../../lib/uuid.ts";
import { dbOps } from "../../../db/helpers/index.ts";
import { cacheFor, noCache } from "../../../middleware/cacheHeaders.ts";
import { requireStreamAuth } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import {
  fetchReleaseGroupCoverUrl,
  rememberReleaseGroupCoverUrl,
} from "../../../services/releaseGroupCoverService.ts";
import { selectAlbumCover } from "../../../services/imageRanking.ts";
import { deezerPreviewSearchPath } from "../../../../lib/deezerPreview.ts";
import { enrichTracksWithDeezerPreviews } from "../../../services/apiClients/index.ts";
import {
  getArtistByMbid,
  getAlbumByMbid,
  getAlbumTracksByAlbumMbid,
  isMetadataNotFoundError,
} from "../../../services/providers/metadataProvider.ts";
import {
  getLinkedDeezerArtistId,
  toLegacyReleaseGroupSummary,
} from "../../../services/providers/metadataMappers.ts";
import { logger } from "../../../services/logger.ts";
import {
  albumEditions,
  chooseAlbumEdition,
  editionOf,
  libraryRelease,
} from "../../../services/releaseResolver.ts";
import { asAppError } from "../../../../lib/errors.ts";
import { queryText } from "../utils.ts";

const coverQuery = v.object({
  refresh: v.optional(v.string()),
  artistName: queryText,
  albumTitle: queryText,
});

const coverImageQuery = v.object({ artist: queryText, title: queryText });

const editionQuery = v.object({ release: queryText });

const previewsQuery = v.object({
  artistMbid: queryText,
  deezerAlbumId: queryText,
  release: queryText,
});

const metadataUnavailable = <E extends AppEnv>(c: Context<E>, error: unknown) => {
  c.header("Cache-Control", "no-store");
  return c.json({ error: "Metadata unavailable", message: asAppError(error)?.message }, 502);
};

function resolveReleaseGroupCoverUrl(
  mbid: string,
  album: Awaited<ReturnType<typeof getAlbumByMbid>>,
) {
  return rememberReleaseGroupCoverUrl(mbid, album.cover || selectAlbumCover(album.images)?.url);
}

const previewUrlForTrack = (
  artist: string,
  title: string,
  durationMs?: number | null,
  album?: {
    title?: string | null;
    artist?: string | null;
    position?: number | null;
    disc?: number | null;
  },
) => (artist && title ? deezerPreviewSearchPath(artist, title, durationMs, album) : null);

function formatReleaseGroupTrack(
  track: Awaited<ReturnType<typeof getAlbumTracksByAlbumMbid>>[number],
  albumArtist: string,
  albumTitle: string,
) {
  const id = track.recordingId || track.id;
  const position = track.trackPosition || track.trackNumber || 0;
  const discNumber = track.mediumNumber || 1;
  const previewArtist = track.credits?.[0]?.name.trim() || albumArtist;
  return {
    id,
    mbid: id,
    title: track.title,
    trackName: track.title,
    trackNumber: position,
    discNumber,
    discTitle: track.discTitle,
    position,
    releaseMbid: track.releaseMbid || null,
    length: track.durationMs || null,
    popular: Boolean(track.popular),
    preview_url: previewUrlForTrack(previewArtist, track.title, track.durationMs, {
      title: albumTitle,
      artist: albumArtist,
      position,
      disc: discNumber,
    }),
    ...(track.credits && { credits: track.credits }),
  };
}

async function resolvePreviewArtistInfo(
  requestedArtistMbid: string,
  album: Awaited<ReturnType<typeof getAlbumByMbid>>,
) {
  const primaryArtist = album.artists[0];
  const fallbackName = primaryArtist ? primaryArtist.name : "";
  const fallbackMbid = primaryArtist ? primaryArtist.id : "";
  const artistMbid = UUID_REGEX.test(requestedArtistMbid) ? requestedArtistMbid : fallbackMbid;
  if (!artistMbid) return { deezerArtistId: "", artistName: fallbackName };
  const override = dbOps.getArtistOverride(artistMbid);
  if (override?.deezerArtistId) {
    return { deezerArtistId: override.deezerArtistId, artistName: fallbackName };
  }
  const targetMbid = override?.musicbrainzId || artistMbid;
  const metadataArtist = await getArtistByMbid(targetMbid).catch(() => null);
  if (!metadataArtist) return { deezerArtistId: "", artistName: fallbackName };
  return {
    deezerArtistId: getLinkedDeezerArtistId(metadataArtist.links) || "",
    artistName: metadataArtist.name || fallbackName,
  };
}

type ReleaseLike =
  | Awaited<ReturnType<typeof getAlbumByMbid>>["releases"][number]
  | null
  | undefined;

type LabelCredit = { id: string | null; name: string; catalogNumber: string | null };

function dedupeLabelCredits(entries: LabelCredit[]) {
  const byId = new Map<string, LabelCredit>();
  for (const entry of entries) {
    const key = entry.id ?? `name:${entry.name.toLowerCase()}`;
    if (!byId.has(key)) byId.set(key, entry);
  }
  return [...byId.values()];
}

function extractReleaseLabels(release: ReleaseLike, albumLabels: LabelCredit[] = []) {
  if (!release) return dedupeLabelCredits(albumLabels);
  if (release.labels.length > 0) return dedupeLabelCredits(release.labels);
  if (release.label.length > 0) {
    const byName = new Map(albumLabels.map((entry) => [entry.name.toLowerCase(), entry]));
    return dedupeLabelCredits(
      release.label.map(
        (name) => byName.get(name.toLowerCase()) ?? { id: null, name, catalogNumber: null },
      ),
    );
  }
  return dedupeLabelCredits(albumLabels);
}

export default new Hono<AppEnv>()
  .basePath("/artists")
  .get("/release-group/:mbid", cacheFor(3600), async (c) => {
    const mbid = c.req.param("mbid");
    try {
      if (!UUID_REGEX.test(mbid)) {
        return c.json({ error: "Invalid MBID format" }, 400);
      }

      const album = await getAlbumByMbid(mbid);
      const primaryArtist = Array.isArray(album.artists) ? album.artists[0] : null;
      const primaryRelease = chooseAlbumEdition(album, undefined);
      return c.json(
        {
          ...toLegacyReleaseGroupSummary(album, primaryArtist),
          genres: Array.isArray(album.genres) ? album.genres : [],
          labels: extractReleaseLabels(primaryRelease, album.labels),
          overview: album.overview || "",
          coverUrl: resolveReleaseGroupCoverUrl(mbid, album),
          ...(album.recordingCredits && { recordingCredits: album.recordingCredits }),
          ...(album.recordingRelations && { recordingRelations: album.recordingRelations }),
        },
        200,
      );
    } catch (error) {
      const failure = asAppError(error);
      logger.error("releaseGroup", `Error in release-group details route for ${mbid}:`, {
        message: failure?.message,
      });
      if (isMetadataNotFoundError(error)) {
        return c.json({ error: "Release not found", message: failure?.message }, 404);
      }
      c.header("Expires", "0");
      return metadataUnavailable(c, error);
    }
  })
  .get("/release-group/:mbid/cover", validate("query", coverQuery), async (c) => {
    const mbid = c.req.param("mbid");
    const query = c.req.valid("query");
    const bypassCache = query.refresh === "true";
    try {
      if (!UUID_REGEX.test(mbid)) {
        return c.json({ error: "Invalid MBID format", images: [] }, 400);
      }
      const cover = await fetchReleaseGroupCoverUrl(mbid, {
        artistName: query.artistName,
        albumTitle: query.albumTitle,
        bypassCache,
      });
      if (cover.imageUrl) {
        c.header("Cache-Control", bypassCache ? "no-store" : "public, max-age=31536000, immutable");
        return c.json(
          {
            images: [
              {
                image: cover.imageUrl,
                front: true,
                types: cover.types.length ? cover.types : ["Front"],
              },
            ],
            notFound: false,
            transientError: false,
          },
          200,
        );
      }
      if (cover.notFound) {
        c.header("Cache-Control", bypassCache ? "no-store" : "public, max-age=3600");
        return c.json({ images: [], notFound: true, transientError: false }, 200);
      }
      c.header(
        "Cache-Control",
        bypassCache ? "no-store" : "public, max-age=60, stale-while-revalidate=300",
      );
      return c.json({ images: [], notFound: false, transientError: true }, 200);
    } catch (error) {
      logger.error("releaseGroup", `Error in release-group cover route for ${mbid}:`, {
        message: asAppError(error)?.message,
      });
      c.header("Cache-Control", bypassCache ? "no-store" : "public, max-age=60");
      return c.json({ images: [], notFound: false, transientError: true }, 200);
    }
  })
  .get(
    "/release-group/:mbid/cover/image",
    requireStreamAuth,
    validate("query", coverImageQuery),
    async (c) => {
      const mbid = c.req.param("mbid");
      if (!UUID_REGEX.test(mbid)) return c.json({ error: "Invalid MBID format" }, 400);
      const { artist, title } = c.req.valid("query");
      const cover = await fetchReleaseGroupCoverUrl(mbid, {
        artistName: artist,
        albumTitle: title,
        listedWithoutCover: Boolean(title),
      }).catch(() => null);
      if (!cover?.imageUrl) {
        c.header("Cache-Control", cover?.notFound ? "private, max-age=3600" : "no-store");
        return c.json({ error: "Cover not found" }, 404);
      }
      c.header("Cache-Control", "private, max-age=86400");
      return c.redirect(cover.imageUrl, 302);
    },
  )
  .get("/release-group/:mbid/editions", noCache, async (c) => {
    const mbid = c.req.param("mbid");
    if (!UUID_REGEX.test(mbid)) return c.json({ error: "Invalid MBID format" }, 400);
    try {
      const group = await getAlbumByMbid(mbid, { withFallbackReleases: true });
      const current = libraryRelease(group);
      const editions = albumEditions(group, current);
      const releaseById = new Map(group.releases.map((release) => [release.id, release]));
      const libraryId = editionOf(editions, current)?.id ?? null;
      return c.json(
        {
          editions: editions.map(({ id, name, date, trackCount }) => ({
            id,
            name,
            date,
            trackCount,
            labels: extractReleaseLabels(
              id === libraryId && current ? current : releaseById.get(id),
              group.labels,
            ),
          })),
          library: libraryId,
        },
        200,
      );
    } catch (error) {
      const failure = asAppError(error);
      if (isMetadataNotFoundError(error)) {
        return c.json({ error: "Release not found", message: failure?.message }, 404);
      }
      logger.info("releaseGroup", "Album editions unavailable", {
        mbid,
        message: failure?.message,
      });
      return metadataUnavailable(c, error);
    }
  })
  .get("/release-group/:mbid/tracks", noCache, validate("query", editionQuery), async (c) => {
    const mbid = c.req.param("mbid");
    if (!UUID_REGEX.test(mbid)) return c.json({ error: "Invalid MBID format" }, 400);
    const { release } = c.req.valid("query");
    try {
      const [album, tracks] = await Promise.all([
        getAlbumByMbid(mbid, { withFallbackReleases: true }).catch(() => null),
        getAlbumTracksByAlbumMbid(mbid, {
          chooseRelease: (group) => chooseAlbumEdition(group, release),
        }),
      ]);
      const albumArtist = album?.artists[0]?.name.trim() || "";
      const albumTitle = album?.title.trim() || "";
      return c.json(
        tracks.map((track) => formatReleaseGroupTrack(track, albumArtist, albumTitle)),
        200,
      );
    } catch (error) {
      const failure = asAppError(error);
      logger.error("releaseGroup", "Error fetching release group tracks:", {
        message: failure?.message,
      });
      return c.json({ error: "Failed to fetch tracks", message: failure?.message }, 500);
    }
  })
  .get("/release-group/:mbid/previews", noCache, validate("query", previewsQuery), async (c) => {
    const mbid = c.req.param("mbid");
    if (!UUID_REGEX.test(mbid)) return c.json({ error: "Invalid MBID format" }, 400);
    const query = c.req.valid("query");
    const previews: Record<
      string,
      { preview_url: string; previewProvider?: string; previewTrackId?: string }
    > = {};
    try {
      const [album, tracks] = await Promise.all([
        getAlbumByMbid(mbid),
        getAlbumTracksByAlbumMbid(mbid, {
          chooseRelease: (group) => chooseAlbumEdition(group, query.release),
        }),
      ]);
      const { deezerArtistId, artistName } = await resolvePreviewArtistInfo(
        query.artistMbid,
        album,
      );
      const releaseSegment = query.release ? `${query.release}:` : "";
      const artistKey = query.deezerAlbumId || deezerArtistId || artistName;
      const previewed = await enrichTracksWithDeezerPreviews(tracks, {
        artistName,
        deezerArtistId,
        deezerAlbumId: query.deezerAlbumId,
        albumTitle: album.title,
        releaseType: album.type,
        releaseDate: album.releaseDate || "",
        cacheKey: `release-group:${mbid}:${releaseSegment}${artistKey}`,
      });
      for (const track of previewed) {
        if (!track.preview_url) continue;
        previews[track.recordingId || track.id] = {
          preview_url: track.preview_url,
          previewProvider: track.previewProvider,
          previewTrackId: track.previewTrackId,
        };
      }
    } catch (error) {
      logger.info("releaseGroup", "Release previews unavailable", {
        mbid,
        message: asAppError(error)?.message,
      });
    }
    return c.json({ previews }, 200);
  });
