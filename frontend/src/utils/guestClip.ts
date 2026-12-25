import * as v from "valibot";
import { CATALOG_PREVIEW_PREFIX } from "../../../lib/deezerPreview.ts";
import {
  ITUNES_SEARCH_URL,
  itunesSongSchema,
  selectItunesTrackPreview,
} from "../../../lib/itunesPreview.ts";
import { listOf } from "../../../lib/storedSchemas.ts";
import { queryClient } from "../queryClient.ts";

const searchSchema = v.object({ results: listOf(itunesSongSchema) });

async function searchItunes(src: string) {
  const params = new URLSearchParams(src.slice(CATALOG_PREVIEW_PREFIX.length));
  const artistName = params.get("artist") ?? "";
  const trackName = params.get("track") ?? "";
  // Apple redirects iPhones to the Music app when the search also names a media type.
  const query = new URLSearchParams({
    term: `${artistName} ${trackName}`,
    entity: "song",
    limit: "10",
  });
  const response = await fetch(`${ITUNES_SEARCH_URL}?${query}`, {
    credentials: "omit",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) throw new Error(`iTunes returned ${response.status}`);
  const { results } = v.parse(searchSchema, await response.json());
  const match = selectItunesTrackPreview(results, {
    artistName,
    trackName,
    albumTitle: params.get("album"),
    durationMs: Number(params.get("durationMs")),
  });
  return match?.previewUrl ?? null;
}

// Apple limits searches by address, so each guest's browser asks instead of the shared Worker.
export function findGuestClip(src: string) {
  return queryClient
    .fetchQuery({
      queryKey: ["guestClip", src],
      queryFn: () => searchItunes(src),
      staleTime: Infinity,
      networkMode: "always",
    })
    .catch(() => null);
}
