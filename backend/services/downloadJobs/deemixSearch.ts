// Deemix search-query construction.
//
// Deezer metadata is structured; identity scoring happens in the shared
// trackMatching engine, so this module only owns how Aurral asks Deezer for
// candidates.

import { isVariousArtistsCredit } from "../../../lib/artistCredit.ts";
import { normalizeReleaseText } from "../providers/metadataRanking.ts";
import { albumMatchText, titleMatchText } from "../trackMatching/nativeMatcher.ts";
import { stripReleaseTypeSuffix, trackSearchArtist } from "./trackSearchQueries.ts";
import { coreAlbumTitle } from "../trackMatching/titleText.ts";

function quote(value: string | null | undefined) {
  return String(value || "")
    .replace(/"/g, " ")
    .trim();
}

function uniqueQueries(queries: string[]) {
  const seen = new Set();
  return queries.filter((query) => {
    const key = normalizeReleaseText(query);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const albumKey = (title: string | null | undefined) =>
  albumMatchText(title) || titleMatchText(coreAlbumTitle(title));

export function isSameCoreAlbum(left: string | null | undefined, right: string | null | undefined) {
  const key = albumKey(left);
  return Boolean(key) && key === albumKey(right);
}

interface DeemixAlbumContext {
  albumName?: string | null;
  artistName?: string | null;
  compilation?: boolean;
}

export function buildDeemixAlbumSearchQueries(context: DeemixAlbumContext) {
  const albumName = stripReleaseTypeSuffix(context.albumName);
  const coreAlbum = coreAlbumTitle(albumName);
  const artistName = context.compilation ? "" : String(context.artistName || "").trim();
  if (!albumName) return [];
  return uniqueQueries(
    artistName
      ? [`artist:"${quote(artistName)}" album:"${quote(albumName)}"`, `${artistName} ${albumName}`]
      : [`album:"${quote(coreAlbum)}"`, coreAlbum],
  );
}

interface DeemixTrackContext {
  trackName?: string | null;
  title?: string | null;
  artistName?: string | null;
  artist?: string | null;
  artistAliases?: string[] | null;
}

export function buildDeemixSearchQueries(context: DeemixTrackContext) {
  const trackName = String(context.trackName || context.title || "").trim();
  const artistName = trackSearchArtist({
    artistName: context.artistName || context.artist,
    artistAliases: context.artistAliases,
  });
  if (!trackName) return [];
  const queries = [];
  if (artistName) {
    // Deezer's advanced search syntax keeps the first pass tight.
    queries.push(`artist:"${quote(artistName)}" track:"${quote(trackName)}"`);
    queries.push(`${artistName} ${trackName}`);
    for (const rawAlias of context.artistAliases ?? []) {
      const alias = String(rawAlias || "").trim();
      if (!alias || isVariousArtistsCredit(alias)) continue;
      if (alias.toLowerCase() === artistName.toLowerCase()) continue;
      queries.push(`artist:"${quote(alias)}" track:"${quote(trackName)}"`);
    }
    queries.push(`track:"${quote(trackName)}"`);
  } else {
    queries.push(trackName);
  }
  return uniqueQueries(queries);
}
