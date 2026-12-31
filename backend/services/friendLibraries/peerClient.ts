import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as v from "valibot";
import { db } from "../../config/db-sqlite.ts";
import type { HubLinksRow } from "../../db/rows.ts";
import { authorized, hubLinksEnabled, hubRequest, markLinkBroken, refusalOf } from "../hubLink.ts";
import { logger } from "../logger.ts";
import { trackAudioTransfer } from "../playbackActivity.ts";
import { streamSubsonicAudio } from "../subsonicTranscodeService.ts";
import { assertPublicShareUrl } from "../shareLinks/remote.ts";
import {
  getConnectedFriendLibrary,
  parseFriendMediaPath,
  updateConnectedFriendTunnelUrl,
} from "./friendLibraryStore.ts";

const PEER_FETCH_TIMEOUT_MS = 20_000;
const PEER_STREAM_TIMEOUT_MS = 10 * 60 * 1000;
const TOKEN_REFRESH_SKEW_MS = 60_000;

export class FriendLibraryError extends Error {
  status: 400 | 403 | 404 | 409 | 422 | 502 | 503;

  constructor(message: string, status: FriendLibraryError["status"]) {
    super(message);
    this.status = status;
  }
}

export const outgoingShareSchema = v.object({
  id: v.string(),
  handle: v.string(),
  accountId: v.string(),
  createdAt: v.number(),
  acceptedAt: v.nullable(v.number()),
});

export const incomingShareSchema = v.object({
  id: v.string(),
  handle: v.string(),
  instanceId: v.string(),
  serverName: v.nullable(v.string()),
  tunnelUrl: v.nullable(v.string()),
  connectOnline: v.nullable(v.boolean()),
  createdAt: v.number(),
  acceptedAt: v.nullable(v.number()),
});

const hubFriendLibrariesSchema = v.object({
  outgoing: v.array(outgoingShareSchema),
  incoming: v.array(incomingShareSchema),
  connectActive: v.boolean(),
  connectShareLimit: v.number(),
});

const tokenResponseSchema = v.object({
  grantId: v.string(),
  instanceId: v.string(),
  handle: v.string(),
  tunnelUrl: v.nullable(v.string()),
  token: v.string(),
  expiresAt: v.number(),
});

type CachedPeerToken = {
  linkToken: string;
  token: string;
  tunnelUrl: string;
  expiresAt: number;
};

const tokenCache = new Map<string, CachedPeerToken>();
const tokenRefreshInFlight = new Map<string, Promise<CachedPeerToken | null>>();

export function clearPeerTokenCache(grantId?: string) {
  if (grantId) {
    tokenCache.delete(grantId);
    const prefix = `${grantId}:`;
    for (const key of tokenRefreshInFlight.keys()) {
      if (key.startsWith(prefix)) tokenRefreshInFlight.delete(key);
    }
  } else {
    tokenCache.clear();
    tokenRefreshInFlight.clear();
  }
}

const findAdminLinkStmt = db.prepare<[], HubLinksRow>(`
  SELECT link.*
  FROM hub_links AS link
  JOIN users AS u ON u.id = link.user_id
  WHERE u.role = 'admin'
    AND u.status = 'active'
    AND link.linked_at IS NOT NULL
    AND link.broken = 0
  ORDER BY link.linked_at ASC, u.id ASC
  LIMIT 1
`);

export function resolveFriendHubLink(): HubLinksRow | null {
  if (!hubLinksEnabled()) return null;
  return findAdminLinkStmt.get() ?? null;
}

export async function callFriendHub(
  link: HubLinksRow,
  method: string,
  path: string,
  body?: unknown,
) {
  const response = await hubRequest(link.origin, path, authorized(link, method, body)).catch(
    () => null,
  );
  if (!response) throw new FriendLibraryError("Couldn't reach aurral.org. Try again.", 502);
  if (response.ok) return response;
  const refusal = await refusalOf(response);
  if (refusal === "link_revoked") {
    markLinkBroken(link.user_id);
    throw new FriendLibraryError("Your aurral.org link stopped working. Relink in Profile.", 409);
  }
  if (refusal === "no_account") {
    throw new FriendLibraryError("No one on aurral.org has that handle.", 404);
  }
  if (refusal === "self") {
    throw new FriendLibraryError("You can't share your library with yourself.", 422);
  }
  if (refusal === "not_friends") {
    throw new FriendLibraryError("You need to be mutual friends on aurral.org first.", 403);
  }
  if (refusal === "connect_limit_reached") {
    throw new FriendLibraryError(
      "Aurral Connect servers can share their library with up to 5 friends.",
      403,
    );
  }
  if (refusal === "not_found") {
    throw new FriendLibraryError("That library share no longer exists.", 404);
  }
  if (refusal === "not_accepted") {
    throw new FriendLibraryError("Accept this friend's library share first.", 403);
  }
  if (refusal === "signing_unconfigured") {
    throw new FriendLibraryError("aurral.org token signing is currently unavailable.", 503);
  }
  throw new FriendLibraryError("Couldn't reach aurral.org. Try again.", 502);
}

export async function fetchHubFriendLibraries(link: HubLinksRow) {
  const response = await callFriendHub(link, "GET", "/v1/friend-libraries");
  const parsed = v.safeParse(hubFriendLibrariesSchema, await response.json().catch(() => null));
  if (!parsed.success) {
    throw new FriendLibraryError(
      "Received an invalid friend library response from aurral.org.",
      502,
    );
  }
  return parsed.output;
}

function isActiveFriendHubLink(link: HubLinksRow) {
  const active = resolveFriendHubLink();
  return Boolean(active && active.user_id === link.user_id && active.token === link.token);
}

function getFreshPeerToken(grantId: string, linkToken: string, forceRefresh: boolean) {
  if (forceRefresh) return null;
  const cached = tokenCache.get(grantId);
  if (!cached || cached.linkToken !== linkToken) return null;
  return cached.expiresAt - TOKEN_REFRESH_SKEW_MS > Date.now() ? cached : null;
}

export async function getPeerAccess(
  grantId: string,
  {
    forceRefresh = false,
    link: expectedLink,
  }: { forceRefresh?: boolean; userId?: number; link?: HubLinksRow } = {},
): Promise<CachedPeerToken | null> {
  const link = expectedLink ?? resolveFriendHubLink();
  if (!link || !isActiveFriendHubLink(link)) return null;

  const cached = getFreshPeerToken(grantId, link.token, forceRefresh);
  if (cached) return cached;

  const refreshKey = `${grantId}:${link.token}`;
  const inFlight = tokenRefreshInFlight.get(refreshKey);
  if (inFlight) return inFlight;

  const request = (async (): Promise<CachedPeerToken | null> => {
    const response = await callFriendHub(
      link,
      "POST",
      `/v1/friend-libraries/${grantId}/token`,
    ).catch(() => null);
    if (!response) return null;
    const parsed = v.safeParse(tokenResponseSchema, await response.json().catch(() => null));
    if (!parsed.success || !isActiveFriendHubLink(link)) return null;

    const tunnelUrl =
      parsed.output.tunnelUrl || getConnectedFriendLibrary(grantId)?.tunnel_url || null;
    if (!tunnelUrl) return null;

    const normalizedUrl = tunnelUrl.replace(/\/+$/, "");
    updateConnectedFriendTunnelUrl(grantId, normalizedUrl);
    const entry: CachedPeerToken = {
      linkToken: link.token,
      token: parsed.output.token,
      tunnelUrl: normalizedUrl,
      expiresAt: parsed.output.expiresAt,
    };
    tokenCache.set(grantId, entry);
    return entry;
  })().finally(() => {
    if (tokenRefreshInFlight.get(refreshKey) === request) {
      tokenRefreshInFlight.delete(refreshKey);
    }
  });
  tokenRefreshInFlight.set(refreshKey, request);
  return request;
}

const RETRYABLE_PEER_STATUSES = new Set([401, 502, 503]);

export async function fetchPeer(
  grantId: string,
  peerPath: string,
  options: {
    headers?: Record<string, string>;
    method?: "GET" | "HEAD";
    timeoutMs?: number;
    retryOnFailure?: boolean;
    signal?: AbortSignal;
    userId?: number;
    link?: HubLinksRow;
  } = {},
): Promise<Response | null> {
  const headers = options.headers ?? {};
  const method = options.method ?? "GET";
  const timeoutMs = options.timeoutMs ?? PEER_FETCH_TIMEOUT_MS;
  const retryOnFailure = options.retryOnFailure ?? true;
  const attempt = async (forceRefresh: boolean) => {
    const access = await getPeerAccess(grantId, {
      forceRefresh,
      userId: options.userId,
      link: options.link,
    });
    if (!access) return null;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = options.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;
    try {
      await assertPublicShareUrl(access.tunnelUrl);
      return await fetch(`${access.tunnelUrl}${peerPath}`, {
        method,
        headers: { ...headers, Authorization: `Bearer ${access.token}` },
        redirect: "manual",
        signal: combinedSignal,
      });
    } catch {
      return null;
    }
  };

  const first = await attempt(false);
  if (first && !RETRYABLE_PEER_STATUSES.has(first.status)) return first;
  if (!retryOnFailure && first?.status !== 401) return first;
  tokenCache.delete(grantId);
  return attempt(true);
}

const FORWARDED_RESPONSE_HEADERS = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "x-aurral-loudness",
];

type StreamOptions = Parameters<typeof streamSubsonicAudio>[3];

function buildPeerStreamPath(
  parsed: NonNullable<ReturnType<typeof parseFriendMediaPath>>,
  options: StreamOptions,
) {
  const params = new URLSearchParams();
  if (options.format) params.set("format", options.format);
  if (options.maxBitRate) params.set("maxBitRate", String(options.maxBitRate));
  if (options.timeOffset) params.set("timeOffset", String(options.timeOffset));
  const query = params.toString();
  return `/share/library/stream/${parsed.remoteAlbumId}/${parsed.remoteTrackId}${query ? `?${query}` : ""}`;
}

function forwardPeerResponseHeaders(upstream: Response, res: ServerResponse) {
  res.statusCode = upstream.status;
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) res.setHeader(name, value);
  }
}

export async function streamLibraryAudioPath(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  options: StreamOptions,
): Promise<boolean> {
  const parsed = parseFriendMediaPath(filePath);
  if (!parsed) return streamSubsonicAudio(req, res, filePath, options);

  const headers: Record<string, string> = {};
  if (typeof req.headers.range === "string" && req.headers.range) {
    headers.Range = req.headers.range;
  }

  const controller = new AbortController();
  const onClose = () => controller.abort();
  res.once("close", onClose);

  try {
    const upstream = await fetchPeer(parsed.grantId, buildPeerStreamPath(parsed, options), {
      method: req.method === "HEAD" ? "HEAD" : "GET",
      headers,
      timeoutMs: PEER_STREAM_TIMEOUT_MS,
      signal: controller.signal,
    });
    if (!upstream || (!upstream.ok && upstream.status !== 206 && upstream.status !== 416)) {
      return false;
    }

    forwardPeerResponseHeaders(upstream, res);
    if (req.method === "HEAD" || upstream.status === 416 || !upstream.body) {
      res.end();
      return true;
    }

    trackAudioTransfer(res);
    await pipeline(Readable.from(upstream.body), res).catch((error: unknown) => {
      if (!controller.signal.aborted && !res.destroyed) {
        logger.info("friends", "Friend audio stream stopped early", {
          grantId: parsed.grantId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
    return true;
  } finally {
    res.off("close", onClose);
  }
}

export async function fetchFriendAlbumArtwork(
  grantId: string,
  remoteAlbumId: number,
  width = 0,
): Promise<{ buffer: Uint8Array; contentType: string } | null> {
  const query = width > 0 ? `?w=${Math.round(width)}` : "";
  const response = await fetchPeer(grantId, `/share/library/artwork/${remoteAlbumId}${query}`, {
    timeoutMs: 8_000,
    retryOnFailure: false,
  });
  if (!response?.ok) return null;
  const contentType = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
  if (!contentType.startsWith("image/")) return null;
  const buffer = new Uint8Array(await response.arrayBuffer());
  if (buffer.byteLength === 0) return null;
  return { buffer, contentType };
}
