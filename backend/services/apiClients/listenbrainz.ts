import * as v from "valibot";
import {
  http,
  isTransientNetworkError,
  waitBeforeRetry,
  type HttpOptions,
} from "../../../lib/http.ts";
import { lenient, lenientCount, lenientText, readOne } from "../integrationData.ts";
import createRateLimiter from "./rateLimiter.ts";
import { createOutagePause } from "./outagePause.ts";
import createCache from "./simpleCache.ts";
import { logger } from "../logger.ts";
import { asAppError } from "../../../lib/errors.ts";
import { MBID_PATTERN } from "../../../lib/mbid.ts";
import { APP_NAME, APP_VERSION, LISTENBRAINZ_API } from "../../config/constants.ts";

export type ListenbrainzSubmitEvent = {
  artist: string;
  title: string;
  album?: string | null;
  durationMs?: number | null;
  trackMbid?: string | null;
  albumMbid?: string | null;
  releaseMbid?: string | null;
  artistMbids?: (string | null)[];
  artistNames?: string[];
} & ({ listenType?: "single"; playedAt: number | string } | { listenType: "playing_now" });

interface ListenbrainzErrorDetails {
  path: string;
  status: number | null;
  code: string | number | null;
  message: string;
  error: unknown;
}

const listenbrainzCache = createCache(300);

const listenbrainzLimiter = createRateLimiter(350, { shared: LISTENBRAINZ_API });
const LISTENBRAINZ_USER_AGENT = `${APP_NAME}/${APP_VERSION} ( https://github.com/lklynet/aurral )`;

const LISTENBRAINZ_TIMEOUT_MS = 6000;
const LISTENBRAINZ_SUBMIT_TIMEOUT_MS = 30_000;
const LISTENBRAINZ_MAX_RETRIES = 2;

const LISTENBRAINZ_MAX_RATE_LIMIT_WAIT_SECONDS = 15;

const listenbrainzInflightRequests = new Map<string, Promise<unknown>>();
const listenbrainzErrorLogAt = new Map<string, number>();
const listenbrainzPauses = new Map<string, ReturnType<typeof createOutagePause>>();

const listenbrainzPause = (root: string) => {
  const host = new URL(root).host;
  const pause = listenbrainzPauses.get(host) ?? createOutagePause(host);
  listenbrainzPauses.set(host, pause);
  return pause;
};

const getRateLimitWaitMs = (error: unknown) => {
  const failure = asAppError(error);
  if (failure?.response?.status !== 429) return null;
  const resetIn = Number(failure.response.headers?.["x-ratelimit-reset-in"]);
  const seconds = Number.isFinite(resetIn) && resetIn >= 0 ? resetIn : 1;
  return Math.min(seconds, LISTENBRAINZ_MAX_RATE_LIMIT_WAIT_SECONDS) * 1000 + 250;
};

export const normalizeListenbrainzBaseUrl = (baseUrl: string | null | undefined) => {
  const candidate =
    String(baseUrl || "")
      .trim()
      .replace(/\/+$/, "") || LISTENBRAINZ_API;
  try {
    const parsed = new URL(candidate);
    if (!["http:", "https:"].includes(parsed.protocol) || !parsed.host) return LISTENBRAINZ_API;
    parsed.pathname = parsed.pathname.replace(/\/1\/?$/, "").replace(/\/+$/, "");
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return LISTENBRAINZ_API;
  }
};

const listenbrainzWrite = async (
  baseUrl: string,
  path: string,
  { token, data }: { token?: string | null; data?: unknown } = {},
) => {
  const response = await listenbrainzLimiter.schedule(() =>
    http.post(`${String(baseUrl).replace(/\/+$/, "")}${path}`, data, {
      headers: {
        Authorization: `Token ${String(token || "").trim()}`,
        "User-Agent": LISTENBRAINZ_USER_AGENT,
      },
      timeoutMs: LISTENBRAINZ_SUBMIT_TIMEOUT_MS,
    }),
  );
  return response.data;
};

const tokenValidationSchema = v.looseObject({
  valid: v.optional(v.boolean()),
  user_name: v.optional(v.string()),
});

export const listenbrainzValidateToken = async (
  token: string | null | undefined,
  baseUrl: string | null | undefined = LISTENBRAINZ_API,
) => {
  const root = normalizeListenbrainzBaseUrl(baseUrl);
  const response = await listenbrainzLimiter.schedule(() =>
    http.get(`${root}/1/validate-token`, {
      headers: {
        Authorization: `Token ${String(token || "").trim()}`,
        "User-Agent": LISTENBRAINZ_USER_AGENT,
      },
      timeoutMs: LISTENBRAINZ_TIMEOUT_MS,
    }),
  );
  return readOne(tokenValidationSchema, response.data, {
    service: "ListenBrainz",
    endpoint: "/1/validate-token",
  });
};

const mbid = (value: string | null | undefined) =>
  value && MBID_PATTERN.test(value) ? value : undefined;

const buildListenbrainzAdditionalInfo = (event: ListenbrainzSubmitEvent) => {
  const artistMbids = (event.artistMbids ?? []).flatMap((id) => mbid(id) ?? []);
  return {
    submission_client: "Aurral",
    duration_ms: event.durationMs || undefined,
    recording_mbid: mbid(event.trackMbid),
    release_mbid: mbid(event.releaseMbid),
    release_group_mbid: mbid(event.albumMbid),
    artist_mbids: artistMbids.length ? artistMbids : undefined,
    artist_names: event.artistNames?.length ? event.artistNames : undefined,
  };
};

export const listenbrainzSubmit = async ({
  token,
  baseUrl = LISTENBRAINZ_API,
  event,
}: {
  token?: string | null;
  baseUrl?: string | null;
  event: ListenbrainzSubmitEvent;
}) => {
  const root = normalizeListenbrainzBaseUrl(baseUrl);
  const listenedAt =
    event.listenType === "playing_now" ? undefined : Math.floor(Number(event.playedAt) / 1000);
  if (listenedAt !== undefined && !(Number.isFinite(listenedAt) && listenedAt > 0)) {
    throw new Error("listenbrainzSubmit requires a numeric playedAt timestamp");
  }
  const payload = {
    listen_type: event.listenType ?? "single",
    payload: [
      {
        listened_at: listenedAt,
        track_metadata: {
          artist_name: event.artist,
          track_name: event.title,
          ...(event.album && { release_name: event.album }),
          additional_info: buildListenbrainzAdditionalInfo(event),
        },
      },
    ],
  };
  return listenbrainzWrite(`${root}/1`, "/submit-listens", {
    token,
    data: payload,
  });
};

const isRetryableListenbrainzError = (error: unknown) => {
  const status = asAppError(error)?.response?.status;
  return (
    isTransientNetworkError(error) ||
    (status !== undefined && [408, 425, 500, 502, 503, 504].includes(status))
  );
};

const extractListenbrainzErrorPayload = (responseData: unknown): unknown => {
  if (typeof responseData !== "object" || responseData === null) return null;
  return Reflect.get(responseData, "error") || Reflect.get(responseData, "message") || null;
};

const buildListenbrainzErrorDetails = (
  path: string,
  failure: ReturnType<typeof asAppError>,
): ListenbrainzErrorDetails => ({
  path,
  status: failure?.response?.status || null,
  code: failure?.code || null,
  message: failure?.message || "Unknown ListenBrainz error",
  error: extractListenbrainzErrorPayload(failure?.response?.data),
});

const logListenbrainzFailure = (path: string, lastError: unknown) => {
  const failure = asAppError(lastError);
  if (failure?.code === "PAUSED") return;
  const details = buildListenbrainzErrorDetails(path, failure);
  const key = `${details.path}:${details.status || "none"}:${details.code || "none"}`;
  const now = Date.now();
  if (now - (listenbrainzErrorLogAt.get(key) || 0) < 15000) return;
  listenbrainzErrorLogAt.set(key, now);
  logger.warn("listenbrainz", "ListenBrainz request failed", details);
};

async function executeListenbrainzRequest({
  root,
  path,
  params,
  data,
  authHeader,
  timeoutMs,
  priority,
  pause,
}: {
  root: string;
  path: string;
  params: HttpOptions["query"];
  data: unknown;
  authHeader: string | null;
  timeoutMs: number;
  priority: number;
  pause: ReturnType<typeof listenbrainzPause>;
}) {
  let lastError: unknown = null;
  for (let retryCount = 0; retryCount <= LISTENBRAINZ_MAX_RETRIES; retryCount++) {
    try {
      const response = await listenbrainzLimiter.schedule(
        () => {
          const config: HttpOptions = {
            query: params,
            headers: {
              "User-Agent": LISTENBRAINZ_USER_AGENT,
              ...(authHeader && { Authorization: authHeader }),
            },
            timeoutMs,
          };
          return pause.run(() =>
            data ? http.post(`${root}${path}`, data, config) : http.get(`${root}${path}`, config),
          );
        },
        { priority },
      );
      return response.status === 204 ? null : response.data;
    } catch (error) {
      lastError = error;
      const rateLimitWaitMs = getRateLimitWaitMs(error);
      if (rateLimitWaitMs !== null) listenbrainzLimiter.pauseFor(rateLimitWaitMs);
      if (retryCount < LISTENBRAINZ_MAX_RETRIES && rateLimitWaitMs !== null) continue;
      if (retryCount < LISTENBRAINZ_MAX_RETRIES && isRetryableListenbrainzError(error)) {
        await waitBeforeRetry(retryCount);
        continue;
      }
      break;
    }
  }
  logListenbrainzFailure(path, lastError);
  throw lastError;
}

const buildListenbrainzCacheKey = (
  root: string,
  path: string,
  params: HttpOptions["query"],
  data: unknown,
  authHeader: string | null,
  cache: boolean | undefined,
) => {
  if (authHeader || cache === false) return null;
  return `lb:${root}:${path}:${JSON.stringify(params)}${data ? `:${JSON.stringify(data)}` : ""}`;
};

const getCachedOrInflightListenbrainz = (cacheKey: string | null) => {
  if (!cacheKey) return { hit: false as const };
  const cached = listenbrainzCache.get(cacheKey);
  if (cached !== undefined) return { hit: true as const, value: Promise.resolve(cached) };
  const inflight = listenbrainzInflightRequests.get(cacheKey);
  if (inflight) return { hit: true as const, value: inflight };
  return { hit: false as const };
};

export async function listenbrainzRequest(
  path: string,
  params: HttpOptions["query"] = {},
  options: {
    token?: string | null;
    baseUrl?: string;
    timeoutMs?: number;
    data?: unknown;
    priority?: number;
    cache?: boolean;
    ttlSeconds?: number;
  } = {},
): Promise<unknown> {
  const root = normalizeListenbrainzBaseUrl(options.baseUrl ?? LISTENBRAINZ_API);
  const trimmedToken = String(options.token || "").trim();
  const authHeader = trimmedToken ? `Token ${trimmedToken}` : null;
  const cacheKey = buildListenbrainzCacheKey(
    root,
    path,
    params,
    options.data,
    authHeader,
    options.cache,
  );
  const existing = getCachedOrInflightListenbrainz(cacheKey);
  if (existing.hit) return existing.value;

  const pause = listenbrainzPause(root);
  pause.check();
  const requestPromise = executeListenbrainzRequest({
    root,
    path,
    params,
    data: options.data,
    authHeader,
    timeoutMs: options.timeoutMs ?? LISTENBRAINZ_TIMEOUT_MS,
    priority: options.priority ?? 0,
    pause,
  }).then((payload) => {
    if (cacheKey) listenbrainzCache.set(cacheKey, payload, options.ttlSeconds);
    return payload;
  });

  if (cacheKey) listenbrainzInflightRequests.set(cacheKey, requestPromise);
  try {
    return await requestPromise;
  } finally {
    if (cacheKey) listenbrainzInflightRequests.delete(cacheKey);
  }
}

const listenbrainzMbids = lenient(v.array(v.nullable(v.string())));

export const listenbrainzTopArtistsSchema = v.fallback(
  v.looseObject({
    payload: lenient(
      v.looseObject({
        artists: lenient(
          v.array(
            v.fallback(
              v.looseObject({
                artist_name: lenientText,
                artist_mbid: lenient(v.nullable(v.string())),
                artist_mbids: listenbrainzMbids,
                listen_count: lenientCount,
              }),
              {},
            ),
          ),
        ),
      }),
    ),
  }),
  {},
);

const listenbrainzLookupSchema = v.fallback(
  v.looseObject({
    artist_credit_name: lenientText,
    artist_mbids: listenbrainzMbids,
    recording_mbid: lenient(v.nullable(v.string())),
    recording_name: lenientText,
    release_mbid: lenient(v.nullable(v.string())),
    release_name: lenientText,
  }),
  {},
);

export type ListenBrainzRecordingLookup = {
  recordingMbid: string | null;
  releaseMbid: string | null;
  artistMbids: string[];
  recordingName: string | null;
  artistName: string | null;
  releaseName: string | null;
};

function parseListenBrainzLookup(payload: unknown): ListenBrainzRecordingLookup | null {
  const parsed = v.parse(listenbrainzLookupSchema, payload);
  const recordingMbid = mbid(parsed.recording_mbid) ?? null;
  const releaseMbid = mbid(parsed.release_mbid) ?? null;
  if (!recordingMbid && !releaseMbid) return null;
  return {
    recordingMbid,
    releaseMbid,
    artistMbids: (parsed.artist_mbids ?? []).flatMap((id) => mbid(id) ?? []),
    recordingName: parsed.recording_name || null,
    artistName: parsed.artist_credit_name || null,
    releaseName: parsed.release_name || null,
  };
}

export async function listenbrainzLookupRecording(
  {
    artistName,
    recordingName,
    releaseName,
  }: {
    artistName: string;
    recordingName: string;
    releaseName?: string | null;
  },
  options: { baseUrl?: string; timeoutMs?: number } = {},
): Promise<ListenBrainzRecordingLookup | null> {
  const artist = String(artistName || "").trim();
  const recording = String(recordingName || "").trim();
  if (!artist || !recording) return null;
  const release = String(releaseName || "").trim();
  const payload = await listenbrainzRequest(
    "/1/metadata/lookup/",
    {
      artist_name: artist,
      recording_name: recording,
      ...(release && { release_name: release }),
    },
    {
      baseUrl: options.baseUrl,
      timeoutMs: options.timeoutMs ?? LISTENBRAINZ_TIMEOUT_MS,
      priority: 1,
    },
  );
  return parseListenBrainzLookup(payload);
}

export type ListenbrainzFeedbackScore = -1 | 0 | 1;

export type ListenbrainzFeedbackEntry = {
  recordingMbid: string;
  score: ListenbrainzFeedbackScore;
  created: number | null;
};

const feedbackListSchema = v.fallback(
  v.looseObject({
    total_count: lenientCount,
    feedback: lenient(
      v.array(
        v.fallback(
          v.looseObject({
            recording_mbid: lenient(v.nullable(v.string())),
            score: v.optional(v.number()),
            created: v.optional(v.number()),
          }),
          {},
        ),
      ),
    ),
  }),
  {},
);

export const listenbrainzSubmitFeedback = async ({
  token,
  baseUrl = LISTENBRAINZ_API,
  recordingMbid,
  score,
}: {
  token?: string | null;
  baseUrl?: string | null;
  recordingMbid: string;
  score: ListenbrainzFeedbackScore;
}) => {
  const validMbid = mbid(recordingMbid.trim());
  if (!validMbid) return null;
  const root = normalizeListenbrainzBaseUrl(baseUrl);
  return listenbrainzWrite(`${root}/1`, "/feedback/recording-feedback", {
    token,
    data: { recording_mbid: validMbid, score },
  });
};

function parseFeedbackEntry(entry: {
  recording_mbid?: string | null;
  score?: number;
  created?: number;
}): ListenbrainzFeedbackEntry | null {
  const recordingMbid = mbid(entry.recording_mbid?.trim());
  const score = entry.score;
  if (!recordingMbid || (score !== 1 && score !== 0 && score !== -1)) return null;
  return {
    recordingMbid: recordingMbid.toLowerCase(),
    score,
    created: typeof entry.created === "number" && entry.created > 0 ? entry.created : null,
  };
}

export const listenbrainzGetUserFeedback = async (
  username: string,
  options: {
    score?: ListenbrainzFeedbackScore;
    count?: number;
    offset?: number;
    baseUrl?: string | null;
    cache?: boolean;
  } = {},
): Promise<{ totalCount: number; feedback: ListenbrainzFeedbackEntry[] }> => {
  const safeUser = String(username || "").trim();
  if (!safeUser) return { totalCount: 0, feedback: [] };
  const payload = await listenbrainzRequest(
    `/1/feedback/user/${encodeURIComponent(safeUser)}/get-feedback`,
    { score: options.score ?? 1, count: options.count ?? 100, offset: options.offset ?? 0 },
    { baseUrl: options.baseUrl ?? LISTENBRAINZ_API, cache: options.cache ?? false },
  );
  const parsed = v.parse(feedbackListSchema, payload);
  const feedback = (parsed.feedback ?? [])
    .map(parseFeedbackEntry)
    .filter((entry): entry is ListenbrainzFeedbackEntry => entry !== null);
  const rawTotal = Number(parsed.total_count);
  return {
    totalCount: Number.isFinite(rawTotal) ? rawTotal : feedback.length,
    feedback,
  };
};

const JSPF_PLAYLIST_EXTENSION = "https://musicbrainz.org/doc/jspf#playlist";

export type ListenbrainzJspfTrackInput = {
  recordingMbid: string;
  title?: string | null;
  artist?: string | null;
  album?: string | null;
  durationMs?: number | null;
};

const createdPlaylistSchema = v.looseObject({
  playlist_mbid: v.optional(v.string()),
});

export function buildListenbrainzJspfPayload({
  title,
  description = null,
  isPublic = false,
  tracks,
}: {
  title: string;
  description?: string | null;
  isPublic?: boolean;
  tracks: readonly ListenbrainzJspfTrackInput[];
}) {
  const jspfTracks = tracks.flatMap((track) => {
    const recordingId = mbid(track.recordingMbid.trim());
    if (!recordingId) return [];
    const duration =
      typeof track.durationMs === "number" &&
      Number.isFinite(track.durationMs) &&
      track.durationMs > 0
        ? Math.round(track.durationMs)
        : undefined;
    return [
      {
        identifier: [`https://musicbrainz.org/recording/${recordingId.toLowerCase()}`],
        ...(track.title && { title: track.title }),
        ...(track.artist && { creator: track.artist }),
        ...(track.album && { album: track.album }),
        ...(duration !== undefined && { duration }),
      },
    ];
  });
  return {
    playlist: {
      title: String(title || "").trim() || "Aurral Playlist",
      ...(description && { annotation: description }),
      extension: {
        [JSPF_PLAYLIST_EXTENSION]: {
          public: isPublic,
        },
      },
      track: jspfTracks,
    },
  };
}

export async function listenbrainzCreatePlaylist({
  token,
  baseUrl = LISTENBRAINZ_API,
  title,
  description = null,
  isPublic = false,
  tracks,
}: {
  token: string;
  baseUrl?: string | null;
  title: string;
  description?: string | null;
  isPublic?: boolean;
  tracks: readonly ListenbrainzJspfTrackInput[];
}) {
  const root = normalizeListenbrainzBaseUrl(baseUrl);
  const payload = buildListenbrainzJspfPayload({ title, description, isPublic, tracks });
  const raw = await listenbrainzWrite(`${root}/1`, "/playlist/create", {
    token,
    data: payload,
  });
  const parsed = readOne(createdPlaylistSchema, raw, {
    service: "ListenBrainz",
    endpoint: "/1/playlist/create",
  });
  const playlistMbid = mbid(parsed.playlist_mbid?.trim());
  if (!playlistMbid) {
    throw new Error("ListenBrainz did not return a valid playlist MBID");
  }
  const normalizedId = playlistMbid.toLowerCase();
  const webRoot =
    root === normalizeListenbrainzBaseUrl(LISTENBRAINZ_API) ? "https://listenbrainz.org" : root;
  return {
    playlistMbid: normalizedId,
    url: `${webRoot}/playlist/${normalizedId}`,
  };
}

export { listenbrainzCache };
