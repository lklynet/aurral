import * as v from "valibot";
import { deezerTrackSchema, selectDeezerClip } from "../lib/deezerClip.ts";
import { isRecord } from "../lib/isRecord.ts";
import { listOf } from "../lib/storedSchemas.ts";

const resultsSchema = v.object({ data: listOf(deezerTrackSchema) });

export const previewQuotaExceeded = (response: unknown) =>
  isRecord(response) && isRecord(response.error) && response.error.code === 4;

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

// Browsers search iTunes themselves. Deezer doesn't let web pages read its results.
export function previewSearch(params: URLSearchParams) {
  const target = previewTarget(params);
  if (!target) return null;
  const query = new URLSearchParams({
    q: target.artistName + " " + target.trackName,
    limit: "10",
  });
  return {
    url: "https://api.deezer.com/search/track?" + query,
    match(response: unknown) {
      const results = v.safeParse(resultsSchema, response);
      return results.success ? selectDeezerClip(results.output.data, target) : null;
    },
  };
}
