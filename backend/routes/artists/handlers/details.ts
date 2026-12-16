import { Hono, type Context } from "hono";
import * as v from "valibot";
import { UUID_REGEX } from "../../../../lib/uuid.ts";
import { artistReleaseKind, RELEASE_PAGE_SIZE } from "../../../../lib/artistDiscography.ts";
import { logger } from "../../../services/logger.ts";
import { dbOps } from "../../../db/helpers/index.ts";
import { cacheFor } from "../../../middleware/cacheHeaders.ts";
import { requireAuth } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import {
  appearsOnLimitQuery,
  buildArtistRequestKey,
  invalidMbid,
  queryText,
  releaseTypesQuery,
} from "../utils.ts";
import {
  getArtistByMbid,
  isMetadataNotFoundError,
} from "../../../services/providers/metadataProvider.ts";
import {
  getDirectOrCachedArtistImages,
  invalidateArtistImage,
} from "../../../services/imageService.ts";
import { withCoverUrls } from "../../../services/releaseGroupCoverService.ts";
import {
  getArtistTagPayload,
  listedReleaseGroup,
  buildArtistBase,
  toAppearsOnReleaseGroup,
  toArtistReleaseGroup,
  toArtistTopTracks,
  toDirectSimilarArtists,
} from "../shared/transform.ts";
import { asAppError, errorResponseText } from "../../../../lib/errors.ts";
import { isErrorStatus } from "../../shared/errorStatus.ts";

function filterByReleaseTypes<T extends { type: string; secondaryTypes?: string[] }>(
  albums: T[],
  selectedReleaseTypes: string[] | null,
) {
  if (!selectedReleaseTypes?.length) return albums;
  const allowed = new Set(selectedReleaseTypes);
  return albums.filter(
    (album) => allowed.has(album.type) || (album.secondaryTypes ?? []).some((t) => allowed.has(t)),
  );
}

function emptyArtistDetails(artistName: string, resolvedMbid: string, discographyOnly: boolean) {
  return {
    ...buildArtistBase(artistName || "Unknown Artist", resolvedMbid),
    tags: [],
    genres: [],
    images: [],
    similar: [],
    topTracks: [],
    "release-groups": [],
    "appears-on-release-groups": [],
    "appears-on-has-more": false,
    "release-group-count": 0,
    "release-count": 0,
    ...(discographyOnly && { hasArchive: false }),
  };
}

function compareArchiveAlbums(
  left: { id: string; title: string; listeners: number; firstReleaseDate?: string | null },
  right: { id: string; title: string; listeners: number; firstReleaseDate?: string | null },
  sort: "date" | "name" | "popularity",
  dir: "asc" | "desc",
) {
  const titleOrder = left.title.localeCompare(right.title);
  let order: number;
  if (sort === "name") order = titleOrder;
  else if (sort === "popularity") order = left.listeners - right.listeners;
  else order = (left.firstReleaseDate ?? "").localeCompare(right.firstReleaseDate ?? "");
  return (dir === "asc" ? order : -order) || titleOrder || left.id.localeCompare(right.id);
}

function buildReleaseGroupsForArtist(
  metadataArtist: Awaited<ReturnType<typeof getArtistByMbid>> | null,
  name: string,
  selectedReleaseTypes: string[] | null,
  discographyOnly: boolean,
) {
  const albums = filterByReleaseTypes(metadataArtist?.albums ?? [], selectedReleaseTypes);
  const discography = discographyOnly
    ? albums.filter((album) => artistReleaseKind(album) !== "archive")
    : albums;
  const artistCredit = metadataArtist
    ? { id: metadataArtist.id, name: metadataArtist.name || name }
    : null;
  const releaseGroups = artistCredit
    ? discography.map((album) => toArtistReleaseGroup(album, artistCredit))
    : [];
  return {
    releaseGroups: withCoverUrls(releaseGroups, listedReleaseGroup),
    hasArchive: discography.length < albums.length,
  };
}

async function loadArtistDetails(
  mbid: string,
  {
    cacheMbid,
    artistName,
    coreOnly,
    discographyOnly,
    selectedReleaseTypes,
    appearsOnLimit,
  }: {
    cacheMbid: string;
    artistName: string;
    coreOnly: boolean;
    discographyOnly: boolean;
    selectedReleaseTypes: string[] | null;
    appearsOnLimit: number | null;
  },
) {
  const metadataArtist = await getArtistByMbid(mbid).catch(() => null);
  const name = artistName || metadataArtist?.name || "Unknown Artist";
  const { releaseGroups, hasArchive } = buildReleaseGroupsForArtist(
    metadataArtist,
    name,
    selectedReleaseTypes,
    discographyOnly,
  );
  const totalAppearsOn = metadataArtist?.appearsOn ?? [];
  const appearsOnSlice = coreOnly ? [] : totalAppearsOn.slice(0, appearsOnLimit ?? 24);
  const tagPayload = getArtistTagPayload(metadataArtist);
  return {
    ...buildArtistBase(name, mbid, metadataArtist),
    tags: tagPayload.tags,
    genres: tagPayload.genres,
    images: getDirectOrCachedArtistImages(cacheMbid, metadataArtist?.images),
    similar: toDirectSimilarArtists(metadataArtist),
    topTracks: toArtistTopTracks(
      metadataArtist,
      name,
      20,
      new Map(releaseGroups.map((group) => [group.id, group.coverUrl ?? null])),
    ),
    "release-groups": releaseGroups,
    "appears-on-release-groups": withCoverUrls(
      appearsOnSlice.map(toAppearsOnReleaseGroup),
      listedReleaseGroup,
    ),
    "appears-on-has-more": !coreOnly && totalAppearsOn.length > appearsOnSlice.length,
    "release-group-count": releaseGroups.length,
    "release-count": releaseGroups.length,
    ...(discographyOnly && { hasArchive }),
  };
}

const pendingArtistRequests = new Map<string, ReturnType<typeof loadArtistDetails>>();

async function resolvePendingArtistDetails<E extends AppEnv>(
  c: Context<E>,
  pending: ReturnType<typeof loadArtistDetails>,
) {
  try {
    return c.json(await pending, 200);
  } catch (error) {
    const failure = asAppError(error);
    const status = failure?.response?.status;
    return c.json(
      {
        error: "Failed to fetch artist details",
        message: errorResponseText(failure, "error") || failure?.message,
      },
      isErrorStatus(status) ? status : 500,
    );
  }
}

const detailsQuery = v.object({
  artistName: queryText,
  mode: v.pipe(queryText, v.toLowerCase()),
  releaseTypes: releaseTypesQuery,
  appearsOnLimit: appearsOnLimitQuery,
});

const archiveQuery = v.object({
  q: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(120)), ""),
  page: v.optional(v.pipe(v.string(), v.toNumber(), v.safeInteger(), v.minValue(1)), "1"),
  size: v.optional(
    v.pipe(v.string(), v.toNumber(), v.safeInteger(), v.minValue(1), v.maxValue(100)),
    String(RELEASE_PAGE_SIZE),
  ),
  sort: v.optional(v.picklist(["date", "name", "popularity"]), "date"),
  dir: v.optional(v.picklist(["asc", "desc"])),
});

const archiveSearchWords = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .match(/[\p{Letter}\p{Number}]+/gu) ?? [];

const overridesBody = v.object({
  musicbrainzId: v.nullish(v.pipe(v.string(), v.trim())),
  deezerArtistId: v.nullish(
    v.pipe(
      v.union([v.string(), v.number()]),
      v.transform((id) => String(id).trim()),
    ),
  ),
});

async function fetchAndDeduplicateArtistDetails(
  mbid: string,
  query: v.InferOutput<typeof detailsQuery>,
  requestKey: string,
) {
  const resolvedMbid = dbOps.getArtistOverride(mbid)?.musicbrainzId || mbid;
  const responseMode = query.mode || "full";
  const discographyOnly = responseMode === "discography";
  const fetchPromise = loadArtistDetails(resolvedMbid, {
    cacheMbid: mbid,
    artistName: query.artistName,
    coreOnly: responseMode === "core",
    discographyOnly,
    selectedReleaseTypes: query.releaseTypes ?? null,
    appearsOnLimit: query.appearsOnLimit ?? null,
  });
  pendingArtistRequests.set(requestKey, fetchPromise);
  try {
    return await fetchPromise;
  } catch {
    return emptyArtistDetails(query.artistName, resolvedMbid, discographyOnly);
  } finally {
    pendingArtistRequests.delete(requestKey);
  }
}

export default new Hono<AppEnv>()
  .basePath("/artists")
  .get("/", (c) =>
    c.json(
      {
        error: "Not found",
        message: "Use /api/artists/:mbid to get artist details, or /api/search/artists to search",
      },
      404,
    ),
  )
  .get("/:mbid/overrides", requireAuth, (c) => {
    const mbid = c.req.param("mbid");
    if (!UUID_REGEX.test(mbid)) return c.json(invalidMbid(mbid), 400);
    const override = dbOps.getArtistOverride(mbid);
    return c.json(
      {
        mbid,
        musicbrainzId: override?.musicbrainzId || null,
        deezerArtistId: override?.deezerArtistId || null,
      },
      200,
    );
  })
  .put("/:mbid/overrides", requireAuth, validate("json", overridesBody), (c) => {
    const mbid = c.req.param("mbid");
    if (!UUID_REGEX.test(mbid)) return c.json(invalidMbid(mbid), 400);

    const body = c.req.valid("json");
    const musicbrainzId = body.musicbrainzId || null;
    const deezerArtistId = body.deezerArtistId || null;

    if (musicbrainzId && !UUID_REGEX.test(musicbrainzId)) {
      return c.json(
        {
          error: "Invalid MusicBrainz ID format",
          message: `"${musicbrainzId}" is not a valid MusicBrainz ID. MBIDs must be UUIDs.`,
        },
        400,
      );
    }

    if (deezerArtistId && !/^\d+$/.test(deezerArtistId)) {
      return c.json(
        {
          error: "Invalid Deezer artist ID",
          message: `"${deezerArtistId}" must be a numeric Deezer artist ID.`,
        },
        400,
      );
    }

    if (!musicbrainzId && !deezerArtistId) {
      dbOps.deleteArtistOverride(mbid);
      invalidateArtistImage(mbid);
      return c.json({ mbid, musicbrainzId: null, deezerArtistId: null }, 200);
    }

    const saved = dbOps.setArtistOverride(mbid, { musicbrainzId, deezerArtistId });
    invalidateArtistImage(mbid);
    return c.json(saved, 200);
  })
  .get("/:mbid/archive", cacheFor(300), validate("query", archiveQuery), async (c) => {
    const mbid = c.req.param("mbid");
    if (!UUID_REGEX.test(mbid)) return c.json(invalidMbid(mbid), 400);
    const {
      page: requestedPage,
      size: archivePageSize,
      q,
      sort,
      dir = sort === "name" ? "asc" : "desc",
    } = c.req.valid("query");
    const resolvedMbid = dbOps.getArtistOverride(mbid)?.musicbrainzId || mbid;
    try {
      const artist = await getArtistByMbid(resolvedMbid, { signal: c.req.raw.signal });
      const words = archiveSearchWords(q);
      const matching = artist.albums.filter((album) => {
        if (artistReleaseKind(album) !== "archive") return false;
        if (!words.length) return true;
        const text = archiveSearchWords(`${album.title} ${album.firstReleaseDate ?? ""}`).join(" ");
        return words.every((word) => text.includes(word));
      });
      const total = matching.length;
      const pageCount = Math.ceil(total / archivePageSize);
      const page = Math.min(requestedPage, Math.max(pageCount, 1));
      const offset = (page - 1) * archivePageSize;
      const items = matching
        .sort((left, right) => compareArchiveAlbums(left, right, sort, dir))
        .slice(offset, offset + archivePageSize)
        .map((album) => toArtistReleaseGroup(album, artist));
      return c.json(
        { items: withCoverUrls(items, listedReleaseGroup), page, pageCount, total },
        200,
      );
    } catch (error) {
      if (isMetadataNotFoundError(error)) return c.json({ error: "Artist not found" }, 404);
      return c.json({ error: "Couldn't load the release archive" }, 503);
    }
  })
  .get("/:mbid", cacheFor(300), validate("query", detailsQuery), async (c) => {
    try {
      const mbid = c.req.param("mbid");
      if (!UUID_REGEX.test(mbid)) {
        logger.warn("api", "Invalid MBID format", { mbid });
        return c.json(invalidMbid(mbid), 400);
      }
      const query = c.req.valid("query");
      const responseMode = query.mode || "full";
      const requestKey = buildArtistRequestKey({
        mbid,
        mode: responseMode,
        selectedReleaseTypes: query.releaseTypes ?? null,
        appearsOnLimit: query.appearsOnLimit ?? null,
      });

      const pending = pendingArtistRequests.get(requestKey);
      if (pending) {
        logger.info("api", "Request already in progress, waiting", { requestKey });
        return await resolvePendingArtistDetails(c, pending);
      }

      logger.info("api", "Fetching artist details", { mbid });
      const artist = await fetchAndDeduplicateArtistDetails(mbid, query, requestKey);
      return c.json(artist, 200);
    } catch (error) {
      const failure = asAppError(error);
      logger.error("api", "Unexpected error in artist details route", { error: failure?.message });
      logger.error("api", "Error stack", { stack: failure?.stack });
      return c.json({ error: "Failed to fetch artist details", message: failure?.message }, 500);
    }
  });
