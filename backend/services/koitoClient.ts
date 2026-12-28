import * as v from "valibot";
import { http, isTransientNetworkError, waitBeforeRetry } from "../../lib/http.ts";
import { lenient, lenientCount, lenientText } from "./integrationData.ts";
import { asAppError } from "../../lib/errors.ts";
import createRateLimiter from "./apiClients/rateLimiter.ts";
import createCache from "./apiClients/simpleCache.ts";
import { validateExternalUrl } from "./urlValidator.ts";

const KOITO_TIMEOUT_MS = 8000;
const KOITO_MAX_RETRIES = 2;
const KOITO_DEFAULT_LIMIT = 100;

const koitoCache = createCache(300);
const koitoInflightRequests = new Map<string, Promise<unknown>>();

const koitoTopArtistsSchema = v.fallback(
  v.looseObject({
    items: lenient(
      v.array(
        v.fallback(
          v.looseObject({
            item: lenient(
              v.looseObject({
                musicbrainz_id: lenient(v.nullable(v.string())),
                name: lenientText,
                listen_count: lenientCount,
              }),
            ),
          }),
          {},
        ),
      ),
    ),
    has_next_page: lenient(v.boolean()),
  }),
  {},
);

const koitoLimiter = createRateLimiter(250);

export function normalizeKoitoBaseUrl(baseUrl: unknown) {
  const trimmed = String(baseUrl || "")
    .trim()
    .replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    parsed.pathname = parsed.pathname
      .replace(/\/apis\/listenbrainz(?:\/1)?\/?$/i, "")
      .replace(/\/+$/, "");
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return trimmed;
  }
}

export function getKoitoListenBrainzBaseUrl(baseUrl: unknown) {
  const normalized = normalizeKoitoBaseUrl(baseUrl);
  return normalized ? `${normalized}/apis/listenbrainz` : "";
}

type KoitoConnection = {
  userId: number;
  baseUrl: string | null;
  token: string;
  connectionRevision: string | null;
};

const koitoRequest = koitoLimiter.wrap(
  async (
    baseUrl: unknown,
    path: string,
    params: Record<string, string | number>,
    connection?: KoitoConnection,
  ): Promise<unknown> => {
    const normalizedBaseUrl = normalizeKoitoBaseUrl(baseUrl);
    // A user's discovery URL can differ from their scrobble destination.
    const auth =
      connection && normalizeKoitoBaseUrl(connection.baseUrl) === normalizedBaseUrl
        ? connection
        : undefined;
    const scope = auth ? `${auth.userId}:${auth.connectionRevision}` : "public";
    const cacheKey = `koito:${scope}:${normalizedBaseUrl}:${path}:${JSON.stringify(params)}`;
    const cached = koitoCache.get(cacheKey);
    if (cached) return cached;
    const inflight = koitoInflightRequests.get(cacheKey);
    if (inflight) return inflight;

    const requestPromise = (async () => {
      let lastError = null;
      for (let retryCount = 0; retryCount <= KOITO_MAX_RETRIES; retryCount++) {
        try {
          const response = await http.get(`${normalizedBaseUrl}${path}`, {
            query: params,
            ...(auth && { headers: { Authorization: `Token ${auth.token}` } }),
            timeoutMs: KOITO_TIMEOUT_MS,
          });
          koitoCache.set(cacheKey, response.data);
          return response.data;
        } catch (error) {
          lastError = error;
          const status = asAppError(error)?.response?.status;
          const retryable =
            isTransientNetworkError(error) ||
            (status !== undefined && [408, 425, 429, 500, 502, 503, 504].includes(status));
          if (retryCount < KOITO_MAX_RETRIES && retryable) {
            await waitBeforeRetry(retryCount);
            continue;
          }
          break;
        }
      }
      throw lastError;
    })();

    koitoInflightRequests.set(cacheKey, requestPromise);
    try {
      return await requestPromise;
    } finally {
      koitoInflightRequests.delete(cacheKey);
    }
  },
);

export async function fetchKoitoTopArtists(
  baseUrl: unknown,
  limit = 50,
  connection?: KoitoConnection,
  period: "month" | "all_time" = "month",
) {
  const validation = validateExternalUrl(baseUrl);
  if (!validation.valid) {
    throw new Error(validation.error || "Invalid Koito URL");
  }
  const boundedLimit = Math.min(1000, Math.max(1, Number(limit) || 50));
  const artists: NonNullable<v.InferOutput<typeof koitoTopArtistsSchema>["items"]> = [];
  let page = 1;

  while (artists.length < boundedLimit) {
    const data = v.parse(
      koitoTopArtistsSchema,
      await koitoRequest(
        validation.url,
        "/apis/web/v1/top/artists",
        {
          period,
          page,
          limit: Math.min(KOITO_DEFAULT_LIMIT, boundedLimit - artists.length),
        },
        connection,
      ),
    );
    const items = data.items ?? [];
    if (items.length === 0) break;
    artists.push(...items);
    if (data.has_next_page !== true) break;
    page += 1;
  }

  return artists
    .slice(0, boundedLimit)
    .map((entry) => {
      const artist = entry.item ?? {};
      const mbid = String(artist.musicbrainz_id || "").trim();
      if (!mbid) return null;
      return {
        mbid,
        artistName: artist.name ?? "",
        playcount: parseInt(String(artist.listen_count || 0), 10) || 0,
      };
    })
    .filter((artist) => artist !== null);
}
