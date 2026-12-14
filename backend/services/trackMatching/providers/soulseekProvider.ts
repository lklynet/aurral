// Soulseek provider adapter.
//
// Gathers the release-folder evidence only Soulseek can provide (directory
// artist/album/year, tracklist fingerprint, track counts) and turns raw
// slskd search hits into canonical CandidateTracks enriched with that
// context. Identity decisions are made by the shared trackMatching engine;
// this module only produces evidence and candidates.

import {
  normalizeCandidate,
  getFileBaseName,
  getFileExtension,
  type CandidateTrack,
  type RawCandidate,
} from "../candidateNormalizer.ts";
import type { SearchTrackRequest } from "../trackIdentity.ts";
import { getNormalizedText } from "../../providers/metadataRanking.ts";
import { groupSoulseekSearchResults } from "../../downloadJobs/trackSearchQueries.ts";
import { isVariousArtistsCredit } from "../../../../lib/artistCredit.ts";

type SlskdFile = RawCandidate & { file?: string | null; size?: unknown };

type SoulseekGroup = {
  user: string;
  directoryPath: string;
  parts: string[];
  audioFiles: SlskdFile[];
};

type SoulseekOptions = { isUserBlacklisted?: (user: string) => boolean };

const AUDIO_EXTENSIONS = new Set([
  ".flac",
  ".mp3",
  ".m4a",
  ".ogg",
  ".wav",
  ".aac",
  ".opus",
  ".alac",
  ".ape",
  ".wma",
]);

function isSoulseekAudioFile(filePath: string) {
  return AUDIO_EXTENSIONS.has(getFileExtension(filePath));
}

function readComparableAlbumName(request: SearchTrackRequest) {
  return String(request.albumName || "")
    .replace(/\s+(?:-|–|—)\s+(?:single|ep|album)\s*$/i, "")
    .replace(/\s+[[(](?:single|ep|album)[)\]]\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

// A self-titled single ("Song - Single"): the folder proves nothing except
// the artist, so a folder that does not name the requested artist is a
// different artist's same-titled single.
function isAmbiguousTitleAlbumContext(request: SearchTrackRequest) {
  const albumName = String(request.albumName || "");
  const hasSingleSuffix =
    /\s+(?:-|–|—)\s+(?:single|ep)\s*$/i.test(albumName) ||
    /\s+[[(](?:single|ep)[)\]]\s*$/i.test(albumName);
  const albumKey = getNormalizedText(readComparableAlbumName(request));
  const trackKey = getNormalizedText(request.trackName);
  return hasSingleSuffix && Boolean(albumKey) && Boolean(trackKey) && albumKey === trackKey;
}

function extractYears(value: string | null | undefined) {
  return [...String(value || "").matchAll(/\b(19\d{2}|20\d{2})\b/g)].map((match) => match[1]);
}

function artistNames(request: SearchTrackRequest) {
  return [request.artistName, ...(request.artistAliases || [])]
    .map((entry) => String(entry || "").trim())
    .filter((name) => name && !isVariousArtistsCredit(name));
}

function pathContainsLabel(text: string | null | undefined, target: string | null | undefined) {
  const label = getNormalizedText(target);
  if (!label) return false;
  return String(text || "")
    .split(/[\\/]+/)
    .some((segment) => {
      const normalized = getNormalizedText(segment);
      return normalized === label || normalized.includes(label);
    });
}

function bestArtistScore(request: SearchTrackRequest, text: string) {
  return artistNames(request).reduce(
    (best, entry) => Math.max(best, pathContainsLabel(text, entry) ? 100 : 0),
    0,
  );
}

function comparableTrackTitle(fileName: string, request: SearchTrackRequest) {
  const parsed = parseFilenameArtistTitle(fileName, request);
  const title = parsed?.title || String(fileName || "");
  return getNormalizedText(
    title.replace(/\s*[[(]?(?:flac|mp3|m4a|aac|alac|wav|ogg|opus)[)\]]?\s*$/i, ""),
  );
}

function tracklistScoreForRatio(ratio: number) {
  if (ratio >= 0.85) return 40;
  if (ratio >= 0.65) return 28;
  if (ratio >= 0.45) return 14;
  if (ratio >= 0.25) return 4;
  return 0;
}

function findUnusedNormalizedTitleIndex(
  fileNames: string[],
  normalizedTitle: string,
  usedFiles: Set<number>,
) {
  for (let index = 0; index < fileNames.length; index += 1) {
    if (!usedFiles.has(index) && fileNames[index] === normalizedTitle) return index;
  }
  return -1;
}

function scoreTracklistMatch(audioFiles: SlskdFile[], request: SearchTrackRequest) {
  const titles = Array.isArray(request.albumTrackTitles) ? request.albumTrackTitles : [];
  if (titles.length === 0) return { score: 0, matchedCount: 0, ratio: 0 };
  const fileNames = audioFiles.map((item) =>
    comparableTrackTitle(getFileBaseName(String(item.file || "")), request),
  );
  if (fileNames.length === 0) return { score: 0, matchedCount: 0, ratio: 0 };
  const usedFiles = new Set<number>();
  let matchedCount = 0;
  for (const title of titles) {
    const bestIndex = findUnusedNormalizedTitleIndex(
      fileNames,
      getNormalizedText(title),
      usedFiles,
    );
    if (bestIndex >= 0) {
      matchedCount += 1;
      usedFiles.add(bestIndex);
    }
  }
  const ratio = matchedCount / titles.length;
  return { score: tracklistScoreForRatio(ratio), matchedCount, ratio };
}

function hasAcceptableTrackCountDelta(
  expectedCount: number,
  actualCount: number,
  folder: ReturnType<typeof buildFolderEvidence>,
) {
  if (!Number.isFinite(expectedCount) || expectedCount <= 0 || actualCount <= 0) return true;
  const diff = Math.abs(actualCount - expectedCount);
  if (diff > 5) return false;
  return !(diff > 3 && folder.albumScore < 35 && folder.tracklistScore < 14);
}

function hasWeakAlbumFolderSignals(
  folder: ReturnType<typeof buildFolderEvidence>,
  expectedTitles: number,
) {
  if (folder.albumScore < 18 && folder.tracklistScore < 14) {
    if (folder.trackCountScore < 18 || folder.artistScore < 45) return true;
  }
  if (
    expectedTitles >= 4 &&
    folder.tracklistScore < 4 &&
    folder.albumScore < 35 &&
    folder.trackCountScore < 18
  ) {
    return true;
  }
  return folder.artistScore < 35 && folder.albumScore < 50 && folder.tracklistScore < 14;
}

// Release-context plausibility: is this folder plausibly a copy of the
// requested release at all? This is acquisition context, not identity —
// identity is decided by the shared engine per file.
export function isReleaseFolderPlausible(
  group: SoulseekGroup,
  request: SearchTrackRequest,
  folder: ReturnType<typeof buildFolderEvidence>,
) {
  if (!readComparableAlbumName(request)) return true;
  const expectedCount = Number(request.albumTrackCount);
  const actualCount = group.audioFiles.length || 0;
  const expectedTitles = Array.isArray(request.albumTrackTitles)
    ? request.albumTrackTitles.length
    : 0;
  if (!hasAcceptableTrackCountDelta(expectedCount, actualCount, folder)) return false;
  return !hasWeakAlbumFolderSignals(folder, expectedTitles);
}

function scoreFolderTrackCount(actualCount: number, expectedCount: number) {
  if (!Number.isFinite(expectedCount) || expectedCount <= 0) return 0;
  const diff = Math.abs(actualCount - expectedCount);
  if (diff === 0) return 30;
  if (diff === 1) return 18;
  if (diff === 2) return 6;
  return 0;
}

function buildFolderEvidence(
  group: SoulseekGroup,
  request: SearchTrackRequest,
  options: SoulseekOptions = {},
) {
  const directoryText = String(group.directoryPath || "");
  const albumName = readComparableAlbumName(request);
  const artistScore = bestArtistScore(request, directoryText);
  const albumScore = albumName && pathContainsLabel(directoryText, albumName) ? 100 : 0;
  const years = extractYears(directoryText);
  const expectedYear = request.releaseYear ? String(request.releaseYear) : null;
  const audioFiles = group.audioFiles;
  const trackCountScore = scoreFolderTrackCount(audioFiles.length, Number(request.albumTrackCount));
  const tracklist = scoreTracklistMatch(audioFiles, request);
  return {
    directoryPath: directoryText,
    artistScore,
    albumScore,
    years,
    yearMatched: expectedYear ? years.includes(expectedYear) : false,
    yearConflicting: expectedYear ? years.length > 0 && !years.includes(expectedYear) : false,
    trackCountScore,
    tracklistScore: tracklist.score,
    tracklistMatchedCount: tracklist.matchedCount,
    tracklistRatio: tracklist.ratio,
    user: group.user,
    blacklisted:
      typeof options.isUserBlacklisted === "function"
        ? options.isUserBlacklisted(group.user)
        : false,
    plausible: true,
  };
}

function splitArtistTitlePair(text: string | null | undefined) {
  const segments = String(text || "")
    .split(/\s+(?:-|–|—)\s+/)
    .map((segment) => segment.trim())
    .filter(Boolean);
  const [artist, ...rest] = segments;
  if (!artist || !rest.length) return null;
  return { artist, title: rest.join(" - ") };
}

const isNumericSegment = (name: string | null | undefined) =>
  /^\d{1,3}$/.test(String(name || "").trim());

function extractLeadingTrackPrefix(raw: string) {
  const leading = /^(\d{1,3})(?:\s*[-._)\]]|\s+-\s+)\s*/.exec(raw);
  return {
    leadingTrackNumber: leading ? Number(leading[1]) : null,
    withoutNumber: leading ? raw.slice(leading[0].length).trim() : raw,
  };
}

// Scene names write "artist_name-track_title": "_" separates words and a
// bare "-" separates the fields. Only a known artist is read this way.
function parseSceneFilename(baseName: string | null | undefined, request: SearchTrackRequest) {
  const raw = String(baseName || "").trim();
  const { leadingTrackNumber, withoutNumber } = extractLeadingTrackPrefix(raw);
  if (/\s/u.test(withoutNumber) || !withoutNumber.includes("_")) return null;
  const normalizedKnown = artistNames(request).map((name) => getNormalizedText(name));
  const fields = withoutNumber.split("-");
  for (let end = 1; end < fields.length; end += 1) {
    const artist = fields.slice(0, end).join("-").replace(/_/gu, " ").trim();
    const title = fields.slice(end).join("-").replace(/_/gu, " ").trim();
    if (title && normalizedKnown.includes(getNormalizedText(artist)))
      return { artist, title, matched: true, trackNumber: leadingTrackNumber };
  }
  return null;
}

function parseFilenameArtistTitle(
  baseName: string | null | undefined,
  request: SearchTrackRequest,
) {
  return parseSceneFilename(baseName, request) ?? parseSpacedFilename(baseName, request);
}

// Parses "Artist - Title" file names. When a leading track number is
// consumed, that number is returned so the candidate can carry the track
// number. A parsed artist that does not match the request is kept as
// contradicted evidence (negative evidence, not missing evidence), while a
// purely numeric leading segment is a track number, never an artist.
function parseSpacedFilename(baseName: string | null | undefined, request: SearchTrackRequest) {
  const normalizedKnown = artistNames(request).map((name) => getNormalizedText(name));
  const isKnownArtist = (name: string) =>
    normalizedKnown.length === 0
      ? !isNumericSegment(name)
      : normalizedKnown.includes(getNormalizedText(name));
  const raw = String(baseName || "").trim();
  const { leadingTrackNumber, withoutNumber } = extractLeadingTrackPrefix(raw);
  const withoutNumberParse = withoutNumber !== raw ? splitArtistTitlePair(withoutNumber) : null;
  if (withoutNumberParse && isKnownArtist(withoutNumberParse.artist)) {
    return { ...withoutNumberParse, matched: true, trackNumber: leadingTrackNumber };
  }
  const fullParse = splitArtistTitlePair(raw);
  if (fullParse && isKnownArtist(fullParse.artist)) {
    return { ...fullParse, matched: true, trackNumber: null };
  }
  if (withoutNumberParse) {
    return { ...withoutNumberParse, matched: false, trackNumber: leadingTrackNumber };
  }
  if (fullParse && !isNumericSegment(fullParse.artist)) {
    return { ...fullParse, matched: false, trackNumber: null };
  }
  // "01 - Song" with no artist anywhere: still return the cleaned title and
  // the parsed track number.
  if (leadingTrackNumber != null && withoutNumber) {
    return { artist: null, title: withoutNumber, matched: false, trackNumber: leadingTrackNumber };
  }
  return null;
}

function readAdvertisedDurationMs(item: SlskdFile) {
  const seconds = Number(item.length);
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null;
}

type ParsedSoulseekFilename = ReturnType<typeof parseFilenameArtistTitle>;

function enrichSoulseekCandidate<File extends SlskdFile>(
  candidate: CandidateTrack<File>,
  item: File,
  parsed: ParsedSoulseekFilename,
  advertisedDurationMs: number | null,
) {
  // Use the adapter's anchored parse: it knows which reading consumed a
  // leading track number and whether the named artist is the requested
  // one.
  if (parsed) {
    if (parsed.title) candidate.filenameTitle = parsed.title;
    if (parsed.artist && parsed.matched && !candidate.artists.length) {
      candidate.artists = [parsed.artist];
    }
    if (parsed.trackNumber != null && !candidate.trackNumber) {
      candidate.trackNumber = parsed.trackNumber;
    }
  }
  const sizeBytes = Number(item.size);
  if (sizeBytes > 0) candidate.sizeBytes = sizeBytes;
  if (advertisedDurationMs && !candidate.durationMs) candidate.durationMs = advertisedDurationMs;
}

function resolveSoulseekArtistFlags(
  folder: ReturnType<typeof buildFolderEvidence>,
  parsed: ParsedSoulseekFilename,
  hasCandidateArtist: boolean,
  request: SearchTrackRequest,
) {
  // Artist evidence: the folder names the artist strongly enough to
  // vouch for guest/featured file names, otherwise an unmatched filename
  // artist is a contradiction.
  const folderVouchesForArtist = folder.artistScore >= 92;
  const artistContradicted = Boolean(parsed?.artist && !parsed.matched && !folderVouchesForArtist);
  const artistMissing = !parsed?.artist && !hasCandidateArtist && folder.artistScore < 45;
  const ambiguousTitleAlbumArtist =
    !artistContradicted &&
    !parsed?.matched &&
    isAmbiguousTitleAlbumContext(request) &&
    folder.artistScore < 45;
  return { artistContradicted, artistMissing, ambiguousTitleAlbumArtist };
}

function buildSoulseekFolderEntry(
  folder: ReturnType<typeof buildFolderEvidence>,
  parsed: ParsedSoulseekFilename,
  hasCandidateArtist: boolean,
  request: SearchTrackRequest,
  albumDir: string,
) {
  return {
    ...folder,
    filenameArtist: parsed?.artist ?? null,
    filenameArtistMatched: parsed ? parsed.matched : null,
    filenameTitle: parsed?.title ?? null,
    directoryAlbum: albumDir || null,
    ...resolveSoulseekArtistFlags(folder, parsed, hasCandidateArtist, request),
  };
}

function buildSoulseekFileEntry<File extends SlskdFile>(
  item: File,
  request: SearchTrackRequest,
  folder: ReturnType<typeof buildFolderEvidence>,
  albumDir: string,
) {
  const baseName = getFileBaseName(String(item.file || ""));
  const parsed = parseFilenameArtistTitle(baseName, request);
  const candidate: CandidateTrack<File> | null = normalizeCandidate("soulseek", item, {
    capabilities: { filename: true },
    parseFilename: false,
  });
  if (!candidate) return null;
  const advertisedDurationMs = readAdvertisedDurationMs(item);
  enrichSoulseekCandidate(candidate, item, parsed, advertisedDurationMs);
  return {
    candidate,
    folder: buildSoulseekFolderEntry(
      folder,
      parsed,
      candidate.artists.length > 0,
      request,
      albumDir,
    ),
    advertisedDurationMs,
  };
}

// Turns raw slskd search results into canonical candidates enriched with
// folder evidence. Identity decisions belong to the shared engine; this only
// gathers what Soulseek can (and cannot) prove about each file.
export function buildSoulseekCandidates<File extends SlskdFile>(
  results: File[],
  request: SearchTrackRequest,
  options: SoulseekOptions = {},
) {
  const groups = groupSoulseekSearchResults(results, { isAudioFile: isSoulseekAudioFile });
  const entries: NonNullable<ReturnType<typeof buildSoulseekFileEntry<File>>>[] = [];
  const hasAlbumContext = Boolean(readComparableAlbumName(request));

  for (const group of groups) {
    const folder = buildFolderEvidence(group, request, options);
    if (folder.blacklisted) continue;
    folder.plausible = !hasAlbumContext || isReleaseFolderPlausible(group, request, folder);
    const albumDir = group.parts.at(-2) || "";
    for (const item of group.audioFiles) {
      const entry = buildSoulseekFileEntry(item, request, folder, albumDir);
      if (entry) entries.push(entry);
    }
  }

  return {
    candidates: entries.map((entry) => entry.candidate),
    providerEvidence: entries.map((entry) => ({
      folder: entry.folder,
      advertisedDurationMs: entry.advertisedDurationMs,
    })),
    groups,
  };
}
