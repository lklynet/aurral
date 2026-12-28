import { type AlbumSearchItem, toAlbumSearchItem } from "./metadataMappers.ts";
import * as v from "valibot";
import { isOwnKey } from "../../../lib/ownKey.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import { chartFeedSchema } from "../../../lib/trendingCharts.ts";
import { concertsSchema, upcomingShows } from "../../../lib/nearbyShows.ts";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import { http, isTransientNetworkError } from "../../../lib/http.ts";
import { asAppError } from "../../../lib/errors.ts";
import createCache from "../apiClients/simpleCache.ts";
import createRateLimiter from "../apiClients/rateLimiter.ts";
import { createOutagePause } from "../apiClients/outagePause.ts";
import { dbOps } from "../../db/helpers/index.ts";
import { APP_NAME, APP_VERSION, DEFAULT_METADATA_BASE_URL } from "../../config/constants.ts";
import {
  getNormalizedText,
  rankAlbumCandidates,
  scoreTextMatch,
  selectAlbumRelease,
} from "./metadataRanking.ts";
import {
  albumSchema,
  albumSearchResponseSchema,
  artistDetailSchema,
  artistSearchResponseSchema,
  editorialIndexSchema,
  editorialTracksSchema,
  freshReleasesSchema,
  genreLookupSchema,
  nameLookupSchema,
  genreSchema,
  idLookupSchema,
  labelDetailSchema,
  labelSearchResponseSchema,
  playlistIndexSchema,
  playlistArtistsSchema,
  publishedTracksSchema,
  relatedTrackSchema,
  type EditorialEntry,
  type PlaylistEdition,
  playlistPoolSchema,
  searchAlbumItemSchema,
  searchArtistItemSchema,
  searchLabelItemSchema,
  searchTrackItemSchema,
  toNormalizedAlbum,
  toNormalizedArtist,
  toNormalizedArtistAlbum,
  toNormalizedFreshReleases,
  toNormalizedGenre,
  toNormalizedLabelDetail,
  toNormalizedSearchArtist,
  toNormalizedSearchLabel,
  toNormalizedSearchTrack,
  trackSearchResponseSchema,
  unifiedSearchResponseSchema,
  type NormalizedAlbum,
  type NormalizedArtist,
  type NormalizedArtistAlbum,
  type NormalizedRelease,
  type NormalizedTrack,
  type NormalizedSearchLabel,
  type NormalizedSearchTrack,
} from "./metadataMappers.ts";
import { formatCatalogGenres } from "../genrePolicy.ts";
import {
  coreAlbumTitle,
  isSilenceTrack,
  withoutFeaturedArtists,
  withArabicNumerals,
} from "../trackMatching/titleText.ts";
import {
  artistCreditSchema,
  musicbrainzGet,
  releaseGroupSchema,
} from "../apiClients/musicbrainzHttp.ts";
import { lenient, readMany, readOne, type LooseIntegrationSchema } from "../integrationData.ts";
import { applyReleaseTypeFilter, sortAlbumSearchItems } from "../../../lib/catalogSearch.ts";
import { runSharedInflight, type InflightRequests } from "../sharedInflight.ts";
import { logger, safeLogDiagnostic } from "../logger.ts";
import { isServingRequest } from "../requestContext.ts";

type CachedMetadata<T> = { value: T; freshUntil: number; staleUntil: number };

const releaseGroupSearchSchema = v.looseObject({ "release-groups": v.array(v.unknown()) });

const releaseGroupHitSchema = v.looseObject({
  ...releaseGroupSchema.entries,
  score: v.optional(v.number()),
});

const recordingSearchSchema = v.looseObject({ recordings: v.array(v.unknown()) });

const recordingReleaseHitSchema = v.looseObject({
  id: v.optional(v.string()),
  title: v.optional(v.string()),
  status: v.nullish(v.string()),
  date: v.optional(v.string()),
  "release-group": v.optional(
    v.looseObject({
      id: v.optional(v.string()),
      title: v.optional(v.string()),
      "primary-type": v.nullish(v.string()),
      "secondary-types": v.optional(v.array(v.string())),
    }),
  ),
});

const recordingHitSchema = v.looseObject({
  id: v.string(),
  title: v.optional(v.string()),
  length: v.nullish(v.number()),
  score: v.optional(v.number()),
  "artist-credit": artistCreditSchema,
  releases: v.optional(v.array(recordingReleaseHitSchema)),
});

const musicbrainzGenreSchema = v.looseObject({
  name: v.optional(v.string()),
  count: v.optional(v.number()),
});

const musicbrainzRelationSchema = v.looseObject({
  type: v.optional(v.string()),
  url: v.optional(v.looseObject({ resource: v.optional(v.string()) })),
});

const musicbrainzRatingSchema = v.nullish(
  v.looseObject({
    "votes-count": v.nullish(v.number()),
    value: v.nullish(v.number()),
  }),
);

const musicbrainzArtistDetailSchema = v.looseObject({
  id: v.string(),
  name: v.optional(v.string()),
  "sort-name": v.optional(v.string()),
  type: v.nullish(v.string()),
  disambiguation: v.optional(v.string()),
  genres: v.optional(v.array(musicbrainzGenreSchema)),
  aliases: v.optional(v.array(v.looseObject({ name: v.optional(v.string()) }))),
  relations: v.optional(v.array(musicbrainzRelationSchema)),
  rating: musicbrainzRatingSchema,
  "release-groups": v.optional(v.array(releaseGroupSchema)),
});

const musicbrainzReleaseGroupDetailSchema = v.looseObject({
  ...releaseGroupSchema.entries,
  disambiguation: v.optional(v.string()),
  genres: v.optional(v.array(musicbrainzGenreSchema)),
  relations: v.optional(v.array(musicbrainzRelationSchema)),
  rating: musicbrainzRatingSchema,
});

const musicbrainzTrackSchema = v.looseObject({
  id: v.optional(v.string()),
  title: v.optional(v.string()),
  position: v.optional(v.number()),
  length: v.nullish(v.number()),
  "artist-credit": artistCreditSchema,
  recording: v.optional(
    v.looseObject({
      id: v.optional(v.string()),
      title: v.optional(v.string()),
      length: v.nullish(v.number()),
      "artist-credit": artistCreditSchema,
    }),
  ),
});

const musicbrainzReleaseSchema = v.looseObject({
  id: v.string(),
  title: v.optional(v.string()),
  status: v.nullish(v.string()),
  date: v.optional(v.string()),
  country: v.nullish(v.string()),
  "release-group": v.optional(
    v.looseObject({
      id: v.optional(v.string()),
      title: v.optional(v.string()),
      "first-release-date": v.optional(v.string()),
      "secondary-types": v.optional(v.array(v.string())),
    }),
  ),
  "label-info": v.optional(
    v.array(
      v.looseObject({
        "catalog-number": v.nullish(v.string()),
        label: v.nullish(
          v.looseObject({ id: v.optional(v.string()), name: v.optional(v.string()) }),
        ),
      }),
    ),
  ),
  media: v.optional(
    v.array(
      v.looseObject({
        position: v.optional(v.number()),
        title: v.nullish(v.string()),
        format: v.nullish(v.string()),
        "track-count": v.optional(v.number()),
        tracks: v.optional(v.array(musicbrainzTrackSchema)),
      }),
    ),
  ),
});

const musicbrainzReleaseBrowseSchema = v.looseObject({
  releases: v.array(v.unknown()),
});

interface MetadataRequestOptions {
  signal?: AbortSignal;
  forceRefresh?: boolean;
  withFallbackReleases?: boolean | "required";
  allowMusicBrainzFallback?: boolean;
}

type MetadataParams = Record<string, string | number>;

interface MetadataError extends Error {
  code?: string;
  response?: { status?: number; headers?: Record<string, string> };
}

const METADATA_ENTITY_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;
const INCOMPLETE_ALBUM_CACHE_TTL_SECONDS = 60 * 60;
const METADATA_ENTITY_STALE_TTL_SECONDS = 30 * 24 * 60 * 60;
const METADATA_SEARCH_CACHE_TTL_SECONDS = 24 * 60 * 60;
const PLAYLIST_INDEX_PATH = "/v1/playlists";
const PLAYLIST_ARTISTS_PATH = "/v1/playlist-artists/";
const EDITORIAL_INDEX_PATH = "/v1/editorial";
const EDITORIAL_ARTISTS_PATH = "/v1/editorial-artists/";
const CHARTS_PATH = "/v1/charts/";
const SHOWS_PATH = "/v1/shows";
const FRESH_RELEASES_PATH = "/v1/fresh-releases";
const FRESH_RELEASES_CACHE_TTL_SECONDS = 60 * 60;
const POOL_STATS_PATH = "/v1/pool-stats";
const POOL_STATS_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;
const POOL_STATS_STALE_TTL_SECONDS = 30 * 24 * 60 * 60;
const ID_LOOKUP_PATH = "/v1/ids";
const GENRE_LOOKUP_PATH = "/v1/genre-lookup";
const NAME_LOOKUP_PATH = "/v1/name-lookup";
const ID_LOOKUP_KEYS = 100;
const METADATA_NOT_FOUND_CACHE_TTL_SECONDS = 24 * 60 * 60;
const METADATA_CACHE_MAX_ENTRIES = 20_000;
const METADATA_HOT_CACHE_TTL_SECONDS = 300;
const METADATA_HOT_CACHE_MAX_ENTRIES = 250;
const METADATA_STORE_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const MUSICBRAINZ_FALLBACK_ENTITY_TTL_SECONDS = 60 * 60;
const MUSICBRAINZ_FALLBACK_CACHE_TTL_SECONDS = 24 * 60 * 60;
const MUSICBRAINZ_FALLBACK_RETRY_SECONDS = 5 * 60;
const SEARCH_WINDOW = 50;
const SEARCH_BACKGROUND_INTERVAL_MS = 2000;
const REVALIDATION_BACKGROUND_INTERVAL_MS = 1000;
const SEARCH_RATE_LIMIT_PAUSE_MS = 60_000;
const SEARCH_RATE_LIMIT_MAX_PAUSE_MS = 5 * 60_000;
const METADATA_REQUEST_TIMEOUT_MS = 8000;
const METADATA_RESPONSE_BODY_TIMEOUT_MS = 90_000;
type HotCachedMetadata<T = unknown> = CachedMetadata<T> & { schema: v.GenericSchema };
const metadataHotCache = createCache<HotCachedMetadata>(
  METADATA_HOT_CACHE_TTL_SECONDS,
  METADATA_HOT_CACHE_MAX_ENTRIES,
);
let nextMetadataStoreCleanupAt = 0;
const metadataNotFoundCache = createCache<true>(
  METADATA_NOT_FOUND_CACHE_TTL_SECONDS,
  METADATA_CACHE_MAX_ENTRIES,
);
const musicbrainzArtistFallbackCache = createCache<NormalizedArtist | null>(
  MUSICBRAINZ_FALLBACK_ENTITY_TTL_SECONDS,
  500,
);
const musicbrainzAlbumFallbackCache = createCache<NormalizedAlbum | null>(
  MUSICBRAINZ_FALLBACK_ENTITY_TTL_SECONDS,
  500,
);
const musicbrainzFallbackErrors = createCache<{ error: unknown }>(
  MUSICBRAINZ_FALLBACK_RETRY_SECONDS,
  1000,
);
const musicbrainzAlbumReleasesCache = createCache<NormalizedRelease[]>(
  MUSICBRAINZ_FALLBACK_CACHE_TTL_SECONDS,
  500,
);
const musicbrainzAlbumSearchCache = createCache<v.InferOutput<typeof releaseGroupHitSchema>[]>(
  MUSICBRAINZ_FALLBACK_CACHE_TTL_SECONDS,
  500,
);
const musicbrainzTrackSearchCache = createCache<v.InferOutput<typeof recordingHitSchema>[]>(
  MUSICBRAINZ_FALLBACK_CACHE_TTL_SECONDS,
  500,
);
type RecordingReleasePlacement = {
  releaseMbid: string;
  releaseGroupMbid: string;
  releaseTitle: string | null;
  releaseGroupTitle: string | null;
  status: string | null;
  releaseDate: string | null;
  firstReleaseDate: string | null;
  secondaryTypes: string[];
  tracks: { id: string; trackNumber: number | null; discNumber: number }[];
};
type RecordingReleaseLookup = {
  placements: RecordingReleasePlacement[];
  complete: boolean;
};
const musicbrainzRecordingReleasesCache = createCache<RecordingReleaseLookup | null>(
  MUSICBRAINZ_FALLBACK_CACHE_TTL_SECONDS,
  500,
);
const musicbrainzIsrcAliasesCache = createCache<string[]>(
  MUSICBRAINZ_FALLBACK_CACHE_TTL_SECONDS,
  500,
);
const musicbrainzSourceAlbumGroupsCache = createCache<{ id: string; title: string }[]>(
  MUSICBRAINZ_FALLBACK_CACHE_TTL_SECONDS,
  500,
);
const musicbrainzTrackReleaseCache = createCache<{
  releaseMbid: string;
  releaseGroupMbid: string | null;
} | null>(MUSICBRAINZ_FALLBACK_CACHE_TTL_SECONDS, 500);
const musicbrainzReleaseDetailCache = createCache<{
  releaseGroupMbid: string | null;
  release: NormalizedRelease;
} | null>(MUSICBRAINZ_FALLBACK_CACHE_TTL_SECONDS, 500);
const metadataRefreshInflight: InflightRequests<unknown> = new Map();
const musicbrainzArtistInflight: InflightRequests<NormalizedArtist | null> = new Map();
const musicbrainzAlbumReleasesInflight: InflightRequests<NormalizedRelease[]> = new Map();
const musicbrainzAlbumInflight: InflightRequests<NormalizedAlbum | null> = new Map();
const musicbrainzRecordingReleasesInflight: InflightRequests<RecordingReleaseLookup | null> =
  new Map();
const musicbrainzIsrcAliasesInflight: InflightRequests<string[]> = new Map();
const musicbrainzSourceAlbumGroupsInflight: InflightRequests<{ id: string; title: string }[]> =
  new Map();
const musicbrainzReleaseByTrackInflight: InflightRequests<{
  releaseMbid: string;
  releaseGroupMbid: string | null;
} | null> = new Map();
const musicbrainzReleaseDetailInflight: InflightRequests<{
  releaseGroupMbid: string | null;
  release: NormalizedRelease;
} | null> = new Map();
const METADATA_MAX_RETRIES = 1;
const metadataPause = createOutagePause("AurralBrainz");
// The search service allows each address 60 uncached searches a minute. Work
// that no request is waiting on, such as scans, imports and downloads, takes
// turns that add up to half of that across every process. The rest is left for
// searches sent while serving a request, which are never held back.
const backgroundSearchLimiter = createRateLimiter(SEARCH_BACKGROUND_INTERVAL_MS, {
  check: metadataPause.check,
  shared: "metadata-search",
});
// A job that reads many files at once finds them all stale on the same day.
// Nothing waits on those refreshes, so they go out one at a time.
const backgroundRevalidationLimiter = createRateLimiter(REVALIDATION_BACKGROUND_INTERVAL_MS, {
  check: metadataPause.check,
  shared: "metadata-revalidation",
});

export function clearMetadataProviderCaches() {
  metadataHotCache.flushAll();
  dbOps.clearMetadataResponses();
  metadataNotFoundCache.flushAll();
  musicbrainzArtistFallbackCache.flushAll();
  musicbrainzAlbumFallbackCache.flushAll();
  musicbrainzFallbackErrors.flushAll();
  musicbrainzAlbumReleasesCache.flushAll();
  musicbrainzAlbumSearchCache.flushAll();
  musicbrainzTrackSearchCache.flushAll();
  musicbrainzRecordingReleasesCache.flushAll();
  musicbrainzIsrcAliasesCache.flushAll();
  musicbrainzSourceAlbumGroupsCache.flushAll();
  musicbrainzTrackReleaseCache.flushAll();
  musicbrainzReleaseDetailCache.flushAll();
  metadataRefreshInflight.clear();
  musicbrainzArtistInflight.clear();
  musicbrainzAlbumReleasesInflight.clear();
  musicbrainzAlbumInflight.clear();
  musicbrainzRecordingReleasesInflight.clear();
  musicbrainzIsrcAliasesInflight.clear();
  musicbrainzSourceAlbumGroupsInflight.clear();
  musicbrainzReleaseByTrackInflight.clear();
  musicbrainzReleaseDetailInflight.clear();
}

function getSettingsMetadata() {
  const settings = dbOps.getSettings();
  return settings.integrations.metadata || {};
}

export function getMetadataBaseUrl() {
  const metadata = getSettingsMetadata();
  const raw = String(
    metadata.baseUrl || process.env.METADATA_BASE_URL || DEFAULT_METADATA_BASE_URL,
  ).trim();
  try {
    const parsed = new URL(raw);
    parsed.pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return DEFAULT_METADATA_BASE_URL;
  }
}

function getUserAgent() {
  return `${APP_NAME}/${APP_VERSION}`;
}

function isEntityMetadataPath(path: string) {
  return (
    path.startsWith("/v1/recording/") ||
    path === GENRE_LOOKUP_PATH ||
    path === NAME_LOOKUP_PATH ||
    path === PLAYLIST_INDEX_PATH ||
    path.startsWith(PLAYLIST_ARTISTS_PATH) ||
    path === EDITORIAL_INDEX_PATH ||
    path.startsWith(EDITORIAL_ARTISTS_PATH) ||
    /^\/v1\/(?:(?:album|artist|genre|playlist-pools)\/[^/]+|(?:playlists|editorial)\/[^/]+\/[0-2])$/.test(
      path,
    )
  );
}

function isAlbumMetadataPath(path: string) {
  return /^\/v1\/album\/[^/]+$/.test(path);
}

function isSearchPath(path: string) {
  return path === "/v1/search" || path.startsWith("/v1/search/") || path === ID_LOOKUP_PATH;
}

function retryAfterMs(failure: ReturnType<typeof asAppError>) {
  const seconds = Number(failure?.response?.headers?.["retry-after"]);
  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(seconds * 1000, SEARCH_RATE_LIMIT_MAX_PAUSE_MS)
    : SEARCH_RATE_LIMIT_PAUSE_MS;
}

export function isMetadataNotFoundError(error: unknown) {
  const failure = asAppError(error);
  return failure?.code === "ERR_METADATA_NOT_FOUND" || failure?.response?.status === 404;
}

function createMetadataNotFoundError() {
  const error: MetadataError = new Error("Metadata resource not found");
  error.code = "ERR_METADATA_NOT_FOUND";
  error.response = { status: 404 };
  return error;
}

const RETRYABLE_STATUSES: (number | undefined)[] = [408, 425, 429, 500, 502, 503, 504];

function isRetryable(error: unknown) {
  const failure = asAppError(error);
  return (
    isTransientNetworkError(error) ||
    failure?.code === "ETIMEDOUT" ||
    RETRYABLE_STATUSES.includes(failure?.response?.status)
  );
}

function isShortTtlCatalogPath(path: string) {
  return (
    path === PLAYLIST_INDEX_PATH ||
    path.startsWith(PLAYLIST_ARTISTS_PATH) ||
    path === EDITORIAL_INDEX_PATH ||
    path.startsWith(EDITORIAL_ARTISTS_PATH)
  );
}

function getMetadataCachePolicy(path: string, value?: unknown) {
  if (isShortTtlCatalogPath(path)) {
    return { freshTtlSeconds: 60 * 60, staleTtlSeconds: 24 * 60 * 60 };
  }
  if (isEntityMetadataPath(path)) {
    return {
      freshTtlSeconds:
        isAlbumMetadataPath(path) &&
        isRecord(value) &&
        (!Array.isArray(value.releases) || value.releases.length === 0)
          ? INCOMPLETE_ALBUM_CACHE_TTL_SECONDS
          : METADATA_ENTITY_CACHE_TTL_SECONDS,
      staleTtlSeconds: METADATA_ENTITY_STALE_TTL_SECONDS,
    };
  }
  if (path === POOL_STATS_PATH) {
    return {
      freshTtlSeconds: POOL_STATS_CACHE_TTL_SECONDS,
      staleTtlSeconds: POOL_STATS_STALE_TTL_SECONDS,
    };
  }
  return {
    freshTtlSeconds:
      path === FRESH_RELEASES_PATH || path === SHOWS_PATH || path.startsWith(CHARTS_PATH)
        ? FRESH_RELEASES_CACHE_TTL_SECONDS
        : METADATA_SEARCH_CACHE_TTL_SECONDS,
    staleTtlSeconds: 0,
  };
}

// The SQLite cache outlives versions and is shared by every process, so what it
// holds is checked again when read back. The hot cache only ever holds checked
// values.
function readStoredMetadata<Schema extends v.GenericSchema>(
  cacheKey: string,
  schema: Schema,
  stored: { value: unknown; freshUntil: number; staleUntil: number } | null,
): CachedMetadata<v.InferOutput<Schema>> | null {
  if (!stored) return null;
  const result = v.safeParse(schema, stored.value);
  if (result.success) return { ...stored, value: result.output };
  forgetMetadata(cacheKey);
  logger.warn("metadata", "Dropped a cached metadata response Aurral can't read", {
    cacheKey,
    issue: v.summarize(result.issues),
  });
  return null;
}

const persistedMetadataReads = new Map<string, ReturnType<typeof dbOps.getMetadataResponseAsync>>();

const readPersistedEntryOnce = (cacheKey: string) => {
  const running = persistedMetadataReads.get(cacheKey);
  if (running) return running;
  const read = dbOps
    .getMetadataResponseAsync(cacheKey)
    .finally(() => persistedMetadataReads.delete(cacheKey));
  persistedMetadataReads.set(cacheKey, read);
  return read;
};

function readHotMetadata<Schema extends v.GenericSchema>(
  cacheKey: string,
  schema: Schema,
): CachedMetadata<v.InferOutput<Schema>> | null {
  const cached = metadataHotCache.get(cacheKey);
  if (!cached) return null;
  if (cached.schema === schema) return cached;
  return readStoredMetadata(cacheKey, schema, cached);
}

async function readCachedMetadata<Schema extends v.GenericSchema>(
  cacheKey: string,
  schema: Schema,
  { persistent = false } = {},
) {
  const readHot = () => (persistent ? null : readHotMetadata(cacheKey, schema));
  let entry = readHot();
  if (!entry) {
    const persisted = readStoredMetadata(
      cacheKey,
      schema,
      await (persistent
        ? dbOps.getMetadataResponseAsync(cacheKey)
        : readPersistedEntryOnce(cacheKey)),
    );
    const current = readHot();
    if (!persisted) {
      if (!current) return null;
      entry = current;
    } else {
      entry = current || persisted;
      if (!current) metadataHotCache.set(cacheKey, { ...persisted, schema });
    }
  }
  const now = Date.now();
  if (entry.staleUntil < now) return null;
  return { value: entry.value, stale: entry.freshUntil < now };
}

async function storeMetadata(
  cacheKey: string,
  value: unknown,
  schema: v.GenericSchema,
  { freshTtlSeconds, staleTtlSeconds }: ReturnType<typeof getMetadataCachePolicy>,
) {
  const now = Date.now();
  const freshUntil = now + freshTtlSeconds * 1000;
  const entry = { value, freshUntil, staleUntil: freshUntil + staleTtlSeconds * 1000 };
  metadataHotCache.set(cacheKey, { ...entry, schema });
  try {
    await dbOps.setMetadataResponseAsync(cacheKey, entry);
    if (now >= nextMetadataStoreCleanupAt) {
      nextMetadataStoreCleanupAt = now + METADATA_STORE_CLEANUP_INTERVAL_MS;
      dbOps.cleanMetadataResponses(METADATA_CACHE_MAX_ENTRIES);
    }
  } catch (error) {
    logger.warn("metadata", "Could not store metadata response", {
      reason: safeLogDiagnostic(error),
    });
  }
}

function forgetMetadata(cacheKey: string) {
  metadataHotCache.delete(cacheKey);
  dbOps.deleteMetadataResponse(cacheKey);
}

function resolveMetadataLimiter(serving: boolean, path: string, revalidating: boolean) {
  if (serving) return null;
  if (isSearchPath(path)) return backgroundSearchLimiter;
  return revalidating ? backgroundRevalidationLimiter : null;
}

function waitAbortable(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error("The operation was aborted"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

function recordMetadataNotFoundIfApplicable(
  status: number | undefined,
  path: string,
  cacheKey: string,
  cacheNotFound: boolean,
) {
  if (status !== 404 || !isEntityMetadataPath(path)) return;
  forgetMetadata(cacheKey);
  if (cacheNotFound) metadataNotFoundCache.set(cacheKey, true);
}

function shouldGiveUpMetadataFetch(
  attempt: number,
  retryable: boolean,
  rateLimited: boolean,
  hasLimiter: boolean,
) {
  return attempt === METADATA_MAX_RETRIES || !retryable || (rateLimited && !hasLimiter);
}

function handleMetadataFetchFailure({
  error,
  attempt,
  cacheKey,
  path,
  cacheNotFound,
  limiter,
  sharedSignal,
}: {
  error: unknown;
  attempt: number;
  cacheKey: string;
  path: string;
  cacheNotFound: boolean;
  limiter: ReturnType<typeof resolveMetadataLimiter>;
  sharedSignal: AbortSignal;
}): "rate-limited" | "retry" | "fallback" {
  if (sharedSignal.aborted) throw sharedSignal.reason || error;
  const failure = asAppError(error);
  const status = failure?.response?.status;
  recordMetadataNotFoundIfApplicable(status, path, cacheKey, cacheNotFound);
  const rateLimited = status === 429 && isSearchPath(path);
  if (rateLimited) limiter?.pauseFor(retryAfterMs(failure));
  const retryable = isRetryable(error);
  if (shouldGiveUpMetadataFetch(attempt, retryable, rateLimited, Boolean(limiter))) {
    if (retryable) return "fallback";
    throw error;
  }
  return rateLimited ? "rate-limited" : "retry";
}

async function runMetadataFetchWithRetries<Schema extends v.GenericSchema>({
  schema,
  baseUrl,
  cacheKey,
  path,
  params,
  limiter,
  sharedSignal,
  fallbackValue,
  cacheNotFound,
}: {
  schema: LooseIntegrationSchema<Schema>;
  baseUrl: string;
  cacheKey: string;
  path: string;
  params: MetadataParams;
  limiter: ReturnType<typeof resolveMetadataLimiter>;
  sharedSignal: AbortSignal;
  fallbackValue: v.InferOutput<Schema> | undefined;
  cacheNotFound: boolean;
}): Promise<v.InferOutput<Schema>> {
  const send = () =>
    metadataPause.run(() =>
      http.get(`${baseUrl}${path}`, {
        query: params,
        timeoutMs: METADATA_REQUEST_TIMEOUT_MS,
        bodyTimeoutMs: METADATA_RESPONSE_BODY_TIMEOUT_MS,
        headers: { "User-Agent": getUserAgent() },
        signal: sharedSignal,
      }),
    );

  for (let attempt = 0; attempt <= METADATA_MAX_RETRIES; attempt += 1) {
    if (sharedSignal.aborted) throw sharedSignal.reason || new Error("The operation was aborted");
    try {
      const response = await (limiter ? limiter.schedule(send, { signal: sharedSignal }) : send());
      const value = readOne(schema, response.data, { service: "Metadata", endpoint: path });
      await storeMetadata(cacheKey, value, schema, getMetadataCachePolicy(path, value));
      metadataNotFoundCache.delete(cacheKey);
      return value;
    } catch (error) {
      const action = handleMetadataFetchFailure({
        error,
        attempt,
        cacheKey,
        path,
        cacheNotFound,
        limiter,
        sharedSignal,
      });
      if (action === "fallback") {
        if (fallbackValue !== undefined) return fallbackValue;
        throw error;
      }
      if (action === "retry") await waitAbortable(250, sharedSignal);
    }
  }
  throw new Error("Metadata provider request failed");
}

function refreshMetadata<Schema extends v.GenericSchema>(
  schema: LooseIntegrationSchema<Schema>,
  cacheKey: string,
  path: string,
  params: MetadataParams,
  {
    signal,
    fallbackValue,
    cacheNotFound = true,
    revalidating = false,
  }: MetadataRequestOptions & {
    fallbackValue?: v.InferOutput<Schema>;
    cacheNotFound?: boolean;
    revalidating?: boolean;
  } = {},
): Promise<v.InferOutput<Schema>> {
  const baseUrl = getMetadataBaseUrl();
  const serving = isServingRequest();
  const limiter = resolveMetadataLimiter(serving, path, revalidating);

  // A background send may be waiting its turn, so a request shares a send only
  // with other requests and never joins one that is standing in that line.
  return runSharedInflight(
    metadataRefreshInflight,
    serving ? `request:${cacheKey}` : cacheKey,
    (sharedSignal: AbortSignal) =>
      runMetadataFetchWithRetries({
        schema,
        baseUrl,
        cacheKey,
        path,
        params,
        limiter,
        sharedSignal,
        fallbackValue,
        cacheNotFound,
      }),
    { signal },
  ).then((refreshed) => v.parse(schema, refreshed));
}

async function request<Schema extends v.GenericSchema>(
  schema: LooseIntegrationSchema<Schema>,
  path: string,
  params: MetadataParams = {},
  options: MetadataRequestOptions & { cacheNotFound?: boolean } = {},
): Promise<v.InferOutput<Schema>> {
  const forceRefresh = options.forceRefresh === true;
  const baseUrl = getMetadataBaseUrl();
  const cacheKey = `${baseUrl}${path}:${JSON.stringify(params)}`;
  if (!forceRefresh && metadataNotFoundCache.get(cacheKey)) {
    throw createMetadataNotFoundError();
  }
  const cached = await readCachedMetadata(cacheKey, schema);
  if (cached && !forceRefresh) {
    if (cached.stale) {
      void refreshMetadata(schema, cacheKey, path, params, {
        fallbackValue: cached.value,
        revalidating: true,
      }).catch(() => {});
    }
    return cached.value;
  }
  const failure = forceRefresh ? null : musicbrainzFallbackErrors.get(cacheKey);
  if (failure) throw failure.error;
  return refreshMetadata(schema, cacheKey, path, params, {
    signal: options.signal,
    cacheNotFound: options.cacheNotFound ?? true,
    ...(cached && { fallbackValue: cached.value }),
  });
}

function toMusicbrainzGenres(genres: v.InferOutput<typeof musicbrainzGenreSchema>[] | undefined) {
  return formatCatalogGenres(
    [...(genres ?? [])]
      .filter((genre) => (genre.count ?? 1) > 0)
      .sort(
        (left, right) =>
          (right.count ?? 0) - (left.count ?? 0) ||
          String(left.name || "").localeCompare(String(right.name || "")),
      )
      .map((genre) => String(genre.name || "").trim())
      .filter(Boolean),
  );
}

function toMusicbrainzLinks(
  relations: v.InferOutput<typeof musicbrainzRelationSchema>[] | undefined,
) {
  return (relations ?? []).flatMap((relation) => {
    const target = String(relation.url?.resource || "").trim();
    return target ? [{ type: String(relation.type || "").trim() || "external", target }] : [];
  });
}

function toMusicbrainzRating(rating: v.InferOutput<typeof musicbrainzRatingSchema>) {
  return rating?.value != null
    ? { count: rating["votes-count"] ?? 0, value: Math.round(rating.value * 20) / 10 }
    : null;
}

function toMusicbrainzArtist(
  raw: v.InferOutput<typeof musicbrainzArtistDetailSchema>,
): NormalizedArtist {
  const name = String(raw.name || "").trim();
  return {
    id: raw.id,
    name,
    sortName: String(raw["sort-name"] || "").trim() || name,
    type: String(raw.type || "").trim() || null,
    status: null,
    disambiguation: String(raw.disambiguation || "").trim(),
    overview: "",
    genres: toMusicbrainzGenres(raw.genres),
    aliases: [
      ...new Set(
        (raw.aliases ?? []).map((alias) => String(alias.name || "").trim()).filter(Boolean),
      ),
    ],
    images: [],
    links: toMusicbrainzLinks(raw.relations),
    rating: toMusicbrainzRating(raw.rating),
    listeners: 0,
    albums: (raw["release-groups"] ?? []).map((rg) =>
      toNormalizedArtistAlbum({
        id: rg.id,
        title: rg.title,
        type: rg["primary-type"],
        secondaryTypes: rg["secondary-types"],
        firstReleaseDate: rg["first-release-date"],
      }),
    ),
    appearsOn: [],
    topTracks: [],
    similar: [],
  };
}

async function getMusicbrainzArtistFallback(
  mbid: string,
  cacheKey: string,
  { signal }: { signal?: AbortSignal } = {},
) {
  const cached = musicbrainzArtistFallbackCache.get(mbid);
  if (cached !== undefined) return cached;
  try {
    const artist = await runSharedInflight(
      musicbrainzArtistInflight,
      `musicbrainz:artist:${mbid}`,
      async (sharedSignal: AbortSignal) => {
        const raw = await musicbrainzGet(
          musicbrainzArtistDetailSchema,
          `/artist/${mbid}`,
          { inc: "aliases+genres+url-rels+ratings+release-groups" },
          { signal: sharedSignal },
        );
        return toMusicbrainzArtist(raw);
      },
      { signal },
    );
    musicbrainzFallbackErrors.delete(cacheKey);
    musicbrainzArtistFallbackCache.set(mbid, artist);
    return artist;
  } catch (error) {
    signal?.throwIfAborted();
    if (asAppError(error)?.response?.status === 404) {
      musicbrainzFallbackErrors.delete(cacheKey);
      musicbrainzArtistFallbackCache.set(mbid, null, METADATA_NOT_FOUND_CACHE_TTL_SECONDS);
      return null;
    }
    logger.info("metadata", "MusicBrainz could not fill a missing artist", {
      mbid,
      reason: safeLogDiagnostic(error),
    });
    musicbrainzFallbackErrors.set(cacheKey, { error });
    throw error;
  }
}

const artistCacheKey = (mbid: string) => `${getMetadataBaseUrl()}/v1/artist/${mbid}:{}`;

async function fallbackArtistFromMusicbrainz(
  mbid: string,
  cacheKey: string,
  error: unknown,
  { allowMusicBrainzFallback, signal }: { allowMusicBrainzFallback: boolean; signal?: AbortSignal },
) {
  if (!allowMusicBrainzFallback || !isMetadataNotFoundError(error) || !UUID_REGEX.test(mbid)) {
    throw error;
  }
  const fallback = await getMusicbrainzArtistFallback(mbid, cacheKey, { signal });
  if (fallback) return fallback;
  if (musicbrainzArtistFallbackCache.get(mbid) === null) {
    metadataNotFoundCache.set(cacheKey, true, MUSICBRAINZ_FALLBACK_RETRY_SECONDS);
  }
  throw error;
}

export async function getArtistByMbid(
  mbid: string,
  { signal, forceRefresh = false, allowMusicBrainzFallback = true }: MetadataRequestOptions = {},
) {
  const filled = forceRefresh ? null : musicbrainzArtistFallbackCache.get(mbid);
  if (filled) return filled;
  const cacheKey = artistCacheKey(mbid);
  try {
    const data = await request(
      artistDetailSchema,
      `/v1/artist/${mbid}`,
      {},
      { signal, forceRefresh, cacheNotFound: !UUID_REGEX.test(mbid) },
    );
    if (forceRefresh) musicbrainzFallbackErrors.delete(cacheKey);
    return toNormalizedArtist(data);
  } catch (error) {
    return fallbackArtistFromMusicbrainz(mbid, cacheKey, error, {
      allowMusicBrainzFallback,
      signal,
    });
  }
}

export async function getCachedArtistByMbid(mbid: string) {
  const cached = await readCachedMetadata(artistCacheKey(mbid), artistDetailSchema);
  if (cached) return toNormalizedArtist(cached.value);
  return musicbrainzArtistFallbackCache.get(mbid) ?? null;
}

// One query for every record the hot cache lacks. Reads the cache only and never fetches.
// It doesn't fill the small hot cache, so bulk reads don't push out the pages users open.
export async function getCachedArtistsByMbid(mbids: string[]) {
  const keys = new Map([...new Set(mbids)].map((mbid) => [mbid, artistCacheKey(mbid)]));
  const hot = new Map<string, CachedMetadata<v.InferOutput<typeof artistDetailSchema>>>();
  for (const cacheKey of keys.values()) {
    const entry = readHotMetadata(cacheKey, artistDetailSchema);
    if (entry) hot.set(cacheKey, entry);
  }
  const stored = await dbOps.getMetadataResponsesAsync(
    [...keys.values()].filter((cacheKey) => !hot.has(cacheKey)),
  );
  const now = Date.now();
  const artists = new Map<string, ReturnType<typeof toNormalizedArtist>>();
  for (const [mbid, cacheKey] of keys) {
    const entry =
      hot.get(cacheKey) ??
      readStoredMetadata(cacheKey, artistDetailSchema, stored.get(cacheKey) ?? null);
    if (entry && entry.staleUntil >= now) artists.set(mbid, toNormalizedArtist(entry.value));
  }
  return artists;
}

type MusicbrainzReleaseTrack = NonNullable<
  NonNullable<v.InferOutput<typeof musicbrainzReleaseSchema>["media"]>[number]["tracks"]
>[number];

function normalizeMusicbrainzTrackCredits(credit: MusicbrainzReleaseTrack["artist-credit"]) {
  return (credit ?? []).flatMap((entry) => {
    const name = String(entry.name || entry.artist?.name || "").trim();
    return name
      ? [{ name, mbid: entry.artist?.id || null, joinPhrase: entry.joinphrase ?? "" }]
      : [];
  });
}

function extractTrackRecordingFields(track: MusicbrainzReleaseTrack) {
  const recording = track.recording;
  return {
    recordingId: String(recording?.id || "").trim(),
    title: String(track.title || recording?.title || "").trim(),
    durationMs: track.length ?? recording?.length ?? null,
    credit: track["artist-credit"] ?? recording?.["artist-credit"],
  };
}

function toNormalizedMusicbrainzTrack(
  track: MusicbrainzReleaseTrack,
  trackIndex: number,
  mediumNumber: number,
): NormalizedTrack {
  const { recordingId, title, durationMs, credit } = extractTrackRecordingFields(track);
  const position = track.position ?? trackIndex + 1;
  return {
    id: String(track.id || "").trim(),
    recordingId,
    oldRecordingIds: [],
    title,
    trackNumber: position,
    trackPosition: position,
    mediumNumber,
    durationMs,
    artistId: credit?.[0]?.artist?.id || null,
    credits: normalizeMusicbrainzTrackCredits(credit),
  };
}

function toNormalizedMusicbrainzRelease(raw: v.InferOutput<typeof musicbrainzReleaseSchema>) {
  const media = raw.media ?? [];
  return {
    id: raw.id,
    title: String(raw.title || "").trim(),
    status: String(raw.status || "").trim() || null,
    country: raw.country ? [raw.country] : [],
    label: [
      ...new Set(
        (raw["label-info"] ?? [])
          .map((entry) => String(entry.label?.name || "").trim())
          .filter(Boolean),
      ),
    ],
    labels: (raw["label-info"] ?? []).flatMap((entry) => {
      const id = String(entry.label?.id || "").trim();
      const name = String(entry.label?.name || "").trim();
      if (!id || !name) return [];
      const catalogNumber = String(entry["catalog-number"] || "").trim() || null;
      return [{ id, name, catalogNumber }];
    }),
    media: media.map((medium, index) => ({
      format: String(medium.format || "").trim(),
      name: String(medium.title || "").trim(),
      position: medium.position ?? index + 1,
    })),
    trackCount: media.reduce(
      (count, medium) => count + (medium.tracks?.length ?? medium["track-count"] ?? 0),
      0,
    ),
    tracks: media.flatMap((medium, mediumIndex) =>
      (medium.tracks ?? []).map((track, trackIndex): NormalizedTrack =>
        toNormalizedMusicbrainzTrack(track, trackIndex, medium.position ?? mediumIndex + 1),
      ),
    ),
    releaseDate: String(raw.date || "").trim() || null,
    disambiguation: "",
  } satisfies NormalizedRelease;
}

async function getMusicbrainzAlbumReleases(
  albumMbid: string,
  errorKey: string,
  { signal }: { signal?: AbortSignal } = {},
) {
  const cached = musicbrainzAlbumReleasesCache.get(albumMbid);
  if (cached !== undefined) return cached;
  const failed = musicbrainzFallbackErrors.get(errorKey);
  if (failed) throw failed.error;
  try {
    const releases = await runSharedInflight(
      musicbrainzAlbumReleasesInflight,
      `musicbrainz:album-releases:${albumMbid}`,
      async (sharedSignal: AbortSignal) => {
        const data = await musicbrainzGet(
          musicbrainzReleaseBrowseSchema,
          "/release",
          {
            "release-group": albumMbid,
            inc: "recordings+artist-credits+labels",
            limit: 100,
          },
          { signal: sharedSignal },
        );
        return readMany(musicbrainzReleaseSchema, data.releases, {
          service: "MusicBrainz",
          endpoint: "/release",
        }).map(toNormalizedMusicbrainzRelease);
      },
      { signal },
    );
    musicbrainzAlbumReleasesCache.set(albumMbid, releases);
    return releases;
  } catch (error) {
    signal?.throwIfAborted();
    logger.info("metadata", "MusicBrainz could not fill an incomplete album", {
      albumMbid,
      reason: safeLogDiagnostic(error),
    });
    const unavailable = new Error("MusicBrainz could not load album editions", { cause: error });
    musicbrainzFallbackErrors.set(errorKey, { error: unavailable });
    throw unavailable;
  }
}

async function getMusicbrainzAlbumFallback(
  albumMbid: string,
  cacheKey: string,
  { signal }: { signal?: AbortSignal } = {},
) {
  const cached = musicbrainzAlbumFallbackCache.get(albumMbid);
  if (cached !== undefined) return cached;
  try {
    const album = await runSharedInflight(
      musicbrainzAlbumInflight,
      `musicbrainz:album:${albumMbid}`,
      async (sharedSignal: AbortSignal) => {
        const raw = await musicbrainzGet(
          musicbrainzReleaseGroupDetailSchema,
          `/release-group/${albumMbid}`,
          { inc: "artists+genres+url-rels+ratings" },
          { signal: sharedSignal },
        );
        const artists: NormalizedArtist[] = (raw["artist-credit"] ?? []).flatMap((credit) => {
          const id = String(credit.artist?.id || "").trim();
          const name = String(credit.artist?.name || credit.name || "").trim();
          if (!id || !name) return [];
          return [
            toNormalizedArtist({
              id,
              name,
              sortName: name,
            }),
          ];
        });
        return {
          id: raw.id,
          title: String(raw.title || "").trim(),
          artistId: artists[0]?.id || null,
          artists,
          type: String(raw["primary-type"] || "").trim() || "Album",
          secondaryTypes: (raw["secondary-types"] ?? [])
            .map((entry) => entry.trim())
            .filter(Boolean),
          releaseDate: String(raw["first-release-date"] || "").trim() || null,
          disambiguation: String(raw.disambiguation || "").trim(),
          genres: toMusicbrainzGenres(raw.genres),
          aliases: [],
          overview: "",
          images: [],
          cover: null,
          links: toMusicbrainzLinks(raw.relations),
          labels: [],
          releases: [],
          rating: toMusicbrainzRating(raw.rating),
          listeners: 0,
        } satisfies NormalizedAlbum;
      },
      { signal },
    );
    musicbrainzFallbackErrors.delete(cacheKey);
    musicbrainzAlbumFallbackCache.set(albumMbid, album);
    return album;
  } catch (error) {
    signal?.throwIfAborted();
    if (asAppError(error)?.response?.status === 404) {
      musicbrainzFallbackErrors.delete(cacheKey);
      musicbrainzAlbumFallbackCache.set(albumMbid, null, METADATA_NOT_FOUND_CACHE_TTL_SECONDS);
      return null;
    }
    logger.info("metadata", "MusicBrainz could not fill a missing album", {
      albumMbid,
      reason: safeLogDiagnostic(error),
    });
    musicbrainzFallbackErrors.set(cacheKey, { error });
    throw error;
  }
}

async function loadPrimaryOrFallbackAlbum(
  albumMbid: string,
  cacheKey: string,
  { signal, forceRefresh }: { signal?: AbortSignal; forceRefresh: boolean },
) {
  const filled = forceRefresh ? null : musicbrainzAlbumFallbackCache.get(albumMbid);
  if (filled) return filled;
  try {
    const data = await request(
      albumSchema,
      `/v1/album/${albumMbid}`,
      {},
      { signal, forceRefresh, cacheNotFound: !UUID_REGEX.test(albumMbid) },
    );
    if (forceRefresh) musicbrainzFallbackErrors.delete(cacheKey);
    return toNormalizedAlbum(data);
  } catch (error) {
    if (!isMetadataNotFoundError(error) || !UUID_REGEX.test(albumMbid)) throw error;
    const fallback = await getMusicbrainzAlbumFallback(albumMbid, cacheKey, { signal });
    if (!fallback) {
      if (musicbrainzAlbumFallbackCache.get(albumMbid) === null) {
        metadataNotFoundCache.set(cacheKey, true, MUSICBRAINZ_FALLBACK_RETRY_SECONDS);
      }
      throw error;
    }
    return fallback;
  }
}

export async function getAlbumByMbid(
  albumMbid: string,
  { signal, forceRefresh = false, withFallbackReleases = false }: MetadataRequestOptions = {},
) {
  const cacheKey = `${getMetadataBaseUrl()}/v1/album/${albumMbid}:{}`;
  const album = await loadPrimaryOrFallbackAlbum(albumMbid, cacheKey, { signal, forceRefresh });
  if (!withFallbackReleases || album.releases.length > 0 || !UUID_REGEX.test(albumMbid)) {
    return album;
  }
  const releases = await getMusicbrainzAlbumReleases(albumMbid, `${cacheKey}:releases`, {
    signal,
  }).catch((error: unknown) => {
    signal?.throwIfAborted();
    if (withFallbackReleases === "required") throw error;
    return [];
  });
  return releases.length ? { ...album, releases } : album;
}

function withCachedFallbackReleases(albumMbid: string, album: NormalizedAlbum | null) {
  if (!album || album.releases.length > 0) return album;
  const releases = musicbrainzAlbumReleasesCache.get(albumMbid);
  return releases?.length ? { ...album, releases } : album;
}

export async function getCachedAlbumByMbid(albumMbid: string) {
  const cached = await readCachedMetadata(
    `${getMetadataBaseUrl()}/v1/album/${albumMbid}:{}`,
    albumSchema,
  );
  const album = cached
    ? toNormalizedAlbum(cached.value)
    : (musicbrainzAlbumFallbackCache.get(albumMbid) ?? null);
  return withCachedFallbackReleases(albumMbid, album);
}

export function getCachedAlbumByMbidSync(albumMbid: string) {
  const cacheKey = `${getMetadataBaseUrl()}/v1/album/${albumMbid}:{}`;
  let entry = readHotMetadata(cacheKey, albumSchema);
  if (!entry) {
    entry = readStoredMetadata(cacheKey, albumSchema, dbOps.getMetadataResponse(cacheKey));
    if (entry) metadataHotCache.set(cacheKey, { ...entry, schema: albumSchema });
  }
  const album =
    entry && entry.staleUntil >= Date.now()
      ? toNormalizedAlbum(entry.value)
      : (musicbrainzAlbumFallbackCache.get(albumMbid) ?? null);
  return withCachedFallbackReleases(albumMbid, album);
}

export async function getGenreBySlug(slug: string, { signal }: MetadataRequestOptions = {}) {
  const normalized = String(slug || "").trim();
  if (!normalized) return null;
  try {
    const data = await request(
      genreSchema,
      `/v1/genre/${encodeURIComponent(normalized)}`,
      {},
      { signal },
    );
    return toNormalizedGenre(data);
  } catch (error) {
    signal?.throwIfAborted();
    if (isMetadataNotFoundError(error)) return null;
    throw error;
  }
}

export async function getEditorialIndex({ signal }: MetadataRequestOptions = {}) {
  try {
    return await request(editorialIndexSchema, EDITORIAL_INDEX_PATH, {}, { signal });
  } catch (error) {
    signal?.throwIfAborted();
    if (isMetadataNotFoundError(error)) return null;
    metadataNotFoundCache.set(`${getMetadataBaseUrl()}${EDITORIAL_INDEX_PATH}:{}`, true, 300);
    logger.info("metadata", "Editorial catalog unavailable", {
      error: asAppError(error)?.message ?? String(error),
    });
    return null;
  }
}

export async function getEditorialEdition({ id, version }: Pick<EditorialEntry, "id" | "version">) {
  try {
    return await request(
      editorialTracksSchema(version),
      `${EDITORIAL_INDEX_PATH}/${encodeURIComponent(id)}/${version[0]}`,
      { v: version },
    );
  } catch (error) {
    if (isMetadataNotFoundError(error)) return null;
    throw error;
  }
}

export async function getEditorialArtistMembership(mbid: string) {
  const id = mbid.toLowerCase();
  try {
    const doc = await request(playlistArtistsSchema, EDITORIAL_ARTISTS_PATH + id.slice(0, 2));
    return doc.artists[id] ?? {};
  } catch (error) {
    if (isMetadataNotFoundError(error)) return {};
    logger.info("metadata", "Editorial artist membership unavailable", {
      error: asAppError(error)?.message ?? String(error),
    });
    return {};
  }
}

export async function getPlaylistIndex({ signal }: MetadataRequestOptions = {}) {
  try {
    return await request(playlistIndexSchema, PLAYLIST_INDEX_PATH, {}, { signal });
  } catch (error) {
    if (isMetadataNotFoundError(error)) return null;
    throw error;
  }
}

export async function getPublishedTracks({ id, version }: PlaylistEdition) {
  try {
    const doc = await request(
      publishedTracksSchema(version),
      `${PLAYLIST_INDEX_PATH}/${encodeURIComponent(id)}/${version[0]}`,
      { v: version },
    );
    return doc.tracks;
  } catch (error) {
    if (isMetadataNotFoundError(error)) return null;
    throw error;
  }
}

export async function getRelatedTracks(recordingId: string) {
  const endpoint = `/v1/recording/${recordingId}/similar`;
  const data = await request(trackSearchResponseSchema, endpoint);
  return readMany(relatedTrackSchema, data.tracks ?? [], { service: "Metadata", endpoint });
}

const recordingVideosSchema = v.looseObject({
  videos: lenient(v.array(v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{11}$/u)))),
});

// YouTube video IDs that MusicBrainz and ListenBrainz link to a recording. Older metadata
// servers don't have them.
export async function getRecordingVideos(recordingId: string) {
  try {
    const doc = await request(recordingVideosSchema, `/v1/recording/${recordingId}/videos`);
    return doc.videos ?? [];
  } catch (error) {
    if (isMetadataNotFoundError(error)) return [];
    throw error;
  }
}

export async function getArtistPlaylistMembership(mbid: string) {
  const id = mbid.toLowerCase();
  try {
    const doc = await request(playlistArtistsSchema, PLAYLIST_ARTISTS_PATH + id.slice(0, 2));
    return doc.artists[id] ?? {};
  } catch (error) {
    if (isMetadataNotFoundError(error)) return {};
    throw error;
  }
}

export async function getPlaylistPool(key: string, { signal }: MetadataRequestOptions = {}) {
  try {
    return await request(
      playlistPoolSchema,
      `/v1/playlist-pools/${encodeURIComponent(key)}`,
      {},
      { signal },
    );
  } catch (error) {
    if (isMetadataNotFoundError(error)) return null;
    throw error;
  }
}

const LABEL_RELEASE_TYPES = new Set(["Album", "EP", "Single"]);
const LABEL_SORT_MODES = new Set(["dateDesc", "dateAsc", "popular", "titleAsc"]);

function buildLabelQueryParams(options: {
  limit?: number;
  offset?: number;
  type?: string;
  sort?: string;
}): Record<string, string | number> {
  const limit = Math.min(Math.max(1, Math.trunc(options.limit ?? 100)), 100);
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  return {
    limit,
    offset,
    ...(options.type && LABEL_RELEASE_TYPES.has(options.type) && { type: options.type }),
    ...(options.sort && LABEL_SORT_MODES.has(options.sort) && { sort: options.sort }),
  };
}

export async function getLabelByMbid(
  mbid: string,
  options: MetadataRequestOptions & {
    limit?: number;
    offset?: number;
    type?: string;
    sort?: string;
  } = {},
) {
  const normalized = String(mbid || "").trim();
  if (!UUID_REGEX.test(normalized)) return null;
  try {
    const data = await request(
      labelDetailSchema,
      `/v1/label/${encodeURIComponent(normalized)}`,
      buildLabelQueryParams(options),
      { signal: options.signal },
    );
    return toNormalizedLabelDetail(data);
  } catch (error) {
    options.signal?.throwIfAborted();
    if (isMetadataNotFoundError(error)) return null;
    throw error;
  }
}

const poolStatsSchema = v.looseObject({
  version: v.number(),
  artists: v.looseObject({
    total: v.number(),
    medianListeners: v.number(),
    percentiles: v.array(v.looseObject({ p: v.number(), listeners: v.number() })),
    buckets: v.array(
      v.looseObject({ min: v.number(), max: v.nullable(v.number()), share: v.number() }),
    ),
  }),
  genres: v.array(v.looseObject({ key: v.string(), name: v.string(), share: v.number() })),
  decades: v.array(v.looseObject({ decade: v.number(), share: v.number() })),
});

export async function getPoolStats({ signal }: MetadataRequestOptions = {}) {
  try {
    return await request(poolStatsSchema, POOL_STATS_PATH, {}, { signal });
  } catch (error) {
    signal?.throwIfAborted();
    if (isMetadataNotFoundError(error)) return null;
    logger.info("metadata", "Pool stats unavailable", {
      error: asAppError(error)?.message ?? String(error),
    });
    return null;
  }
}

export async function getShows(params: { artist: string } | { lat: number; lon: number }) {
  try {
    const { shows } = await request(concertsSchema, SHOWS_PATH, params);
    return upcomingShows(shows);
  } catch (error) {
    if (isMetadataNotFoundError(error)) return [];
    throw error;
  }
}

export async function getRegionalChart(storefront: string, kind: "songs" | "albums") {
  // Trending already schedules and stores snapshots. Recheck the origin on each refresh.
  const data = await request(
    chartFeedSchema,
    CHARTS_PATH + storefront + "/" + kind,
    {},
    {
      forceRefresh: true,
      cacheNotFound: false,
    },
  );
  return data.feed.results;
}

export async function getFreshReleases({ signal }: MetadataRequestOptions = {}) {
  return toNormalizedFreshReleases(
    await request(freshReleasesSchema, FRESH_RELEASES_PATH, {}, { signal }),
  );
}

// Keys name a recording by ISRC, or an album or artist by its Deezer ID, such
// as `isrc:GBAYE0601498` and `deezer-album:302127`. A key AurralBrainz does not
// know is left out of the answer.
export async function lookupIds(keys: string[], { signal }: MetadataRequestOptions = {}) {
  const wanted = [...new Set(keys)].toSorted();
  const found = new Map<
    string,
    { trackMbid: string | null; albumMbid: string | null; artistMbid: string | null }
  >();
  for (let start = 0; start < wanted.length; start += ID_LOOKUP_KEYS) {
    try {
      const { ids } = await request(
        idLookupSchema,
        ID_LOOKUP_PATH,
        { keys: wanted.slice(start, start + ID_LOOKUP_KEYS).join(",") },
        { signal },
      );
      for (const [key, entry] of Object.entries(ids)) {
        found.set(key, {
          trackMbid: entry.recordingId ?? null,
          albumMbid: entry.albumId ?? null,
          artistMbid: entry.artistId ?? null,
        });
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (start === 0) throw error;
      logger.info("metadata", "Kept catalogue IDs from completed batches", {
        reason: safeLogDiagnostic(error),
      });
      break;
    }
  }
  return found;
}

interface CatalogGenreLookupResult {
  albums: Map<string, string[]>;
  artists: Map<string, string[]>;
  requestedAlbums: Set<string>;
  requestedArtists: Set<string>;
  unsupported: boolean;
  stoppedEarly: boolean;
  retryAfterMs?: number;
}

function normalizeLookupUuids(ids: readonly string[] | undefined): string[] {
  return [
    ...new Set(
      (ids ?? [])
        .map((id) =>
          String(id || "")
            .trim()
            .toLowerCase(),
        )
        .filter((id) => UUID_REGEX.test(id)),
    ),
  ].toSorted();
}

function buildGenreLookupBatches(albumIds: string[], artistIds: string[]) {
  const batches: { albums: string[]; artists: string[] }[] = [];
  let albumOffset = 0;
  let artistOffset = 0;
  while (albumOffset < albumIds.length || artistOffset < artistIds.length) {
    const batchAlbums = albumIds.slice(albumOffset, albumOffset + ID_LOOKUP_KEYS);
    albumOffset += batchAlbums.length;
    const remaining = ID_LOOKUP_KEYS - batchAlbums.length;
    const batchArtists =
      remaining > 0 ? artistIds.slice(artistOffset, artistOffset + remaining) : [];
    artistOffset += batchArtists.length;
    batches.push({ albums: batchAlbums, artists: batchArtists });
  }
  return batches;
}

function mergeGenreLookupResponse(
  result: CatalogGenreLookupResult,
  batch: { albums: string[]; artists: string[] },
  response: v.InferOutput<typeof genreLookupSchema>,
) {
  for (const id of batch.albums) result.requestedAlbums.add(id);
  for (const id of batch.artists) result.requestedArtists.add(id);
  for (const [id, genres] of Object.entries(response.albums)) {
    result.albums.set(id.toLowerCase(), formatCatalogGenres(genres));
  }
  for (const [id, genres] of Object.entries(response.artists)) {
    result.artists.set(id.toLowerCase(), formatCatalogGenres(genres));
  }
}

function handleGenreLookupBatchError(
  result: CatalogGenreLookupResult,
  error: unknown,
  batchIndex: number,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (isMetadataNotFoundError(error)) {
    result.unsupported = true;
    return;
  }
  const failure = asAppError(error);
  if (failure?.response?.status === 429) {
    result.retryAfterMs = retryAfterMs(failure);
  }
  if (batchIndex === 0) throw error;
  result.stoppedEarly = true;
  logger.info("metadata", "Kept catalog genres from completed batches", {
    reason: safeLogDiagnostic(error),
  });
}

export async function lookupCatalogGenres(
  { albums = [], artists = [] }: { albums?: readonly string[]; artists?: readonly string[] },
  { signal }: MetadataRequestOptions = {},
): Promise<CatalogGenreLookupResult> {
  const result: CatalogGenreLookupResult = {
    albums: new Map(),
    artists: new Map(),
    requestedAlbums: new Set(),
    requestedArtists: new Set(),
    unsupported: false,
    stoppedEarly: false,
  };
  const batches = buildGenreLookupBatches(
    normalizeLookupUuids(albums),
    normalizeLookupUuids(artists),
  );
  for (const [index, batch] of batches.entries()) {
    const params: MetadataParams = {
      ...(batch.albums.length && { albums: batch.albums.join(",") }),
      ...(batch.artists.length && { artists: batch.artists.join(",") }),
    };
    try {
      const response = await request(genreLookupSchema, GENRE_LOOKUP_PATH, params, { signal });
      mergeGenreLookupResponse(result, batch, response);
    } catch (error) {
      handleGenreLookupBatchError(result, error, index, signal);
      break;
    }
  }
  return result;
}

// Which of up to 100 albums and artists have an original name beside their
// English one.
export async function lookupCatalogNames(
  { albums, artists }: { albums: readonly string[]; artists: readonly string[] },
  { signal }: MetadataRequestOptions = {},
) {
  if (!albums.length && !artists.length) return { albums: [], artists: [] };
  return request(
    nameLookupSchema,
    NAME_LOOKUP_PATH,
    {
      ...(albums.length && { albums: albums.join(",") }),
      ...(artists.length && { artists: artists.join(",") }),
    },
    { signal },
  );
}

const MUSICBRAINZ_RELEASE_BROWSE_LIMIT = 100;

const isrcRecordingSchema = v.looseObject({
  id: v.string(),
  title: v.string(),
  disambiguation: v.optional(v.string()),
  isrcs: v.optional(v.array(v.string())),
});

const isrcLookupSchema = v.looseObject({ recordings: v.array(isrcRecordingSchema) });

function isrcRecordingTitle(recording: v.InferOutput<typeof isrcRecordingSchema>) {
  // An unqualified entry can be a duplicate of an explicit one. Keep other
  // qualifications, such as a clean edit, to avoid suggesting that release.
  const qualifier = recording.disambiguation?.trim().toLowerCase();
  const title = getNormalizedText(recording.title);
  return qualifier === "explicit" ? title : [title, qualifier].filter(Boolean).join(" ");
}

async function lookupIsrcRecordingAliases(recordingMbid: string, signal: AbortSignal) {
  const recording = await musicbrainzGet(
    isrcRecordingSchema,
    `/recording/${recordingMbid}`,
    { inc: "isrcs" },
    { signal },
  );
  const codes = [...new Set((recording.isrcs ?? []).map((code) => code.trim().toUpperCase()))];
  const [code] = codes;
  if (codes.length !== 1 || !code || !/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/u.test(code)) return [];
  const { recordings } = await musicbrainzGet(isrcLookupSchema, `/isrc/${code}`, {}, { signal });
  const title = isrcRecordingTitle(recording);
  const aliases = new Set(
    recordings
      .filter((entry) => isrcRecordingTitle(entry) === title)
      .map((entry) => entry.id.toLowerCase())
      .filter((id) => UUID_REGEX.test(id)),
  );
  aliases.delete(recording.id.toLowerCase());
  aliases.delete(recordingMbid);
  return [...aliases].slice(0, 2);
}

// Keep these catalogue IDs at the search boundary.
export async function getIsrcRecordingAliases(recordingMbid: string) {
  const id = recordingMbid.toLowerCase();
  if (!UUID_REGEX.test(id)) return [];
  const cached = musicbrainzIsrcAliasesCache.get(id);
  if (cached) return cached;
  const aliases = await runSharedInflight(musicbrainzIsrcAliasesInflight, id, (signal) =>
    lookupIsrcRecordingAliases(id, signal),
  );
  musicbrainzIsrcAliasesCache.set(id, aliases);
  return aliases;
}

const releaseGroupRelationsSchema = v.looseObject({
  relations: v.optional(
    v.array(
      v.looseObject({
        "type-id": v.optional(v.string()),
        direction: v.optional(v.string()),
        release_group: v.optional(v.looseObject({ id: v.string(), title: v.string() })),
      }),
    ),
  ),
});
// MusicBrainz's stable release group relationship type for singles and EPs.
const SINGLE_FROM_RELATION = "fcf680a9-6871-4519-8c4b-8c6549575b35";

async function lookupSourceAlbumGroups(groupMbid: string, signal: AbortSignal) {
  const raw = await musicbrainzGet(
    releaseGroupRelationsSchema,
    `/release-group/${groupMbid}`,
    { inc: "release-group-rels" },
    { signal },
  );
  return (raw.relations ?? []).flatMap((relation) =>
    relation.direction === "forward" &&
    relation["type-id"] === SINGLE_FROM_RELATION &&
    relation.release_group &&
    UUID_REGEX.test(relation.release_group.id)
      ? [relation.release_group]
      : [],
  );
}

async function getSourceAlbumGroups(groupMbid: string) {
  const id = groupMbid.toLowerCase();
  const cached = musicbrainzSourceAlbumGroupsCache.get(id);
  if (cached) return cached;
  const known = await getCachedAlbumByMbid(id);
  if (known?.type === "Album") return [];
  const groups = await runSharedInflight(musicbrainzSourceAlbumGroupsInflight, id, (signal) =>
    lookupSourceAlbumGroups(id, signal),
  );
  musicbrainzSourceAlbumGroupsCache.set(id, groups);
  return groups;
}

export async function getSingleSourceAlbum(groupMbid: string, recordingMbid: string) {
  const groups = await getSourceAlbumGroups(groupMbid);
  // A single-from relationship can apply to another track on the single.
  // Require the requested recording on an official edition of the album.
  for (const group of groups.slice(0, 3)) {
    const album = await getAlbumByMbid(group.id, { withFallbackReleases: true }).catch(() => null);
    if (
      album?.releases.some(
        (release) =>
          release.status === "Official" &&
          release.tracks.some((track) =>
            [track.recordingId, ...track.oldRecordingIds].some(
              (id) => id.toLowerCase() === recordingMbid.toLowerCase(),
            ),
          ),
      )
    )
      return group;
  }
  return null;
}

const musicbrainzRecordingReleaseBrowseSchema = v.looseObject({
  "release-count": v.optional(v.number()),
  releases: v.optional(v.array(musicbrainzReleaseSchema)),
});

function toRecordingReleasePlacement(
  release: v.InferOutput<typeof musicbrainzReleaseSchema>,
  recordingId: string,
): RecordingReleasePlacement[] {
  const releaseGroup = release["release-group"];
  const releaseGroupMbid = String(releaseGroup?.id || "").trim();
  if (!release.id || !releaseGroupMbid) return [];
  const tracks = (release.media ?? []).flatMap((medium) => {
    const discNumber = Number(medium.position) || 1;
    return (medium.tracks ?? [])
      .filter(
        (track) =>
          String(track.recording?.id || "")
            .trim()
            .toLowerCase() === recordingId,
      )
      .map((track) => ({
        id: String(track.id || "").trim(),
        trackNumber: Number(track.position) || null,
        discNumber,
      }));
  });
  return [
    {
      releaseMbid: release.id,
      releaseGroupMbid,
      releaseTitle: trimOrNull(release.title),
      releaseGroupTitle: trimOrNull(releaseGroup?.title),
      status: release.status ?? null,
      releaseDate: trimOrNull(release.date),
      firstReleaseDate: trimOrNull(releaseGroup?.["first-release-date"]),
      secondaryTypes: releaseGroup?.["secondary-types"] ?? [],
      tracks,
    },
  ];
}

export async function getRecordingReleases(
  recordingMbid: string,
  { signal }: MetadataRequestOptions = {},
): Promise<RecordingReleaseLookup | null> {
  const id = String(recordingMbid || "")
    .trim()
    .toLowerCase();
  if (!id) return null;
  const cached = musicbrainzRecordingReleasesCache.get(id);
  if (cached !== undefined) return cached;
  try {
    const result = await runSharedInflight(
      musicbrainzRecordingReleasesInflight,
      `musicbrainz:recording-releases:${id}`,
      async (sharedSignal: AbortSignal) => {
        const raw = await musicbrainzGet(
          musicbrainzRecordingReleaseBrowseSchema,
          "/release",
          {
            recording: id,
            inc: "release-groups+recordings",
            limit: MUSICBRAINZ_RELEASE_BROWSE_LIMIT,
          },
          { signal: sharedSignal },
        );
        const rawReleases = raw.releases ?? [];
        const releaseCount = typeof raw["release-count"] === "number" ? raw["release-count"] : null;
        const complete = releaseCount !== null && rawReleases.length >= releaseCount;
        const placements = rawReleases.flatMap((release): RecordingReleasePlacement[] =>
          toRecordingReleasePlacement(release, id),
        );
        return { placements, complete };
      },
      { signal },
    );
    musicbrainzRecordingReleasesCache.set(id, result);
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    if (asAppError(error)?.response?.status === 404) {
      musicbrainzRecordingReleasesCache.set(id, null, METADATA_NOT_FOUND_CACHE_TTL_SECONDS);
      return null;
    }
    throw error;
  }
}

export async function getReleaseByTrackMbid(
  releaseTrackMbid: string,
  { signal }: MetadataRequestOptions = {},
): Promise<{ releaseMbid: string; releaseGroupMbid: string | null } | null> {
  const id = String(releaseTrackMbid || "")
    .trim()
    .toLowerCase();
  if (!id) return null;
  const cached = musicbrainzTrackReleaseCache.get(id);
  if (cached !== undefined) return cached;
  try {
    const resolved = await runSharedInflight(
      musicbrainzReleaseByTrackInflight,
      `musicbrainz:release-by-track:${id}`,
      async (sharedSignal: AbortSignal) => {
        const raw = await musicbrainzGet(
          musicbrainzRecordingReleaseBrowseSchema,
          "/release",
          { track: id, inc: "release-groups" },
          { signal: sharedSignal },
        );
        const releases = (raw.releases ?? []).filter((release) => Boolean(release.id));
        const groups = new Set(
          releases
            .map((release) => String(release["release-group"]?.id || "").trim())
            .filter(Boolean),
        );
        if (releases.length === 0 || groups.size > 1) return null;
        const [first] = releases;
        if (!first) return null;
        return {
          releaseMbid: first.id,
          releaseGroupMbid: String(first["release-group"]?.id || "").trim() || null,
        };
      },
      { signal },
    );
    musicbrainzTrackReleaseCache.set(id, resolved);
    return resolved;
  } catch (error) {
    signal?.throwIfAborted();
    if (asAppError(error)?.response?.status === 404) {
      musicbrainzTrackReleaseCache.set(id, null, METADATA_NOT_FOUND_CACHE_TTL_SECONDS);
      return null;
    }
    throw error;
  }
}

export async function getReleaseByMbid(
  releaseMbid: string,
  { signal }: MetadataRequestOptions = {},
): Promise<{ releaseGroupMbid: string | null; release: NormalizedRelease } | null> {
  const id = String(releaseMbid || "")
    .trim()
    .toLowerCase();
  if (!UUID_REGEX.test(id)) return null;
  const cached = musicbrainzReleaseDetailCache.get(id);
  if (cached !== undefined) return cached;
  try {
    const resolved = await runSharedInflight(
      musicbrainzReleaseDetailInflight,
      `musicbrainz:release-detail:${id}`,
      async (sharedSignal: AbortSignal) => {
        const raw = await musicbrainzGet(
          musicbrainzReleaseSchema,
          `/release/${id}`,
          { inc: "recordings+artist-credits+labels+release-groups" },
          { signal: sharedSignal },
        );
        return {
          releaseGroupMbid: String(raw["release-group"]?.id || "").trim() || null,
          release: toNormalizedMusicbrainzRelease(raw),
        };
      },
      { signal },
    );
    musicbrainzReleaseDetailCache.set(id, resolved);
    return resolved;
  } catch (error) {
    signal?.throwIfAborted();
    if (asAppError(error)?.response?.status === 404) {
      musicbrainzReleaseDetailCache.set(id, null, METADATA_NOT_FOUND_CACHE_TTL_SECONDS);
      return null;
    }
    throw error;
  }
}

export async function getAlbumTracksByAlbumMbid(
  albumMbid: string,
  {
    chooseRelease = selectAlbumRelease,
  }: { chooseRelease?: (album: NormalizedAlbum) => NormalizedRelease | null | undefined } = {},
) {
  const album = await getAlbumByMbid(albumMbid, { withFallbackReleases: true });
  const release = chooseRelease(album);
  if (!Array.isArray(release?.tracks)) return [];
  const discNames = new Map(release.media.map((medium) => [medium.position, medium.name]));
  const artistsById = new Map(album.artists.map((artist) => [artist.id, artist]));
  return release.tracks
    .filter((track) => !isSilenceTrack(track.title))
    .map((track) => {
      const creditArtist =
        !track.credits?.length && track.artistId ? artistsById.get(track.artistId) : null;
      let credits = track.credits?.length ? track.credits : undefined;
      if (!credits && creditArtist) {
        credits = [{ name: creditArtist.name, mbid: creditArtist.id, joinPhrase: "" }];
      }
      return {
        ...track,
        ...(credits && { credits }),
        releaseMbid: release.id || null,
        discTitle: discNames.get(track.mediumNumber || 1) || null,
      };
    });
}

const trimOrNull = (value: unknown) => String(value || "").trim() || null;

// The search service caches each answer by its query and limit, so every search
// asks for the same full window and pages come out of that one answer.
const searchText = (query: string) => query.trim().replace(/\s+/g, " ");

export async function searchUnifiedCatalog(
  query: string,
  { limit = 30, signal }: { limit?: number; signal?: AbortSignal } = {},
): Promise<{
  artists: NormalizedArtist[];
  albums: AlbumSearchItem[];
  tracks: NormalizedSearchTrack[];
  labels: NormalizedSearchLabel[];
}> {
  const data = await request(
    unifiedSearchResponseSchema,
    "/v1/search",
    { q: query, limit },
    { signal },
  );
  const artists = readMany(searchArtistItemSchema, data.artists ?? [], {
    service: "Metadata",
    endpoint: "/v1/search",
  }).map(toNormalizedSearchArtist);
  const albums = readMany(searchAlbumItemSchema, data.albums ?? [], {
    service: "Metadata",
    endpoint: "/v1/search",
  }).map((entry, index) => toAlbumSearchItem(entry, index));
  const tracks = readMany(searchTrackItemSchema, data.tracks ?? [], {
    service: "Metadata",
    endpoint: "/v1/search",
  }).map(toNormalizedSearchTrack);
  const labels = readMany(searchLabelItemSchema, data.labels ?? [], {
    service: "Metadata",
    endpoint: "/v1/search",
  }).map(toNormalizedSearchLabel);
  return { artists, albums, tracks, labels };
}

export async function searchArtists(
  query: string,
  {
    limit = 24,
    offset = 0,
    signal,
    throwOnFailure = false,
  }: { limit?: number; offset?: number; signal?: AbortSignal; throwOnFailure?: boolean } = {},
) {
  let items: NormalizedArtist[] = [];
  try {
    const data = await request(
      artistSearchResponseSchema,
      "/v1/search/artist",
      { q: searchText(query), limit: SEARCH_WINDOW },
      { signal },
    );
    items = readMany(searchArtistItemSchema, data.artists ?? [], {
      service: "Metadata",
      endpoint: "/v1/search/artist",
    }).map(toNormalizedSearchArtist);
  } catch (error) {
    signal?.throwIfAborted();
    if (throwOnFailure) throw error;
  }
  return {
    query,
    count: items.length,
    offset,
    items: items.slice(offset, offset + limit),
  };
}

type MusicbrainzArtistCredit = v.InferOutput<typeof artistCreditSchema>;
type RecordingReleaseHit = v.InferOutput<typeof recordingReleaseHitSchema>;

const escapeLucenePhrase = (value: string) =>
  String(value || "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"');

const escapeLuceneQuery = (value: string) =>
  String(value || "")
    .trim()
    .replace(/[+\-&|!(){}[\]^"~*?:\\/]/g, "\\$&");

function creditPiece(credit: NonNullable<MusicbrainzArtistCredit>[number]) {
  return `${credit.name ?? credit.artist?.name ?? ""}${credit.joinphrase ?? ""}`;
}

function formatMusicbrainzArtistCredit(
  credits: MusicbrainzArtistCredit,
  fallbackArtistName: string,
) {
  const list = credits ?? [];
  const joined = list.map(creditPiece).join("").trim();
  const primary = list[0];
  return {
    artistName: joined || fallbackArtistName || "Unknown Artist",
    artistId: primary?.artist?.id ?? null,
  };
}

function toMusicbrainzAlbumSearchItem(
  entry: v.InferOutput<typeof releaseGroupHitSchema>,
  index: number,
  artistName: string,
): AlbumSearchItem {
  const primary = formatMusicbrainzArtistCredit(entry["artist-credit"], artistName);
  return {
    id: entry.id,
    title: entry.title || "Untitled Release",
    artistName: primary.artistName,
    artistId: primary.artistId,
    type: entry["primary-type"] || "Album",
    secondaryTypes: entry["secondary-types"] ?? [],
    releaseDate: entry["first-release-date"] || null,
    coverUrl: null,
    images: [],
    inLibrary: false,
    score: entry.score || Math.max(0, 100 - index),
    listeners: 0,
    releaseStatuses: [],
  };
}

const RECORDING_PRIMARY_TYPE_RANK: Record<string, number> = { Album: 0, Single: 1, EP: 2 };

function recordingStatusRank(status: string | null | undefined) {
  const normalized = String(status ?? "").toLowerCase();
  if (normalized === "official") return 0;
  if (normalized === "bootleg") return 2;
  return 1;
}

function recordingSecondaryRank(secondary: string[] | undefined) {
  if (!secondary?.length) return 0;
  return secondary.every((type) => type === "Remix" || type === "Soundtrack") ? 1 : 2;
}

function recordingReleaseRank(release: RecordingReleaseHit) {
  const group = release["release-group"];
  const primaryType = group?.["primary-type"] ?? "";
  return [
    group?.id ? 0 : 1,
    recordingStatusRank(release.status),
    recordingSecondaryRank(group?.["secondary-types"]),
    RECORDING_PRIMARY_TYPE_RANK[primaryType] ?? 3,
    release.date ?? "9999",
  ] as const;
}

function compareRecordingReleases(left: RecordingReleaseHit, right: RecordingReleaseHit) {
  const a = recordingReleaseRank(left);
  const b = recordingReleaseRank(right);
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3] || a[4].localeCompare(b[4]);
}

function pickRecordingAlbum(releases: RecordingReleaseHit[] | undefined) {
  const best = (releases ?? []).toSorted(compareRecordingReleases)[0];
  const group = best?.["release-group"];
  return {
    albumId: group?.id ?? null,
    albumTitle: group?.title ?? best?.title ?? null,
  };
}

function toMusicbrainzTrackSearchItem(
  entry: v.InferOutput<typeof recordingHitSchema>,
  artistName: string,
): NormalizedSearchTrack {
  const primary = formatMusicbrainzArtistCredit(entry["artist-credit"], artistName);
  const { albumId, albumTitle } = pickRecordingAlbum(entry.releases);
  const durationMs =
    typeof entry.length === "number" && entry.length > 0 ? Math.round(entry.length) : null;
  return {
    recordingId: entry.id,
    title: entry.title?.trim() || "Untitled Track",
    artistId: primary.artistId,
    artistName: primary.artistName,
    albumId,
    albumTitle,
    cover: null,
    durationMs,
    listeners: 0,
  };
}

async function searchMusicbrainzAlbumsFallback(
  query: string,
  artistName: string,
  signal: AbortSignal | undefined,
): Promise<{ items: AlbumSearchItem[]; failure: unknown }> {
  const mbQuery = artistName
    ? `artist:"${escapeLucenePhrase(artistName)}" AND releasegroup:"${escapeLucenePhrase(query)}"`
    : escapeLuceneQuery(query);
  if (!mbQuery) return { items: [], failure: null };
  const cached = musicbrainzAlbumSearchCache.get(mbQuery);
  let failure: unknown = null;
  const hits =
    cached ??
    (await musicbrainzGet(
      releaseGroupSearchSchema,
      "/release-group",
      { query: mbQuery, limit: SEARCH_WINDOW },
      { signal },
    )
      .then((data) => {
        const found = readMany(releaseGroupHitSchema, data["release-groups"], {
          service: "MusicBrainz",
          endpoint: "/release-group",
        });
        musicbrainzAlbumSearchCache.set(mbQuery, found);
        return found;
      })
      .catch((error: unknown) => {
        signal?.throwIfAborted();
        failure = error;
        return [];
      }));
  return {
    items: hits.map((entry, index) => toMusicbrainzAlbumSearchItem(entry, index, artistName)),
    failure,
  };
}

async function searchMusicbrainzTracksFallback(
  query: string,
  artistName: string,
  signal: AbortSignal | undefined,
): Promise<{ items: NormalizedSearchTrack[]; failure: unknown }> {
  const mbQuery = artistName
    ? `artist:"${escapeLucenePhrase(artistName)}" AND recording:"${escapeLucenePhrase(query)}"`
    : escapeLuceneQuery(query);
  if (!mbQuery) return { items: [], failure: null };
  const cached = musicbrainzTrackSearchCache.get(mbQuery);
  let failure: unknown = null;
  const hits =
    cached ??
    (await musicbrainzGet(
      recordingSearchSchema,
      "/recording",
      { query: mbQuery, limit: SEARCH_WINDOW },
      { signal },
    )
      .then((data) => {
        const found = readMany(recordingHitSchema, data.recordings, {
          service: "MusicBrainz",
          endpoint: "/recording",
        });
        musicbrainzTrackSearchCache.set(mbQuery, found);
        return found;
      })
      .catch((error: unknown) => {
        signal?.throwIfAborted();
        failure = error;
        return [];
      }));
  return {
    items: hits.map((entry) => toMusicbrainzTrackSearchItem(entry, artistName)),
    failure,
  };
}

export async function searchMusicbrainzCatalog(
  query: string,
  {
    includeTracks = true,
    includeAlbums = true,
    signal,
  }: { includeTracks?: boolean; includeAlbums?: boolean; signal?: AbortSignal } = {},
): Promise<{
  albums: AlbumSearchItem[];
  tracks: NormalizedSearchTrack[];
  failed: boolean;
}> {
  const tracks = includeTracks
    ? await searchMusicbrainzTracksFallback(query, "", signal)
    : { items: [], failure: null };
  const albums =
    includeAlbums && !tracks.failure
      ? await searchMusicbrainzAlbumsFallback(query, "", signal)
      : { items: [], failure: null };
  return {
    albums: albums.items,
    tracks: tracks.items,
    failed: Boolean(tracks.failure || albums.failure),
  };
}

async function searchPrimaryAlbums(
  query: string,
  artistName: string,
  signal: AbortSignal | undefined,
): Promise<{ items: AlbumSearchItem[]; failure: unknown }> {
  try {
    const data = await request(
      albumSearchResponseSchema,
      "/v1/search/album",
      {
        q: searchText(query),
        limit: SEARCH_WINDOW,
        ...(artistName && { artist: searchText(artistName) }),
      },
      { signal },
    );
    const albums = readMany(searchAlbumItemSchema, data.albums ?? [], {
      service: "Metadata",
      endpoint: "/v1/search/album",
    });
    return {
      items: albums.map((entry, index) => toAlbumSearchItem(entry, index, artistName)),
      failure: null,
    };
  } catch (error) {
    signal?.throwIfAborted();
    return { items: [], failure: error };
  }
}

async function resolveAlbumSearchItems(
  query: string,
  artistName: string,
  options: { signal?: AbortSignal; musicbrainzFallback?: boolean; includeMusicbrainz?: boolean },
) {
  const primary = await searchPrimaryAlbums(query, artistName, options.signal);
  if (options.musicbrainzFallback === false) return primary;
  if (options.includeMusicbrainz) {
    const mb = await searchMusicbrainzAlbumsFallback(query, artistName, options.signal);
    const seen = new Set(primary.items.map((item) => item.id).filter(Boolean));
    const items = [...primary.items, ...mb.items.filter((item) => !item.id || !seen.has(item.id))];
    return { items, failure: items.length > 0 ? null : (mb.failure ?? primary.failure) };
  }
  if (primary.items.length === 0) {
    return searchMusicbrainzAlbumsFallback(query, artistName, options.signal);
  }
  return primary;
}

export async function searchAlbums(
  query: string,
  options: {
    artistName?: string;
    limit?: number;
    offset?: number;
    releaseTypes?: string[] | string;
    sort?: string;
    signal?: AbortSignal;
    throwOnFailure?: boolean;
    musicbrainzFallback?: boolean;
    includeMusicbrainz?: boolean;
  } = {},
) {
  const artistName = options.artistName ?? "";
  const limit = options.limit ?? 24;
  const offset = options.offset ?? 0;
  const { items, failure } = await resolveAlbumSearchItems(query, artistName, options);

  if (failure && options.throwOnFailure) throw failure;
  const filtered = sortAlbumSearchItems(
    applyReleaseTypeFilter(items, options.releaseTypes ?? []),
    query,
    artistName,
    options.sort ?? "relevance",
  );

  return {
    query,
    count: filtered.length,
    offset,
    items: filtered.slice(offset, offset + limit),
  };
}

export async function searchTracks(
  query: string,
  { artistName = "", signal }: { artistName?: string; signal?: AbortSignal } = {},
) {
  const data = await request(
    trackSearchResponseSchema,
    "/v1/search/track",
    {
      q: searchText(query),
      limit: SEARCH_WINDOW,
      ...(artistName && { artist: searchText(artistName) }),
    },
    { signal },
  );
  return readMany(searchTrackItemSchema, data.tracks ?? [], {
    service: "Metadata",
    endpoint: "/v1/search/track",
  }).map(toNormalizedSearchTrack);
}

export async function searchLabels(
  query: string,
  options: { limit?: number; offset?: number; signal?: AbortSignal } = {},
) {
  const limit = options.limit ?? 24;
  const offset = options.offset ?? 0;
  const data = await request(
    labelSearchResponseSchema,
    "/v1/search/label",
    { q: searchText(query), limit: SEARCH_WINDOW },
    { signal: options.signal },
  );
  const items = readMany(searchLabelItemSchema, data.labels ?? [], {
    service: "Metadata",
    endpoint: "/v1/search/label",
  }).map(toNormalizedSearchLabel);
  return {
    query,
    count: items.length,
    offset,
    items: items.slice(offset, offset + limit),
  };
}

type ArtistLike = { id?: string | null; name?: string; aliases?: string[] } | null | undefined;

function artistNameForms(name: unknown) {
  const value = String(name || "")
    .trim()
    .replace(/&/g, " and ");
  const parts = value.split(",").map((part) => part.trim());
  const variants =
    parts.length === 2 && parts.every(Boolean) ? [value, `${parts[1]} ${parts[0]}`] : [value];
  return variants
    .map((variant) => getNormalizedText(variant).replace(/^the /, "") || variant.toLowerCase())
    .filter(Boolean);
}

export const hasArtistName = (name: unknown, artist: ArtistLike) => {
  const forms = new Set(artistNameForms(name));
  return [artist?.name, ...(artist?.aliases || [])].some((candidate) =>
    artistNameForms(candidate).some((form) => forms.has(form)),
  );
};

// An artist is the one a credit names when the credit, or its lead artist as
// in "Koyo feat. DRAIN", is the artist's name or one of its aliases.
export function isCreditedArtist(credit: string | null | undefined, artist: ArtistLike) {
  return hasArtistName(credit, artist) || hasArtistName(withoutFeaturedArtists(credit), artist);
}

// A lookup the provider could not answer throws, so a caller can tell an
// outage from an album MusicBrainz does not have. A match has the title and
// credits the artist by ID or by name. A known artist's own file answers first:
// it lists every album and the albums the artist appears on, and it is already
// cached. Search covers the rest, and an artist file that could not be read
// only throws once search has found nothing. The search without the artist finds an
// artist written another way, such as in another script, and also other
// artists' albums with the same title. MusicBrainz is asked once, after every
// search came back with no match. A title that names an edition, such as
// "Nevermind (Remastered)", also matches the album without it. `holds` checks
// a match further, such as that it lists the song being downloaded.
async function findMatchingAlbumInArtistCatalog({
  artist,
  albumTitle,
  releaseYear,
  titled,
  holds,
  tried,
}: {
  artist: NormalizedArtist | null;
  albumTitle: string;
  releaseYear: string | number | null;
  titled: (title: string) => boolean;
  holds: ((albumId: string) => boolean | Promise<boolean>) | null;
  tried: Set<string>;
}) {
  if (!artist) return null;
  for (const albums of [artist.albums, artist.appearsOn]) {
    const titledAlbums = albums
      .filter((album) => titled(album.title))
      .map((album) => ({ ...album, releaseDate: album.firstReleaseDate }));
    for (const candidate of rankAlbumCandidates(albumTitle, titledAlbums, { releaseYear })) {
      if (tried.has(candidate.id)) continue;
      tried.add(candidate.id);
      if (!holds || (await holds(candidate.id))) return candidate.id;
    }
  }
  return null;
}

async function findMatchingAlbumViaSearches({
  albumTitle,
  core,
  artistName,
  artistMbid,
  releaseYear,
  titled,
  holds,
  tried,
}: {
  albumTitle: string;
  core: string;
  artistName: string;
  artistMbid: string;
  releaseYear: string | number | null;
  titled: (title: string) => boolean;
  holds: ((albumId: string) => boolean | Promise<boolean>) | null;
  tried: Set<string>;
}) {
  const albumOrNone = (mbid: string) =>
    getAlbumByMbid(mbid).catch((error) => {
      if (isMetadataNotFoundError(error)) return null;
      throw error;
    });
  const byArtist = (album: NormalizedAlbum | null) =>
    [{ id: album?.artistId }, ...(album?.artists || [])].some(
      (artist) => (artistMbid && artist.id === artistMbid) || isCreditedArtist(artistName, artist),
    );
  const searches = [...new Set([albumTitle, core])].flatMap((searchTitle) =>
    [...new Set([artistName, ""])].map((searchArtist) => ({
      searchTitle,
      searchArtist,
      musicbrainzFallback: false,
    })),
  );
  searches.push({ searchTitle: albumTitle, searchArtist: artistName, musicbrainzFallback: true });
  for (const { searchTitle, searchArtist, musicbrainzFallback } of searches) {
    const result = await searchAlbums(searchTitle, {
      artistName: searchArtist,
      limit: 10,
      offset: 0,
      sort: "match",
      throwOnFailure: true,
      musicbrainzFallback,
    });
    const ranked = rankAlbumCandidates(albumTitle, result.items, { artistName, releaseYear });
    for (const candidate of ranked) {
      if (!candidate.id || tried.has(candidate.id) || !titled(candidate.title)) continue;
      tried.add(candidate.id);
      if ((artistName || artistMbid) && !byArtist(await albumOrNone(candidate.id))) continue;
      if (!holds || (await holds(candidate.id))) return candidate.id;
    }
  }
  return null;
}

export async function resolveAlbumByArtistAndTitle({
  artistName = "",
  artistMbid = "",
  albumTitle = "",
  releaseYear = null,
  holds = null,
}: {
  artistName?: string;
  artistMbid?: string;
  albumTitle?: string;
  releaseYear?: string | number | null;
  holds?: ((albumId: string) => boolean | Promise<boolean>) | null;
}) {
  const core = coreAlbumTitle(albumTitle);
  const titled = (title: string) =>
    scoreTextMatch(title, albumTitle) >= 85 ||
    scoreTextMatch(withArabicNumerals(coreAlbumTitle(title)), withArabicNumerals(core)) >= 85;
  const tried = new Set<string>();
  let artistFailure: unknown = null;
  const artist = artistMbid
    ? await getArtistByMbid(artistMbid).catch((error: unknown) => {
        if (!isMetadataNotFoundError(error)) artistFailure = error;
        return null;
      })
    : null;
  const fromCatalog = await findMatchingAlbumInArtistCatalog({
    artist,
    albumTitle,
    releaseYear,
    titled,
    holds,
    tried,
  });
  if (fromCatalog) return fromCatalog;
  const fromSearch = await findMatchingAlbumViaSearches({
    albumTitle,
    core,
    artistName,
    artistMbid,
    releaseYear,
    titled,
    holds,
    tried,
  });
  if (fromSearch) return fromSearch;
  if (artistFailure) throw artistFailure;
  return null;
}

const ARTIST_ALBUM_TYPE_ORDER = { Album: 0, EP: 1, Single: 2 };

const compareArtistAlbums = (left: NormalizedArtistAlbum, right: NormalizedArtistAlbum) => {
  const bootlegDiff =
    Number(left.releaseStatuses.includes("Bootleg")) -
    Number(right.releaseStatuses.includes("Bootleg"));
  if (bootlegDiff !== 0) return bootlegDiff;
  const leftType = isOwnKey(ARTIST_ALBUM_TYPE_ORDER, left.type)
    ? ARTIST_ALBUM_TYPE_ORDER[left.type]
    : 9;
  const rightType = isOwnKey(ARTIST_ALBUM_TYPE_ORDER, right.type)
    ? ARTIST_ALBUM_TYPE_ORDER[right.type]
    : 9;
  if (leftType !== rightType) return leftType - rightType;
  return String(left.title || "").localeCompare(String(right.title || ""));
};

export async function listArtistAlbums(
  artistMbid: string,
  {
    releaseTypes = [],
    only,
    signal,
    forceRefresh = false,
  }: {
    releaseTypes?: string[] | string;
    only?: (album: NormalizedArtistAlbum) => boolean;
    signal?: AbortSignal;
    forceRefresh?: boolean;
  } = {},
) {
  const artist = await getArtistByMbid(artistMbid, { signal, forceRefresh });
  let albums = applyReleaseTypeFilter(artist.albums, releaseTypes);
  if (only) albums = albums.filter(only);
  albums = [...albums].sort(compareArtistAlbums);

  return albums.map((album) => ({
    ...album,
    artistName: artist.name,
    artistId: artist.id,
  }));
}

export async function getArtistNameByMbid(
  artistMbid: string,
  { signal }: MetadataRequestOptions = {},
) {
  const artist = await getArtistByMbid(artistMbid, { signal });
  return artist.name || null;
}
