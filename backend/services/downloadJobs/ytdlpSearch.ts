// yt-dlp search queries. Channel and title evidence lives in
// trackMatching/youtubeEvidence.ts.

import { trackSearchArtist } from "./trackSearchQueries.ts";

// "Artist Title" and "Artist Title official audio" find most uploads. A
// compilation track is searched by its own artist. YouTube returns nothing
// for some logged-out searches in that order, so "Title Artist" is kept as
// the fallback for when the others find nothing.
type YtdlpSearchContext = {
  trackName?: string | null;
  title?: string | null;
  artistName?: string | null;
  artist?: string | null;
  artistAliases?: string[] | null;
};

const readNonEmpty = (...values: (string | null | undefined)[]) => {
  for (const value of values) {
    const trimmed = String(value || "").trim();
    if (trimmed) return trimmed;
  }
  return "";
};

export function buildYtdlpSearchQueries(context: YtdlpSearchContext | undefined) {
  const trackName = readNonEmpty(context?.trackName, context?.title);
  const credited = readNonEmpty(context?.artistName, context?.artist);
  const artistName = trackSearchArtist({
    artistName: credited,
    artistAliases: context?.artistAliases,
  });
  if (!trackName) return { queries: [], fallbackQuery: null };
  const queries = artistName
    ? [`${artistName} ${trackName}`, `${artistName} ${trackName} official audio`]
    : [trackName];
  return { queries, fallbackQuery: artistName ? `${trackName} ${artistName}` : null };
}
