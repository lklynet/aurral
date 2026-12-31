import * as v from "valibot";
import { http } from "../../../lib/http.ts";
import { asAppError } from "../../../lib/errors.ts";
import { APP_NAME, APP_VERSION, MUSICBRAINZ_API } from "../../config/constants.ts";
import { readOne, type LooseIntegrationSchema } from "../integrationData.ts";
import { createOutagePause } from "./outagePause.ts";
import createRateLimiter from "./rateLimiter.ts";

const MUSICBRAINZ_BUSY_BACKOFF_MS = 2000;
const musicbrainzLimiter = createRateLimiter(1000, { shared: MUSICBRAINZ_API });
// MusicBrainz sheds searches under load while it still answers lookups by ID.
const lookupPause = createOutagePause("MusicBrainz", { busyIsOutage: true });
const searchPause = createOutagePause("MusicBrainz search", { busyIsOutage: true });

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

const USER_AGENT = `${APP_NAME}/${APP_VERSION} ( https://github.com/lklynet/aurral )`;

const request = (
  path: string,
  params: Record<string, string | number>,
  signal: AbortSignal | undefined,
) => {
  const pause = "query" in params ? searchPause : lookupPause;
  pause.check();
  return musicbrainzLimiter.schedule(
    async (): Promise<unknown> => {
      signal?.throwIfAborted();
      const response = await pause.run(() =>
        http.get(`${MUSICBRAINZ_API}${path}`, {
          query: { fmt: "json", ...params },
          headers: { "User-Agent": USER_AGENT },
          timeoutMs: 8000,
          signal,
        }),
      );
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
    if (asAppError(error)?.response?.status !== 503) throw error;
    musicbrainzLimiter.pauseFor(MUSICBRAINZ_BUSY_BACKOFF_MS);
    return request(path, params, signal);
  });
  return readOne(schema, data, { service: "MusicBrainz", endpoint: path });
}
