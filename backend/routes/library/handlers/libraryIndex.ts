import { FAVORITE_FILTERS } from "../../../../lib/favoriteFilter.ts";
import { favoritePage } from "../../../services/favoritePage.ts";
import { Hono, type Context } from "hono";
import { createFactory } from "hono/factory";
import * as v from "valibot";
import { isAuthRequiredByConfig } from "../../../services/auth.ts";
import { noCache } from "../../../middleware/cacheHeaders.ts";
import { requireAuth, requireUserAccount } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import { sendFile } from "../../../services/fileResponses.ts";
import { getLibraryArtwork, type LibraryArtworkKind } from "../../../services/libraryArtwork.ts";
import { sendViaNode } from "../../shared/sendViaNode.ts";
import {
  getLibraryArtistIdentity,
  getLibraryFavoriteTargetKeys,
  getLibraryHome,
  getLibraryPage,
  LIBRARY_VIEW,
} from "../../../services/libraryQueryService.ts";
import { getArtistAppearsOnTracks } from "../../../services/queueTracks.ts";
import {
  getLibraryStars,
  getLibraryPageStars,
  getLibraryFavorites,
  getTrackFavorites,
  restoreStars,
  starMany,
  unstarMany,
} from "../../../services/subsonicLibraryService.ts";
import {
  forgetUnfinishedFullScan,
  getLibraryScanStatus,
  getScheduledLibraryScanJobId,
  getUnfinishedFullScan,
  scheduleLibraryItemScan,
  scheduleLibraryScan,
} from "../../../services/libraryScanWorker.ts";
import { asAppError } from "../../../../lib/errors.ts";
import { LIBRARY_STATUSES } from "../../../../lib/libraryStatus.ts";
import { getLibraryArtistPlays } from "../../../services/artistListening.ts";
import {
  toPublicLibrary,
  toPublicLibraryHome,
  toPublicLibraryPage,
} from "../../../services/publicLibrary.ts";

function resolveAvailableOnly(queryValue: unknown) {
  if (queryValue === "true") return true;
  if (queryValue === "false") return false;
  return LIBRARY_VIEW;
}

async function sendLibraryArtwork(
  c: Context<AppEnv>,
  kind: LibraryArtworkKind,
  id: string,
  query: { v?: string; w?: string },
) {
  if (!c.var.user && isAuthRequiredByConfig()) return c.json({ error: "Unauthorized" }, 401);
  const notFound = () => {
    c.header("Cache-Control", "private, max-age=300");
    return c.json({ error: "Artwork not found" }, 404);
  };
  const artwork = await getLibraryArtwork(kind, id, Number(query.w)).catch(() => null);
  if (!artwork) return notFound();
  c.header(
    "Cache-Control",
    query.v ? "private, max-age=31536000, immutable" : "private, max-age=3600",
  );
  return (
    (await sendViaNode(c, sendFile, artwork.filePath, {
      contentType: artwork.contentType,
      dotfiles: "deny",
    })) ?? notFound()
  );
}

const coverQuery = v.object({ v: v.optional(v.string()), w: v.optional(v.string()) });

const libraryItemId = v.pipe(v.number(), v.integer(), v.minValue(1));
const refreshInput = v.object({
  mode: v.optional(v.picklist(["quick", "full"])),
  fresh: v.optional(v.boolean()),
  albumId: v.optional(libraryItemId),
  artistId: v.optional(libraryItemId),
});

const pageQuery = v.object({
  kind: v.optional(v.string()),
  pageSize: v.optional(v.string()),
  page: v.optional(v.string()),
  source: v.optional(v.string()),
  availableOnly: v.optional(v.string()),
  query: v.optional(v.string()),
  genre: v.optional(v.string()),
  status: v.optional(v.picklist(LIBRARY_STATUSES)),
  sort: v.optional(v.string()),
  direction: v.optional(v.string()),
  artistId: v.optional(v.string()),
  albumId: v.optional(v.string()),
  favorite: v.optional(v.picklist(["true"])),
  compact: v.optional(v.string()),
});

const trackFavoritesQuery = v.object({
  ids: v.pipe(
    v.string(),
    v.maxLength(4250),
    v.transform((ids) => ids.split(",")),
    v.array(v.pipe(v.string(), v.digits(), v.toNumber(), v.safeInteger(), v.minValue(1))),
    v.maxLength(250),
  ),
});

const favoritesInput = v.object({
  ids: v.optional(v.array(v.string())),
  starred: v.optional(v.boolean()),
});

const factory = createFactory<AppEnv>();

const restoreInput = v.object({
  favorites: v.optional(v.array(v.object({ id: v.string(), starredAt: v.number() }))),
});

const homeQuery = v.object({
  compact: v.optional(v.string()),
  source: v.optional(v.string()),
  limit: v.optional(v.string()),
});

function buildLibraryHomePayload(
  user: AppEnv["Variables"]["user"],
  options: { source?: string; limit?: number; compact: boolean },
) {
  const home = getLibraryHome({ ...options, userId: user?.id ?? null });
  return toPublicLibraryHome(home, getLibraryPageStars(user, home));
}

const libraryHome = factory.createHandlers(noCache, validate("query", homeQuery), (c) => {
  const query = c.req.valid("query");
  try {
    const parsedLimit = query.limit === undefined ? undefined : Number(query.limit);
    if (
      parsedLimit !== undefined &&
      (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100)
    ) {
      return c.json({ error: "limit must be between 1 and 100" }, 400);
    }
    return c.json(
      buildLibraryHomePayload(c.var.user, {
        source: query.source,
        limit: parsedLimit,
        compact: query.compact === "true",
      }),
      200,
    );
  } catch (error) {
    const failure = asAppError(error);
    if (failure?.message.startsWith("Unsupported library source:")) {
      return c.json({ error: failure.message }, 400);
    }
    return c.json({ error: "Failed to query library home", message: failure?.message }, 500);
  }
});

function parseLibraryPageQuery(query: v.InferOutput<typeof pageQuery>) {
  const kind = query.kind?.trim() ?? "";
  const pageSize = query.pageSize === undefined ? NaN : Number(query.pageSize);
  if (!kind || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) return null;
  return { kind, pageSize, compact: query.compact === "true" && kind !== "genres" };
}

const isUnsupportedLibraryQueryError = (message: string | undefined) =>
  Boolean(
    message?.startsWith("Unsupported library source:") ||
    message?.startsWith("Unsupported library page kind:"),
  );

const fetchPublicLibraryPage = (
  query: v.InferOutput<typeof pageQuery>,
  user: AppEnv["Variables"]["user"],
  parsed: NonNullable<ReturnType<typeof parseLibraryPageQuery>>,
) => {
  const stars = query.favorite ? getLibraryStars(user) : null;
  const page = getLibraryPage({
    source: query.source,
    availableOnly: resolveAvailableOnly(query.availableOnly),
    kind: parsed.kind,
    page: query.page,
    pageSize: parsed.pageSize,
    query: query.query,
    genre: query.genre,
    status: query.status,
    sort: query.sort,
    direction: query.direction,
    artistId: query.artistId,
    albumId: query.albumId,
    userId: user?.id ?? null,
    favorites: stars?.favorites ?? null,
    includeGenres: !parsed.compact,
  });
  return toPublicLibraryPage(page, user && stars ? stars.keys : getLibraryPageStars(user, page));
};

const libraryPage = factory.createHandlers(noCache, validate("query", pageQuery), (c) => {
  try {
    const query = c.req.valid("query");
    const parsed = parseLibraryPageQuery(query);
    if (!parsed) return c.json({ error: "kind and pageSize (1-100) are required" }, 400);
    const page = fetchPublicLibraryPage(query, c.var.user, parsed);
    if (!parsed.compact || page.kind === "genres") return c.json(page, 200);
    const { items, genres, ...compactPage } = page;
    return c.json(compactPage, 200);
  } catch (error) {
    const failure = asAppError(error);
    if (isUnsupportedLibraryQueryError(failure?.message)) {
      return c.json({ error: failure?.message ?? "Invalid library query" }, 400);
    }
    return c.json({ error: "Failed to query library", message: failure?.message }, 500);
  }
});

export default new Hono<AppEnv>()
  .basePath("/library")
  .get("/albums/:albumId/cover", validate("query", coverQuery), (c) =>
    sendLibraryArtwork(c, "album", c.req.param("albumId"), c.req.valid("query")),
  )
  .get("/artists/:artistId/cover", validate("query", coverQuery), (c) =>
    sendLibraryArtwork(c, "artist", c.req.param("artistId"), c.req.valid("query")),
  )
  .get("/artists/:artistId/plays", requireAuth, noCache, (c) => {
    const plays = getLibraryArtistPlays(c.var.user.id, Number(c.req.param("artistId")));
    if (plays === null) return c.json({ error: "Artist not found" }, 404);
    return c.json({ plays }, 200);
  })
  .get("/artists/:artistId/appearances", noCache, (c) => {
    const artist = getLibraryArtistIdentity(Number(c.req.param("artistId")));
    if (!artist) return c.json({ error: "Artist not found" }, 404);
    return c.json(
      {
        tracks: getArtistAppearsOnTracks({
          artistId: artist.id,
          mbid: artist.mbid,
          name: artist.name,
          revision: artist.revision,
        }),
      },
      200,
    );
  })
  .post("/refresh", requireAuth, validate("json", refreshInput), (c) => {
    const { mode, fresh, albumId, artistId } = c.req.valid("json");
    if (mode === "full" && fresh === true && !albumId && !artistId) forgetUnfinishedFullScan();
    let jobId: number | null;
    if (albumId) jobId = scheduleLibraryItemScan({ albumId });
    else if (artistId) jobId = scheduleLibraryItemScan({ artistId });
    else jobId = scheduleLibraryScan({ force: mode === "full" });
    if (jobId === null) return c.json({ error: "No files to rescan" }, 404);
    return c.json({ queued: true, jobId, status: getLibraryScanStatus(jobId) }, 202);
  })
  .get("/refresh", requireAuth, noCache, (c) => {
    const jobId = getScheduledLibraryScanJobId();
    return c.json(
      {
        jobId,
        status: jobId == null ? null : getLibraryScanStatus(jobId),
        unfinishedFullScan: getUnfinishedFullScan(),
      },
      200,
    );
  })
  .get("/refresh/:jobId", requireAuth, noCache, (c) => {
    const status = getLibraryScanStatus(c.req.param("jobId"));
    if (!status || status.status === "unknown") {
      return c.json({ error: "Library scan not found" }, 404);
    }
    return c.json(status, 200);
  })
  .get("/home", ...libraryHome)
  .get("/", ...libraryPage)
  .get(
    "/favorites/page",
    requireAuth,
    requireUserAccount,
    noCache,
    validate(
      "query",
      v.object({
        type: v.optional(v.picklist(FAVORITE_FILTERS), "all"),
        direction: v.optional(v.picklist(["asc", "desc"]), "asc"),
        page: v.optional(v.string()),
        pageSize: v.optional(v.string()),
      }),
    ),
    (c) => c.json(favoritePage(c.var.user, c.req.valid("query")), 200),
  )
  .get(
    "/favorites/tracks",
    requireAuth,
    requireUserAccount,
    noCache,
    validate("query", trackFavoritesQuery),
    (c) => c.json(getTrackFavorites(c.var.user, c.req.valid("query").ids), 200),
  )
  .get("/favorites", requireAuth, noCache, (c) => {
    const { library, ...favorites } = getLibraryFavorites(c.var.user);
    return c.json({ ...favorites, library: toPublicLibrary(library) }, 200);
  })
  .post(
    "/favorites",
    requireAuth,
    requireUserAccount,
    noCache,
    validate("json", favoritesInput),
    async (c) => {
      const user = c.var.user;
      const { ids: rawIds = [], starred } = c.req.valid("json");
      const ids = rawIds.map((id) => id.trim()).filter(Boolean);
      if (ids.length === 0 || ids.length > 100 || starred === undefined) {
        return c.json({ error: "ids and starred are required" }, 400);
      }
      if (starred) {
        const libraryIds = ids.filter((id) => /^(artist|album|song):.+/.test(id));
        const validTargets = getLibraryFavoriteTargetKeys(libraryIds);
        if (libraryIds.some((id) => !validTargets.has(id))) {
          return c.json({ error: "Invalid favorite target" }, 400);
        }
        if (!(await starMany(user, ids, { skipLibraryValidation: true }))) {
          return c.json({ error: "Invalid favorite target" }, 400);
        }
      }
      const removed = starred ? undefined : unstarMany(user, ids);
      if (removed === false) return c.json({ error: "Invalid favorite target" }, 400);
      return c.json({ changedIds: ids, removed }, 200);
    },
  )
  .post(
    "/favorites/restore",
    requireAuth,
    requireUserAccount,
    noCache,
    validate("json", restoreInput),
    (c) => {
      const { favorites } = c.req.valid("json");
      if (!favorites || favorites.length > 500 || !restoreStars(c.var.user, favorites)) {
        return c.json({ error: "favorites must list removed favorites to restore" }, 400);
      }
      return c.json({ restoredIds: favorites.map((entry) => entry.id) }, 200);
    },
  );
