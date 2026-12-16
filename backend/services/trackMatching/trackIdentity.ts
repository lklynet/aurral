// Canonical Aurral track request model.
//
// Wraps the resolved track search context (artistName/trackName/albumName/
// durationMs/MBIDs/aliases) without renaming established fields, and attaches
// the semantic variant profile extracted from the requested title.

import { extractVariants } from "./semanticPolicy.ts";
import type { ReleaseTrack } from "./semanticPolicy.ts";
import { getYear } from "../providers/metadataRanking.ts";
import { cleanText } from "./candidateNormalizer.ts";

type TrackContext = {
  artistName?: unknown;
  artistAliases?: unknown;
  trackName?: unknown;
  titleAliases?: unknown;
  featuredArtists?: unknown;
  albumName?: unknown;
  releaseYear?: unknown;
  trackNumber?: unknown;
  discNumber?: unknown;
  durationMs?: unknown;
  pressingDurationsMs?: unknown;
  artistMbid?: unknown;
  albumMbid?: unknown;
  albumAliases?: unknown;
  releaseGroupMbid?: unknown;
  releaseMbid?: unknown;
  recordingMbid?: unknown;
  trackMbid?: unknown;
  recordingMbidAliases?: unknown;
  albumTrackCount?: unknown;
  albumTrackTitles?: unknown;
  secondaryTypes?: unknown;
};

function cleanTextList(value: unknown) {
  return Array.isArray(value)
    ? value.map((entry) => String(entry ?? "").trim()).filter(Boolean)
    : [];
}

function cleanPositiveInt(value: unknown) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : null;
}

function cleanYear(value: unknown) {
  return getYear(value);
}

export type TrackRequest = ReturnType<typeof buildTrackRequest>;

export type SearchTrackRequest = Partial<
  Omit<TrackRequest, "releaseYear"> & { releaseYear: string | number | null }
>;

export function buildTrackRequest(context: TrackContext = {}) {
  const trackName = cleanText(context.trackName);
  return {
    artistName: cleanText(context.artistName),
    artistAliases: cleanTextList(context.artistAliases),
    trackName,
    titleAliases: cleanTextList(context.titleAliases),
    featuredArtists: cleanTextList(context.featuredArtists),
    albumName: cleanText(context.albumName),
    albumAliases: cleanTextList(context.albumAliases),
    releaseYear: cleanYear(context.releaseYear),
    trackNumber: cleanPositiveInt(context.trackNumber),
    discNumber: cleanPositiveInt(context.discNumber),
    durationMs:
      context.durationMs != null && Number.isFinite(Number(context.durationMs))
        ? Math.max(0, Math.round(Number(context.durationMs)))
        : null,
    pressingDurationsMs: (Array.isArray(context.pressingDurationsMs)
      ? context.pressingDurationsMs
      : []
    )
      .map(cleanPositiveInt)
      .filter(Boolean),
    artistMbid: cleanText(context.artistMbid),
    albumMbid: cleanText(context.albumMbid || context.releaseGroupMbid),
    releaseMbid: cleanText(context.releaseMbid),
    recordingMbid: cleanText(context.recordingMbid || context.trackMbid),
    recordingMbidAliases: cleanTextList(context.recordingMbidAliases),
    variants: extractVariants(trackName),
    albumTrackCount: cleanPositiveInt(context.albumTrackCount),
    albumTrackTitles: cleanTextList(context.albumTrackTitles),
    secondaryTypes: cleanTextList(context.secondaryTypes),
  };
}

const EAST_ASIAN_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export function withRomanizedArtistAlias<T extends SearchTrackRequest>(request: T) {
  const aliases = request.artistAliases;
  if (!aliases?.some((name) => EAST_ASIAN_SCRIPT.test(name))) return request;
  const pair = /^(\p{Script=Latin}+)\s+(\p{Script=Latin}+)$/u.exec(request.artistName || "");
  if (!pair) return request;
  const reversed = pair[2] + " " + pair[1];
  return aliases.includes(reversed)
    ? request
    : { ...request, artistAliases: [...aliases, reversed] };
}

// The request the matcher compares with, the same for an offered candidate
// and a downloaded file, so a file is held to the lengths and names its
// listing was. A file imported with the whole `importedRelease` may sit in a
// folder that names a version the release's own tracks are.
export function recordingRequest(
  request: SearchTrackRequest,
  importedRelease: { tracks?: ReleaseTrack[] | null } | null = null,
) {
  return {
    title: request.trackName,
    titleAliases: request.titleAliases || [],
    artists: request.artistName ? [request.artistName] : [],
    artistAliases: request.artistAliases || [],
    durationMs: request.durationMs,
    pressingDurationsMs: request.pressingDurationsMs,
    recordingMbid: request.recordingMbid,
    recordingMbidAliases: request.recordingMbidAliases,
    albumName: request.albumName,
    albumAliases: request.albumAliases || [],
    trackNumber: request.trackNumber,
    discNumber: request.discNumber,
    albumTrackTitles: request.albumTrackTitles,
    releaseTracks: importedRelease?.tracks || [],
    secondaryTypes: request.secondaryTypes,
  };
}
