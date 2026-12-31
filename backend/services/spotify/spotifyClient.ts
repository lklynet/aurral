import { createHash } from "node:crypto";
import * as v from "valibot";
import { asAppError } from "../../../lib/errors.ts";
import { lenient, lenientText } from "../integrationData.ts";
import {
  spotifyPlaylistItemSchema,
  type SpotifyPlaylistItem,
} from "../importLists/spotifyTracks.ts";
import { OWN_RENEW_URL, SPOTIFY_API_BASE } from "./spotifyConfig.ts";
import { holdSpotifyRequests, waitForSpotifyTurn } from "./spotifyPace.ts";
import { lookUpSpotifyApp, takeSpotifySignIn } from "./spotifyLogin.ts";
import { spotifyConnectionStore, type SpotifyConnection } from "./spotifyConnectionStore.ts";
import createCache from "../apiClients/simpleCache.ts";
import { runSharedInflight, type InflightRequests } from "../sharedInflight.ts";
import { logger, safeLogDiagnostic } from "../logger.ts";

interface SpotifyError extends Error {
  code?: string;
  statusCode?: number;
  playlistId?: string;
  reportedTotal?: number | null;
  fetchedCount?: number;
}

const spotifyTokenSchema = v.fallback(
  v.looseObject({
    access_token: lenientText,
    accessToken: lenientText,
    refresh_token: lenientText,
    refreshToken: lenientText,
    expires_in: lenient(v.number()),
    expiresIn: lenient(v.number()),
  }),
  {},
);

const spotifyTotalSchema = lenient(v.looseObject({ total: lenient(v.number()) }));

const spotifyPlaylistSummarySchema = v.fallback(
  v.looseObject({
    images: lenient(
      v.array(
        v.fallback(v.looseObject({ url: lenientText, width: lenient(v.nullable(v.number())) }), {}),
      ),
    ),
    id: lenientText,
    name: lenientText,
    snapshot_id: lenientText,
    items: spotifyTotalSchema,
    tracks: spotifyTotalSchema,
  }),
  {},
);

const spotifyPageSchema = <Item extends v.GenericSchema>(item: Item) =>
  lenient(
    v.looseObject({
      items: lenient(v.array(item)),
      next: lenient(v.nullable(v.string())),
      total: lenient(v.number()),
      offset: lenient(v.number()),
    }),
  );

interface SpotifyPageSummary {
  offset: number | null;
  total: number | null;
  itemCount: number;
}

type SpotifySearchParams = Record<string, string | number>;

interface SpotifyRequestOptions {
  searchParams?: SpotifySearchParams;
  url?: string;
  background?: boolean;
}

interface FetchAllPagesOptions {
  searchParams?: SpotifySearchParams;
  playlistId?: string;
  background?: boolean;
  onPage?: (page: SpotifyPageSummary) => void;
}

const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
export const SPOTIFY_AUTH_REQUIRED_CODE = "SPOTIFY_AUTH_REQUIRED";
export const SPOTIFY_RENEW_UNAVAILABLE_CODE = "SPOTIFY_RENEW_UNAVAILABLE";
export const SPOTIFY_RATE_LIMITED_CODE = "SPOTIFY_RATE_LIMITED";
const SPOTIFY_LIKED_SONGS_ID = "liked";
const INVALID_GRANT = "invalid_grant";
// Spotify answers this for a login that another Spotify app created.
const INVALID_CLIENT = "invalid_client";
const playlistTrackCache = createCache<SpotifyPlaylistItem[]>(2 * 60, 200);
const playlistTrackInflight = new Map<string, Promise<SpotifyPlaylistItem[]>>();
const playlistTrackGeneration = new Map<string, number>();
const tokenRefreshInflight: InflightRequests<SpotifyConnection> = new Map();

const getPlaylistTrackGeneration = (userId: number | string | undefined) =>
  playlistTrackGeneration.get(String(userId)) || 0;

const bumpPlaylistTrackGeneration = (userId: number | undefined) => {
  const key = String(userId);
  const generation = getPlaylistTrackGeneration(key) + 1;
  playlistTrackGeneration.set(key, generation);
  return generation;
};

const playlistTrackCacheKey = (userId: number | undefined, playlistId: string) =>
  `${String(userId)}:${getPlaylistTrackGeneration(userId)}:${String(playlistId)}`;

const createAuthRequiredError = (
  message = "Your Spotify connection expired. Connect Spotify again.",
) => {
  const error: SpotifyError = new Error(message);
  error.code = SPOTIFY_AUTH_REQUIRED_CODE;
  error.statusCode = 401;
  return error;
};

const canReadLikedSongs = (userId: number | undefined) =>
  Boolean(spotifyConnectionStore.getConnection(userId)?.scope?.includes("user-library-read"));

const createIncompletePlaylistError = (
  playlistId: string,
  reportedTotal: number | null,
  fetchedCount: number,
) => {
  const message =
    reportedTotal == null
      ? "Spotify did not report a playlist item total"
      : `Spotify returned ${fetchedCount} of ${reportedTotal} playlist items`;
  const error: SpotifyError = new Error(message);
  error.code = "SPOTIFY_INCOMPLETE_PLAYLIST";
  error.statusCode = 502;
  error.playlistId = playlistId;
  error.reportedTotal = reportedTotal;
  error.fetchedCount = fetchedCount;
  return error;
};

const disconnect = (userId: number | undefined, connection: SpotifyConnection, reason: unknown) => {
  if (spotifyConnectionStore.clearConnectionIfMatches(userId, connection)) {
    bumpPlaylistTrackGeneration(userId);
    logger.warn("spotify", "Spotify ended the connection; the user must connect again", {
      userId,
      reason: safeLogDiagnostic(reason),
    });
  }
  return createAuthRequiredError();
};

const requireReconnect = (
  userId: number | undefined,
  connection: SpotifyConnection,
  reason: unknown,
) => {
  if (spotifyConnectionStore.setReconnectRequired(userId, connection, true)) {
    logger.warn("spotify", "Spotify rejected the connection; asking the user to reconnect", {
      userId,
      reason: safeLogDiagnostic(reason),
    });
  }
  return createAuthRequiredError();
};

const refreshFailure = (
  userId: number | undefined,
  connection: SpotifyConnection,
  error: unknown,
) => {
  const failure = asAppError(error);
  if (failure?.code === INVALID_GRANT) return disconnect(userId, connection, error);
  if (failure?.statusCode === 401 || failure?.code === INVALID_CLIENT) {
    return requireReconnect(userId, connection, error);
  }
  return error;
};

const SPOTIFY_TIMEOUT_MS = 15_000;
// The relay that renews the login can take more than a minute to answer.
const SPOTIFY_RENEW_TIMEOUT_MS = 120_000;

const renewUnavailableError = (statusCode: number) => {
  const error: SpotifyError = new Error(
    statusCode === 504
      ? "Spotify took too long to renew the connection. Try again later."
      : "Spotify connections are unavailable right now. Your playlists keep their songs, and Aurral will try again later.",
  );
  error.code = SPOTIFY_RENEW_UNAVAILABLE_CODE;
  error.statusCode = statusCode;
  return error;
};

async function renewFailure(response: Response) {
  if (response.status >= 500) {
    await response.body?.cancel();
    return renewUnavailableError(response.status);
  }
  // The reply can be another site's error page, so only its short reason is kept.
  const body = await response.text().catch(() => "");
  const reason = /"error"\s*:\s*"([a-z_]{1,40})"/.exec(body)?.[1];
  const error: SpotifyError = new Error(
    `Spotify token refresh failed (${response.status}${reason ? `: ${reason}` : ""})`,
  );
  error.statusCode = response.status;
  if (response.status === 400 && (reason === INVALID_GRANT || reason === INVALID_CLIENT)) {
    error.code = reason;
  }
  return error;
}

function requestTokens(fields: Record<string, string>, signal: AbortSignal) {
  if (OWN_RENEW_URL) {
    const url = new URL(OWN_RENEW_URL);
    url.searchParams.set("refresh_token", fields.refresh_token ?? "");
    return fetch(url, { signal });
  }
  return lookUpSpotifyApp(signal).then((app) => {
    if (!app) throw renewUnavailableError(503);
    return fetch(app.url, {
      method: "POST",
      body: new URLSearchParams({
        ...fields,
        client_id: app.clientId,
        ...(fields.code && { redirect_uri: app.redirectUrl }),
      }),
      signal,
    });
  });
}

async function fetchTokens(fields: Record<string, string>, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(SPOTIFY_RENEW_TIMEOUT_MS);
  const response = await requestTokens(
    fields,
    signal ? AbortSignal.any([signal, timeout]) : timeout,
  ).catch((error: unknown) => {
    throw timeout.aborted ? renewUnavailableError(504) : error;
  });
  if (!response.ok) throw await renewFailure(response);
  const payload = v.parse(spotifyTokenSchema, await response.json());
  const accessToken = String(payload.access_token || payload.accessToken || "").trim();
  const refreshToken = String(
    payload.refresh_token || payload.refreshToken || fields.refresh_token || "",
  ).trim();
  const expiresIn = Number(payload.expires_in ?? payload.expiresIn ?? 3600);
  if (!accessToken || !refreshToken) {
    throw new Error("Spotify returned an incomplete login");
  }
  return { accessToken, refreshToken, expiresAt: Date.now() + Math.max(expiresIn, 60) * 1000 };
}

const renewAccessToken = (refreshToken: string, signal: AbortSignal) =>
  fetchTokens({ grant_type: "refresh_token", refresh_token: refreshToken }, signal);

export async function completeSpotifySignIn(userId: number, code: string) {
  const verifier = takeSpotifySignIn(userId);
  if (!verifier) throw new Error("This Spotify sign-in expired. Try connecting again.");
  return fetchTokens({ grant_type: "authorization_code", code, code_verifier: verifier });
}

const refreshConnection = (
  userId: number | undefined,
  refreshToken: string,
  { force = false }: { force?: boolean } = {},
): Promise<SpotifyConnection> =>
  runSharedInflight(tokenRefreshInflight, String(userId), async (signal: AbortSignal) => {
    const latest = spotifyConnectionStore.getConnection(userId);
    if (!force && latest && latest.expiresAt - TOKEN_REFRESH_BUFFER_MS > Date.now()) {
      return latest;
    }
    const renewed = await renewAccessToken(latest?.refreshToken || refreshToken, signal);
    const current = spotifyConnectionStore.getConnection(userId);
    if (!current) throw createAuthRequiredError("Spotify is not connected");
    if (
      current.accessToken !== latest?.accessToken ||
      current.refreshToken !== latest.refreshToken
    ) {
      return current;
    }
    const updated = spotifyConnectionStore.updateTokens(userId, renewed);
    if (!updated) throw createAuthRequiredError("Spotify is not connected");
    return updated;
  });

async function getValidConnection(userId: number | undefined) {
  let connection = spotifyConnectionStore.getConnection(userId);
  if (!connection) {
    throw createAuthRequiredError("Spotify is not connected");
  }
  if (connection.expiresAt - TOKEN_REFRESH_BUFFER_MS > Date.now()) {
    return connection;
  }
  try {
    return await refreshConnection(userId, connection.refreshToken);
  } catch (error) {
    throw refreshFailure(userId, connection, error);
  }
}

const rateLimitedError = () => {
  const error: SpotifyError = new Error("Spotify asked Aurral to slow down. Try again later.");
  error.code = SPOTIFY_RATE_LIMITED_CODE;
  error.statusCode = 429;
  return error;
};

async function sendSpotifyRequest(
  userId: number | undefined,
  url: URL,
  accessToken: string,
  background: boolean | undefined,
) {
  for (let attempt = 1; ; attempt += 1) {
    if (!(await waitForSpotifyTurn(userId, { background }))) throw rateLimitedError();
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(SPOTIFY_TIMEOUT_MS),
    });
    if (response.status !== 429) return response;
    await response.body?.cancel();
    holdSpotifyRequests(userId, Number(response.headers.get("retry-after")) * 1000 || 0);
    if (attempt === 2) throw rateLimitedError();
  }
}

function buildSpotifyRequestUrl(
  path: string | null,
  { searchParams, url: absoluteUrl }: SpotifyRequestOptions,
) {
  const url = absoluteUrl ? new URL(absoluteUrl) : new URL(`${SPOTIFY_API_BASE}${path}`);
  if (!absoluteUrl && searchParams && typeof searchParams === "object") {
    for (const [key, value] of Object.entries(searchParams)) {
      const text = String(value);
      if (text === "") continue;
      url.searchParams.set(key, text);
    }
  }
  return url;
}

async function retrySpotifyOnUnauthorized(
  userId: number | undefined,
  url: URL,
  connection: SpotifyConnection,
  background: boolean | undefined,
) {
  const latest = spotifyConnectionStore.getConnection(userId);
  let nextConnection: SpotifyConnection;
  try {
    nextConnection =
      latest?.accessToken && latest.accessToken !== connection.accessToken
        ? latest
        : await refreshConnection(userId, connection.refreshToken, { force: true });
  } catch (error) {
    throw refreshFailure(userId, connection, error);
  }
  const response = await sendSpotifyRequest(userId, url, nextConnection.accessToken, background);
  return { response, nextConnection };
}

async function spotifyRequest(
  userId: number | undefined,
  path: string | null,
  options: SpotifyRequestOptions = {},
): Promise<unknown> {
  const connection = await getValidConnection(userId);
  const url = buildSpotifyRequestUrl(path, options);
  let response = await sendSpotifyRequest(userId, url, connection.accessToken, options.background);
  let nextConnection = connection;
  if (response.status === 401) {
    ({ response, nextConnection } = await retrySpotifyOnUnauthorized(
      userId,
      url,
      connection,
      options.background,
    ));
  }
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    const error: SpotifyError = new Error(body || `Spotify request failed (${response.status})`);
    error.statusCode = response.status;
    if (response.status === 401) throw requireReconnect(userId, nextConnection, error);
    throw error;
  }
  if (
    nextConnection.reconnectRequired &&
    spotifyConnectionStore.setReconnectRequired(userId, nextConnection, false)
  ) {
    logger.info("spotify", "Spotify accepted the connection again", { userId });
  }
  if (response.status === 204) return null;
  return response.json();
}

function isSpotifyPageIncomplete({
  nextUrl,
  pageItemCount,
  continuations,
  playlistId,
  offset,
  itemsSoFar,
  pageTotal,
  total,
}: {
  nextUrl: string | null;
  pageItemCount: number;
  continuations: Set<string>;
  playlistId?: string;
  offset: number | null;
  itemsSoFar: number;
  pageTotal: number | null;
  total: number | null;
}) {
  if (nextUrl && (pageItemCount === 0 || continuations.has(nextUrl))) return true;
  if (!playlistId) return false;
  if (offset !== null && offset !== itemsSoFar) return true;
  if (pageTotal !== total) return true;
  return Boolean(nextUrl && total !== null && itemsSoFar + pageItemCount >= total);
}

async function fetchSpotifyPage<Item extends v.GenericSchema>(
  userId: number | undefined,
  path: string,
  pageSchema: ReturnType<typeof spotifyPageSchema<Item>>,
  nextUrl: string | null,
  { searchParams, background }: SpotifyRequestOptions,
): Promise<{
  pageItems: v.InferOutput<Item>[];
  offset: number | null;
  pageTotal: number | null;
  nextUrl: string | null;
}> {
  const response: unknown = nextUrl
    ? await spotifyRequest(userId, null, { url: nextUrl, background })
    : await spotifyRequest(userId, path, { searchParams, background });
  const payload = v.parse(pageSchema, response);
  return {
    pageItems: payload?.items ?? [],
    offset: payload?.offset ?? null,
    pageTotal: payload?.total ?? null,
    nextUrl: payload?.next || null,
  };
}

async function fetchAllPages<Item extends v.GenericSchema>(
  userId: number | undefined,
  path: string,
  item: Item,
  { searchParams, playlistId, background, onPage }: FetchAllPagesOptions = {},
) {
  const pageSchema = spotifyPageSchema(item);
  const items: v.InferOutput<Item>[] = [];
  const continuations = new Set<string>();
  let nextUrl: string | null = null;
  let total: number | null = null;
  for (;;) {
    const page: Awaited<ReturnType<typeof fetchSpotifyPage<Item>>> = await fetchSpotifyPage(
      userId,
      path,
      pageSchema,
      nextUrl,
      { searchParams, background },
    );
    if (continuations.size === 0) total = page.pageTotal;
    nextUrl = page.nextUrl;
    if (
      isSpotifyPageIncomplete({
        nextUrl,
        pageItemCount: page.pageItems.length,
        continuations,
        playlistId,
        offset: page.offset,
        itemsSoFar: items.length,
        pageTotal: page.pageTotal,
        total,
      })
    ) {
      throw createIncompletePlaylistError(
        playlistId ?? path,
        total,
        items.length + page.pageItems.length,
      );
    }
    onPage?.({ offset: page.offset, total: page.pageTotal, itemCount: page.pageItems.length });
    for (const entry of page.pageItems) items.push(entry);
    if (!nextUrl) break;
    continuations.add(nextUrl);
  }
  return items;
}

export const spotifyClient = {
  async listPlaylists(userId: number) {
    const playlists = await fetchAllPages(userId, "/me/playlists", spotifyPlaylistSummarySchema, {
      searchParams: { limit: 50 },
    });
    const liked = canReadLikedSongs(userId)
      ? v.parse(
          spotifyPageSchema(v.unknown()),
          await spotifyRequest(userId, "/me/tracks", { searchParams: { limit: 1 } }),
        )
      : null;
    const connection = spotifyConnectionStore.getPublicStatus(userId);
    return {
      user: connection.displayName || "Spotify",
      playlists: [
        {
          id: SPOTIFY_LIKED_SONGS_ID,
          name: "Liked Songs",
          trackCount: liked?.total,
        },
        ...playlists
          .map((playlist) => ({
            id: String(playlist.id || "").trim(),
            name: String(playlist.name || "").trim(),
            trackCount: Number(playlist.items?.total ?? playlist.tracks?.total ?? 0),
          }))
          .filter((playlist) => playlist.id && playlist.name)
          .sort((a, b) => a.name.localeCompare(b.name)),
      ],
    };
  },

  // Changes whenever the playlist's songs do, so a sync can skip reading an unchanged one.
  async getPlaylistVersion(
    userId: number | undefined,
    playlistId: string,
    { background }: { background?: boolean } = {},
  ) {
    if (playlistId !== SPOTIFY_LIKED_SONGS_ID) {
      const playlist = v.parse(
        spotifyPlaylistSummarySchema,
        await spotifyRequest(userId, `/playlists/${encodeURIComponent(playlistId)}`, {
          searchParams: { fields: "snapshot_id" },
          background,
        }),
      );
      return playlist.snapshot_id || null;
    }
    if (!canReadLikedSongs(userId)) return null;
    // Liked Songs has no snapshot. New songs go first, so any change moves the total or this page.
    const page = v.parse(
      spotifyPageSchema(spotifyPlaylistItemSchema),
      await spotifyRequest(userId, "/me/tracks", { searchParams: { limit: 50 }, background }),
    );
    if (page?.total == null || !page.items) return null;
    const newest = page.items.map((item) => [item?.added_at, item?.track?.name]);
    return createHash("sha256")
      .update(JSON.stringify([page.total, newest]))
      .digest("base64url");
  },

  async getPlaylistArtworkUrl(
    userId: number | undefined,
    playlistId: string,
    { background }: { background?: boolean } = {},
  ) {
    if (playlistId === SPOTIFY_LIKED_SONGS_ID) return null;
    const playlist = v.parse(
      spotifyPlaylistSummarySchema,
      await spotifyRequest(userId, `/playlists/${encodeURIComponent(playlistId)}`, {
        searchParams: { fields: "images" },
        background,
      }),
    );
    return (
      [...(playlist.images || [])]
        .sort((left, right) => (right.width || 0) - (left.width || 0))
        .find((image) => image.url)?.url || null
    );
  },

  async listPlaylistTracks(
    userId: number | undefined,
    playlistId: string,
    { forceRefresh = false, background }: { forceRefresh?: boolean; background?: boolean } = {},
  ): Promise<SpotifyPlaylistItem[]> {
    await getValidConnection(userId);
    if (playlistId === SPOTIFY_LIKED_SONGS_ID && !canReadLikedSongs(userId)) {
      throw createAuthRequiredError("Connect Spotify again to import Liked Songs.");
    }
    const generation = getPlaylistTrackGeneration(userId);
    const cacheKey = playlistTrackCacheKey(userId, playlistId);
    if (!forceRefresh) {
      const cached = playlistTrackCache.get(cacheKey);
      if (cached !== undefined) return cached;
      const inflight = playlistTrackInflight.get(cacheKey);
      if (inflight) return inflight;
    }

    const pages: SpotifyPageSummary[] = [];
    const onPage = (page: SpotifyPageSummary) => pages.push(page);
    const request = (
      playlistId === SPOTIFY_LIKED_SONGS_ID
        ? fetchAllPages(userId, "/me/tracks", spotifyPlaylistItemSchema, {
            searchParams: { limit: 50 },
            playlistId,
            background,
            onPage,
          })
        : fetchAllPages(
            userId,
            `/playlists/${encodeURIComponent(playlistId)}/items`,
            spotifyPlaylistItemSchema,
            {
              searchParams: {
                limit: 50,
                additional_types: "episode",
                fields:
                  "items(added_at,item(type,name,duration_ms,artists(name),album(name),external_ids(isrc))),next,total,offset",
              },
              playlistId,
              background,
              onPage,
            },
          )
    ).then((items) => {
      if (getPlaylistTrackGeneration(userId) !== generation) {
        throw createAuthRequiredError();
      }
      const reportedTotal = pages[0]?.total ?? null;
      const pageTotalsDiffer = pages.some((page) => page.total !== reportedTotal);
      if (reportedTotal == null || pageTotalsDiffer || reportedTotal !== items.length) {
        logger.warn("playlist-import", "Spotify playlist response incomplete", {
          playlistId,
          spotifyReportedTotal: reportedTotal,
          fetchedEntryCount: items.length,
          pageCount: pages.length,
          pages,
        });
        throw createIncompletePlaylistError(playlistId, reportedTotal, items.length);
      }
      logger.info("playlist-import", "Spotify playlist fetch completed", {
        playlistId,
        spotifyReportedTotal: reportedTotal,
        fetchedEntryCount: items.length,
        pageCount: pages.length,
      });
      playlistTrackCache.set(cacheKey, items);
      return items;
    });
    playlistTrackInflight.set(cacheKey, request);
    try {
      return await request;
    } finally {
      if (playlistTrackInflight.get(cacheKey) === request) {
        playlistTrackInflight.delete(cacheKey);
      }
    }
  },

  clearPlaylistTrackCache(userId?: number | null) {
    if (userId != null) {
      bumpPlaylistTrackGeneration(userId);
      return;
    }
    playlistTrackCache.flushAll();
    playlistTrackInflight.clear();
  },
};
