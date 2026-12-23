import * as v from "valibot";
import { deezerTrackSchema, selectDeezerClip } from "../lib/deezerClip.ts";
import { isRecord } from "../lib/isRecord.ts";
import {
  ITUNES_SEARCH_URL,
  itunesSongSchema,
  selectItunesTrackPreview,
} from "../lib/itunesPreview.ts";

function songs<Schema extends v.GenericSchema>(
  response: unknown,
  field: string,
  schema: Schema,
): v.InferOutput<Schema>[] {
  if (!isRecord(response) || !Array.isArray(response[field])) return [];
  return response[field].flatMap((song) => {
    const parsed = v.safeParse(schema, song);
    return parsed.success ? [parsed.output] : [];
  });
}

function previewTarget(params: URLSearchParams) {
  const artistName = params.get("artist")?.trim();
  const trackName = params.get("track")?.trim();
  const albumTitle = params.get("album")?.trim();
  const durationMs = Number(params.get("durationMs"));
  if (!artistName || !trackName || artistName.length > 500 || trackName.length > 500) return null;
  if (albumTitle && albumTitle.length > 500) return null;
  if (!Number.isSafeInteger(durationMs) || durationMs < 0) return null;
  return { artistName, trackName, albumTitle, durationMs };
}

export function previewSearch(params: URLSearchParams) {
  const target = previewTarget(params);
  if (!target) return null;
  const { artistName, trackName } = target;
  const provider = params.get("provider");
  if (provider === "deezer") {
    const query = new URLSearchParams({ q: artistName + " " + trackName, limit: "10" });
    return {
      provider,
      url: "https://api.deezer.com/search/track?" + query,
      quotaExceeded: (response: unknown) =>
        isRecord(response) && isRecord(response.error) && response.error.code === 4,
      match: (response: unknown) =>
        selectDeezerClip(songs(response, "data", deezerTrackSchema), target),
    };
  }
  if (provider !== null) return null;
  const query = new URLSearchParams({
    term: artistName + " " + trackName,
    media: "music",
    entity: "song",
    limit: "10",
  });
  return {
    provider: "itunes",
    url: ITUNES_SEARCH_URL + "?" + query,
    match(response: unknown) {
      const clip = selectItunesTrackPreview(
        songs(response, "results", itunesSongSchema),
        target,
      )?.previewUrl;
      return clip ? new URL(clip).href : null;
    },
  };
}
