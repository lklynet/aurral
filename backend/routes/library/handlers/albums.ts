import { Hono, type Context } from "hono";
import * as v from "valibot";
import { libraryManager } from "../../../services/libraryManager.ts";
import { cacheFor, noCache } from "../../../middleware/cacheHeaders.ts";
import { requireAuth, requirePermission } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import { logger } from "../../../services/logger.ts";
import { asAppError } from "../../../../lib/errors.ts";
import { UUID_REGEX } from "../../../../lib/uuid.ts";
import { isErrorStatus, isFailure } from "../../shared/errorStatus.ts";
import { resolveDeezerAlbumToMbid } from "../../../services/apiClients/index.ts";
import {
  recordAlbumRequested,
  recordAlbumSearchCompleted,
} from "../../../services/aurralHistoryService.ts";

type AlbumFailure = { error?: string; statusCode?: number };

const sendFailure = <E extends AppEnv>(
  c: Context<E>,
  { error, statusCode, ...details }: AlbumFailure,
) => c.json({ ...details, error }, isErrorStatus(statusCode) ? statusCode : 500);

const id = v.union([v.string(), v.number()]);

const listQuery = v.object({
  artistId: v.optional(v.string()),
});

const addInput = v.object({
  artistId: v.optional(id),
  releaseGroupMbid: v.optional(v.string()),
  albumName: v.optional(v.string()),
});

const requestInput = v.object({
  albumMbid: v.optional(v.nullable(v.string())),
  albumName: v.optional(v.nullable(v.string())),
  artistMbid: v.optional(v.nullable(v.string())),
  artistName: v.optional(v.nullable(v.string())),
  releaseMbid: v.optional(v.nullable(v.pipe(v.string(), v.regex(UUID_REGEX)))),
});

const editionInput = v.object({ releaseMbid: v.pipe(v.string(), v.regex(UUID_REGEX)) });

const monitoredInput = v.object({ monitored: v.optional(v.boolean()) });

const deleteQuery = v.object({ deleteFiles: v.optional(v.string()) });

async function resolveAlbumMbidForAdd(
  artistId: string | number,
  releaseGroupMbid: string,
  albumName: string,
) {
  if (!releaseGroupMbid.startsWith("dz-")) return releaseGroupMbid;
  const artistName = libraryManager.getArtist(artistId)?.artistName || "";
  return resolveDeezerAlbumToMbid(artistName, albumName, releaseGroupMbid);
}

function recordAlbumRequestHistory(
  result: Awaited<ReturnType<typeof libraryManager.requestAlbumFromSearch>>,
  fallback: { albumName: string; artistName: string; artistMbid: string },
  user: AppEnv["Variables"]["user"],
) {
  const historyAlbum = {
    albumId: result.album.id,
    albumName: result.album.albumName || fallback.albumName,
    artistName: result.artist.artistName || fallback.artistName,
    artistMbid: result.artist.mbid || fallback.artistMbid,
    user,
  };
  recordAlbumRequested({
    ...historyAlbum,
    requestGroupId: result.requestGroupId || result.album.requestGroupId,
  });
  if (result.status === "available") {
    recordAlbumSearchCompleted(historyAlbum);
  }
}

export default new Hono<AppEnv>()
  .basePath("/library")
  .get("/albums", cacheFor(5), validate("query", listQuery), async (c) => {
    const query = c.req.valid("query");
    try {
      const { artistId } = query;
      if (!artistId) return c.json({ error: "artistId parameter is required" }, 400);

      const albums = libraryManager.getAlbums(artistId);
      return c.json(
        albums.map((album) => ({
          ...album,
          title: album.albumName,
        })),
        200,
      );
    } catch (error) {
      return c.json({ error: "Failed to fetch albums", message: asAppError(error)?.message }, 500);
    }
  })
  .post(
    "/albums",
    requireAuth,
    requirePermission("addAlbum"),
    validate("json", addInput),
    async (c) => {
      const user = c.var.user;
      try {
        const { artistId, releaseGroupMbid, albumName } = c.req.valid("json");
        if (!artistId || !releaseGroupMbid || !albumName) {
          return c.json({ error: "artistId, releaseGroupMbid, and albumName are required" }, 400);
        }

        const mbid = await resolveAlbumMbidForAdd(artistId, releaseGroupMbid, albumName);
        if (!mbid) {
          return c.json(
            { error: "Could not resolve metadata for this album. Try a different album." },
            400,
          );
        }

        const album = await libraryManager.addAlbum(artistId, mbid, albumName, { user });
        if (isFailure(album)) {
          logger.error("library", `Failed to add album ${albumName}:`, { message: album.error });
          return c.json(
            { error: "Failed to add album", message: album.error, code: album.code || null },
            isErrorStatus(album.statusCode) ? album.statusCode : 503,
          );
        }
        recordAlbumRequested({
          albumId: album.id,
          requestGroupId: album.requestGroupId,
          albumName: album.albumName || albumName,
          artistName: album.artistName,
          artistMbid: album.artistMbid,
          user,
        });
        return c.json({ ...album, queued: false }, 201);
      } catch (error) {
        return c.json({ error: "Failed to add album", message: asAppError(error)?.message }, 500);
      }
    },
  )
  .post(
    "/albums/request",
    requireAuth,
    requirePermission("addAlbum"),
    validate("json", requestInput),
    async (c) => {
      const user = c.var.user;
      try {
        const { albumMbid, albumName, artistMbid, artistName, releaseMbid } = c.req.valid("json");
        if (!albumMbid || !albumName || !artistMbid || !artistName) {
          return c.json(
            { error: "albumMbid, albumName, artistMbid, and artistName are required" },
            400,
          );
        }

        const result = await libraryManager.requestAlbumFromSearch({
          albumMbid,
          albumName,
          artistName,
          artistMbid,
          releaseMbid,
          user,
        });
        recordAlbumRequestHistory(result, { albumName, artistName, artistMbid }, user);
        return c.json({ ...result, queued: result.jobIds.length > 0 }, 201);
      } catch (error) {
        const failure = asAppError(error);
        return c.json(
          {
            error: failure?.message || "Failed to request album",
            code: failure?.code || null,
          },
          isErrorStatus(failure?.statusCode) ? failure.statusCode : 500,
        );
      }
    },
  )
  .get("/albums/:albumId/status", noCache, (c) => {
    try {
      const result = libraryManager.getAlbumStatus(c.req.param("albumId"), c.var.user);
      if (isFailure(result)) return sendFailure(c, result);
      return c.json(result, 200);
    } catch (error) {
      return c.json(
        { error: "Failed to fetch album status", message: asAppError(error)?.message },
        500,
      );
    }
  })
  .put(
    "/albums/:albumId",
    requireAuth,
    requirePermission("changeMonitoring"),
    validate("json", monitoredInput),
    async (c) => {
      try {
        const result = await libraryManager.setAlbumMonitoring(
          c.req.param("albumId"),
          c.req.valid("json"),
        );
        if (isFailure(result)) return sendFailure(c, result);
        return c.json(result, 200);
      } catch (error) {
        return c.json(
          { error: "Failed to update album monitoring", message: asAppError(error)?.message },
          500,
        );
      }
    },
  )
  .delete(
    "/albums/:albumId",
    requireAuth,
    requirePermission("deleteAlbum"),
    validate("query", deleteQuery),
    async (c) => {
      try {
        const result = await libraryManager.deleteAlbum(
          c.req.param("albumId"),
          c.req.valid("query").deleteFiles === "true",
        );
        if (isFailure(result)) return sendFailure(c, result);
        return c.json(result, 200);
      } catch (error) {
        return c.json(
          { error: "Failed to remove album", message: asAppError(error)?.message },
          500,
        );
      }
    },
  )
  .put(
    "/albums/:albumId/edition",
    requireAuth,
    requirePermission("editAlbumMetadata"),
    validate("json", editionInput),
    async (c) => {
      try {
        const result = await libraryManager.setAlbumEdition(
          c.req.param("albumId"),
          c.req.valid("json").releaseMbid,
        );
        if (isFailure(result)) return sendFailure(c, result);
        return c.json(result, 200);
      } catch (error) {
        return c.json(
          { error: "Failed to change the album edition", message: asAppError(error)?.message },
          500,
        );
      }
    },
  )
  .post(
    "/albums/:albumId/refresh-tags",
    requireAuth,
    requirePermission("editAlbumMetadata"),
    async (c) => {
      try {
        const result = await libraryManager.refreshAlbumTags(c.req.param("albumId"));
        if (isFailure(result)) return sendFailure(c, result);
        return c.json(result, 200);
      } catch (error) {
        return c.json(
          { error: "Failed to refresh album tags", message: asAppError(error)?.message },
          500,
        );
      }
    },
  )
  .post("/albums/:albumId/cancel", requireAuth, async (c) => {
    try {
      const result = await libraryManager.cancelAlbum(c.req.param("albumId"), c.var.user);
      if (isFailure(result)) return sendFailure(c, result);
      return c.json(result, 200);
    } catch (error) {
      return c.json({ error: "Failed to cancel album", message: asAppError(error)?.message }, 500);
    }
  })
  .get("/albums/:id", cacheFor(120), async (c) => {
    try {
      const album = libraryManager.getAlbumById(c.req.param("id"));
      if (!album) return c.json({ error: "Album not found" }, 404);
      return c.json(album, 200);
    } catch (error) {
      return c.json({ error: "Failed to fetch album", message: asAppError(error)?.message }, 500);
    }
  });
