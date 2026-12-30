import * as v from "valibot";
import { http, HttpError } from "../../../lib/http.ts";
import { db } from "../../config/db-sqlite.ts";
import type { MusicbrainzRefusalsRow } from "../../db/rows.ts";
import { logger } from "../logger.ts";
import { asAppError } from "../../../lib/errors.ts";
import { APP_NAME, APP_VERSION, MUSICBRAINZ_API } from "../../config/constants.ts";
import { readOne, type LooseIntegrationSchema } from "../integrationData.ts";
import { createOutagePause } from "./outagePause.ts";
import createRateLimiter from "./rateLimiter.ts";

const musicbrainzLimiter = createRateLimiter(1000, { shared: MUSICBRAINZ_API });
const musicbrainzPause = createOutagePause("MusicBrainz");

// MusicBrainz's rules treat a 503 as "slow down", and its Retry-After names one second even
// while it refuses every request. A refusal pauses requests for 30 seconds, doubling up to
// 15 minutes, or longer when Retry-After asks; a success clears it. Searches and ID lookups
// pause separately, because MusicBrainz sheds search load on its own ("search-shed") while
// lookups keep working. The pause is stored so every worker process honours it.
const FIRST_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 15 * 60_000;
type Lane = "search" | "lookup";

const readRefusal = db.prepare<
  [string],
  Pick<MusicbrainzRefusalsRow, "backoff_ms" | "refused_until">
>("SELECT backoff_ms, refused_until FROM musicbrainz_refusals WHERE lane = ?");
const writeRefusal = db.prepare<[string, number, number]>(`
  INSERT INTO musicbrainz_refusals(lane, backoff_ms, refused_until) VALUES (?, ?, ?)
  ON CONFLICT(lane) DO UPDATE SET backoff_ms = excluded.backoff_ms,
    refused_until = excluded.refused_until
`);
const clearRefusal = db.prepare<[string]>(
  "UPDATE musicbrainz_refusals SET backoff_ms = 0, refused_until = 0 WHERE lane = ? AND backoff_ms > 0",
);
const clearAllRefusals = db.prepare("DELETE FROM musicbrainz_refusals");

const laneOf = (params: Record<string, string | number>): Lane =>
  "query" in params ? "search" : "lookup";

function retryAfterMs(headers: Record<string, string> | undefined) {
  const value = headers?.["retry-after"];
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

const REFUSAL_MESSAGES: Record<Lane, string> = {
  search: "MusicBrainz is refusing searches; pausing its searches",
  lookup: "MusicBrainz asked to slow down; pausing its lookups",
};

function refusalDetails(
  wait: number,
  headers: Record<string, string> | undefined,
  request: { path: string; params: Record<string, string | number> } | undefined,
) {
  const query = request
    ? new URLSearchParams(
        Object.entries(request.params).map(([key, value]) => [key, String(value)]),
      ).toString()
    : null;
  return {
    seconds: Math.round(wait / 1000),
    retryAfter: headers?.["retry-after"] ?? null,
    zone: headers?.["x-ratelimit-zone"] ?? null,
    who: headers?.["x-ratelimit-who"] ?? null,
    userAgent: USER_AGENT,
    request: request ? `${request.path}?${query}` : null,
  };
}

export function noteMusicbrainzRefusal(
  headers?: Record<string, string>,
  request?: { path: string; params: Record<string, string | number> },
) {
  const lane = request ? laneOf(request.params) : "lookup";
  const previous = readRefusal.get(lane)?.backoff_ms ?? 0;
  const backoffMs = Math.min(MAX_BACKOFF_MS, previous ? previous * 2 : FIRST_BACKOFF_MS);
  // MusicBrainz names one second even when it refuses every request, so repeated refusals
  // still wait longer each time.
  const wait = Math.min(MAX_BACKOFF_MS, Math.max(retryAfterMs(headers) ?? 0, backoffMs));
  writeRefusal.run(lane, backoffMs, Date.now() + wait);
  logger.warn("api", REFUSAL_MESSAGES[lane], refusalDetails(wait, headers, request));
}

export function musicbrainzRefusingUntil(lane: Lane = "lookup") {
  const until = readRefusal.get(lane)?.refused_until ?? 0;
  return until > Date.now() ? until : null;
}

export function resetMusicbrainzBackoff() {
  clearAllRefusals.run();
}

// Resuming paused services (Settings, tests) clears the refusal too.
const resumeOutage = musicbrainzPause.resume;
musicbrainzPause.resume = () => {
  resumeOutage();
  resetMusicbrainzBackoff();
};

// Returns whether a refusal was on record, so a success only writes when there is one to clear.
function checkRefusal(lane: Lane) {
  const row = readRefusal.get(lane);
  if (!row || row.refused_until <= Date.now()) return (row?.backoff_ms ?? 0) > 0;
  throw new HttpError(
    lane === "search" ? "MusicBrainz is refusing searches" : "MusicBrainz asked to slow down",
    { method: "GET", url: MUSICBRAINZ_API },
    { code: "PAUSED" },
  );
}

export const artistCreditSchema = v.optional(
  v.array(
    v.looseObject({
      name: v.optional(v.string()),
      joinphrase: v.optional(v.string()),
      artist: v.optional(
        v.looseObject({ id: v.optional(v.string()), name: v.optional(v.string()) }),
      ),
    }),
  ),
);

export const releaseGroupSchema = v.looseObject({
  id: v.string(),
  title: v.optional(v.string()),
  "primary-type": v.nullish(v.string()),
  "secondary-types": v.optional(v.array(v.string())),
  "first-release-date": v.optional(v.string()),
  "artist-credit": artistCreditSchema,
});

// MusicBrainz asks each client for a name and a way to reach whoever runs it, so an owner can
// give their own contact ("my-music/1.0 ( you@example.com )").
export function resolveMusicbrainzUserAgent(override = process.env.AURRAL_MUSICBRAINZ_USER_AGENT) {
  const own = String(override || "").trim();
  return own || `${APP_NAME}/${APP_VERSION} ( https://github.com/lklynet/aurral )`;
}

const USER_AGENT = resolveMusicbrainzUserAgent();

const request = (
  path: string,
  params: Record<string, string | number>,
  signal: AbortSignal | undefined,
) => {
  const lane = laneOf(params);
  musicbrainzPause.check();
  return musicbrainzLimiter.schedule(
    async (): Promise<unknown> => {
      signal?.throwIfAborted();
      const refusedBefore = checkRefusal(lane);
      const response = await musicbrainzPause.run(() =>
        http.get(`${MUSICBRAINZ_API}${path}`, {
          query: { fmt: "json", ...params },
          headers: { "User-Agent": USER_AGENT },
          timeoutMs: 8000,
          signal,
        }),
      );
      if (refusedBefore) clearRefusal.run(lane);
      return response.data;
    },
    { signal },
  );
};

export async function musicbrainzGet<Schema extends v.GenericSchema>(
  schema: LooseIntegrationSchema<Schema>,
  path: string,
  params: Record<string, string | number>,
  { signal }: { signal?: AbortSignal } = {},
) {
  const data = await request(path, params, signal).catch((error: unknown) => {
    const response = asAppError(error)?.response;
    if (response?.status === 503) {
      noteMusicbrainzRefusal(response.headers, { path, params });
    }
    throw error;
  });
  return readOne(schema, data, { service: "MusicBrainz", endpoint: path });
}
