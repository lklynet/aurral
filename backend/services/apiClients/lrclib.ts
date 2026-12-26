import * as v from "valibot";
import { http } from "../../../lib/http.ts";
import { APP_NAME, APP_VERSION } from "../../config/constants.ts";
import createCache from "./simpleCache.ts";
import { readMany, readOne } from "../integrationData.ts";
import { normalizeTitle } from "../../../lib/trackMatching.ts";

const LRCLIB_API = "https://lrclib.net/api";
export const lrclibCache = createCache<string | null>(24 * 3600, 2000);
const lrclibInflight = new Map<string, Promise<string | null>>();

const lrclibTrackSchema = v.looseObject({
  instrumental: v.optional(v.boolean()),
  plainLyrics: v.nullish(v.string()),
  syncedLyrics: v.nullish(v.string()),
});

const lrclibSearchSchema = v.looseObject({
  ...lrclibTrackSchema.entries,
  trackName: v.nullish(v.string()),
  artistName: v.nullish(v.string()),
  duration: v.nullish(v.number()),
});

const SEARCH_DURATION_GAP_SEC = 5;
const TITLE_CREDIT = /\s*[([](?:feat|ft|featuring|with)\b[^)\]]*[)\]]|\s+(?:feat|ft)\.?\s.*$/gi;
const withoutCredits = (value: string) => value.replace(TITLE_CREDIT, "").trim();

const lyricsOf = (track: v.InferOutput<typeof lrclibTrackSchema> | null) =>
  track?.instrumental ? null : track?.syncedLyrics?.trim() || track?.plainLyrics?.trim() || null;

const request = (path: string, query: Record<string, string | number>, okStatuses: number[]) =>
  http.get(`${LRCLIB_API}${path}`, {
    query,
    headers: { "User-Agent": `${APP_NAME}/${APP_VERSION} (https://github.com/lklynet/aurral)` },
    timeoutMs: 5000,
    okStatus: (status) => okStatuses.includes(status),
  });

// The exact lookup misses songs that LRCLIB credits, titles or times slightly differently.
async function searchLyrics(artist: string, title: string, durationSec?: number | null) {
  if (!durationSec) return null;
  const track = withoutCredits(title);
  const lead = withoutCredits(artist);
  const wantedTitle = normalizeTitle(track);
  const wantedArtist = normalizeTitle(lead);
  if (!wantedTitle || !wantedArtist) return null;
  const response = await request("/search", { track_name: track, artist_name: lead }, [200]);
  const matches = readMany(lrclibSearchSchema, response.data, {
    service: "LRCLIB",
    endpoint: "/search",
  })
    .map((found) => ({ found, gap: Math.abs((found.duration ?? Infinity) - durationSec) }))
    .filter(
      ({ found, gap }) =>
        gap <= SEARCH_DURATION_GAP_SEC &&
        lyricsOf(found) &&
        normalizeTitle(withoutCredits(found.trackName ?? "")) === wantedTitle &&
        ` ${normalizeTitle(found.artistName)} `.includes(` ${wantedArtist} `),
    )
    .sort(
      (left, right) =>
        Number(!left.found.syncedLyrics?.trim()) - Number(!right.found.syncedLyrics?.trim()) ||
        left.gap - right.gap,
    );
  return lyricsOf(matches[0]?.found ?? null);
}

export function lrclibGetLyrics({
  artist,
  title,
  album,
  durationSec,
}: {
  artist: string;
  title: string;
  album?: string | null;
  durationSec?: number | null;
}) {
  const params = {
    artist_name: artist.trim(),
    track_name: title.trim(),
    ...(album?.trim() && { album_name: album.trim() }),
    ...(durationSec && durationSec > 0 && { duration: Math.round(durationSec) }),
  };
  if (!params.artist_name || !params.track_name) return Promise.resolve(null);
  const key = JSON.stringify(params).toLowerCase();
  const cached = lrclibCache.get(key);
  if (cached !== undefined) return Promise.resolve(cached);
  const existing = lrclibInflight.get(key);
  if (existing) return existing;
  const lookup = request("/get", params, [200, 404])
    .then(async (response) => {
      const lyrics =
        response.status === 200
          ? lyricsOf(
              readOne(lrclibTrackSchema, response.data, { service: "LRCLIB", endpoint: "/get" }),
            )
          : await searchLyrics(params.artist_name, params.track_name, durationSec);
      lrclibCache.set(key, lyrics);
      return lyrics;
    })
    .catch(() => null)
    .finally(() => lrclibInflight.delete(key));
  lrclibInflight.set(key, lookup);
  return lookup;
}
