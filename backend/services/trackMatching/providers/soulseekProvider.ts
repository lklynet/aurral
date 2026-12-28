// Soulseek provider adapter.
//
// Gathers the release-folder evidence only Soulseek can provide (directory
// artist/album/year, tracklist fingerprint, track counts) and turns raw
// slskd search hits into canonical CandidateTracks enriched with that
// context. Identity decisions are made by the shared trackMatching engine;
// this module only produces evidence and candidates.

import {
  normalizeCandidate,
  splitSceneArtistTitle,
  getFileBaseName,
  type CandidateTrack,
  type RawCandidate,
} from "../candidateNormalizer.ts";
import type { SearchTrackRequest } from "../trackIdentity.ts";
import { getNormalizedText } from "../../providers/metadataRanking.ts";
import {
  groupSoulseekSearchResults,
  stripReleaseTypeSuffix,
} from "../../downloadJobs/trackSearchQueries.ts";
import { isVariousArtistsCredit } from "../../../../lib/artistCredit.ts";

type SlskdFile = RawCandidate & { file?: string | null; size?: unknown };

type SoulseekGroup<File extends SlskdFile = SlskdFile> = {
  user: string;
  directoryPath: string;
  parts: string[];
  audioFiles: File[];
};

type SoulseekOptions = {
  isUserBlacklisted?: (user: string) => boolean;
  plausibleOnly?: boolean;
  upgrade?: boolean;
};

type PreparedSoulseekRequest = {
  normalizedAlbumName: string;
  hasAlbumContext: boolean;
  ambiguousTitleAlbum: boolean;
  titleIsAlbum: boolean;
  upgrade: boolean;
  artistNames: string[];
  normalizedArtistNames: string[];
  normalizedArtistSet: Set<string>;
  expectedYear: string | null;
  expectedTrackCount: number;
  normalizedAlbumTrackTitles: string[];
};

// A self-titled single ("Song - Single"): the folder proves nothing except
// the artist, so a folder that does not name the requested artist is a
// different artist's same-titled single.
function hasSingleSuffix(request: SearchTrackRequest) {
  const rawAlbum = String(request.albumName || "");
  return (
    /\s+(?:-|–|—)\s+(?:single|ep)\s*$/i.test(rawAlbum) ||
    /\s+[[(](?:single|ep)[)\]]\s*$/i.test(rawAlbum)
  );
}

function extractYears(value: string | null | undefined) {
  return [...String(value || "").matchAll(/\b(19\d{2}|20\d{2})\b/g)].map((match) => match[1]);
}

function artistNames(request: SearchTrackRequest) {
  return [request.artistName, ...(request.artistAliases || [])]
    .map((entry) => String(entry || "").trim())
    .filter((name) => name && !isVariousArtistsCredit(name));
}

const artistLabel = (name: string) => getNormalizedText(name) || name.trim();

function prepareSoulseekRequest(
  request: SearchTrackRequest,
  upgrade: boolean,
): PreparedSoulseekRequest {
  const albumName = stripReleaseTypeSuffix(request.albumName);
  const normalizedAlbumName = getNormalizedText(albumName);
  const titleIsAlbum =
    Boolean(normalizedAlbumName) && normalizedAlbumName === getNormalizedText(request.trackName);
  const names = artistNames(request);
  const normalizedArtistNames = names.map(getNormalizedText).filter(Boolean);
  const titles = Array.isArray(request.albumTrackTitles) ? request.albumTrackTitles : [];
  return {
    normalizedAlbumName,
    titleIsAlbum,
    upgrade,
    hasAlbumContext: Boolean(albumName),
    ambiguousTitleAlbum: titleIsAlbum && hasSingleSuffix(request),
    artistNames: names,
    normalizedArtistNames,
    normalizedArtistSet: new Set(names.map(artistLabel)),
    expectedYear: request.releaseYear ? String(request.releaseYear) : null,
    expectedTrackCount: Number(request.albumTrackCount),
    normalizedAlbumTrackTitles: titles.map(getNormalizedText),
  };
}

function normalizedSegmentsContain(segments: string[], label: string) {
  if (!label) return false;
  for (const segment of segments) {
    if (segment === label || segment.includes(label)) return true;
  }
  return false;
}

function bestArtistScore(normalizedArtistNames: string[], segments: string[]) {
  for (const label of normalizedArtistNames) {
    if (normalizedSegmentsContain(segments, label)) return 100;
  }
  return 0;
}

function comparableTrackTitle(baseName: string, parsed: ParsedSoulseekFilename) {
  const title = parsed?.title || baseName;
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

function scoreTracklistMatch(
  parsedFiles: { baseName: string; parsed: ParsedSoulseekFilename }[],
  normalizedTitles: string[],
) {
  if (normalizedTitles.length === 0 || parsedFiles.length === 0) {
    return { score: 0, matchedCount: 0, ratio: 0 };
  }
  const available = new Map<string, number>();
  for (const entry of parsedFiles) {
    const key = comparableTrackTitle(entry.baseName, entry.parsed);
    available.set(key, (available.get(key) ?? 0) + 1);
  }
  let matchedCount = 0;
  for (const title of normalizedTitles) {
    const count = available.get(title) ?? 0;
    if (count > 0) {
      matchedCount += 1;
      available.set(title, count - 1);
    }
  }
  const ratio = matchedCount / normalizedTitles.length;
  return { score: tracklistScoreForRatio(ratio), matchedCount, ratio };
}

function trackCountDelta(expected: number, actual: number) {
  return Number.isFinite(expected) && expected > 0 && actual > 0 ? Math.abs(actual - expected) : 0;
}

function hasAlbumEvidence(folder: ReturnType<typeof buildFolderEvidence>) {
  return (
    folder.albumScore > 0 ||
    folder.tracklistScore >= 14 ||
    (folder.artistScore > 0 && folder.trackCountScore >= 18)
  );
}

function scoreFolderTrackCount(actualCount: number, expectedCount: number) {
  if (!Number.isFinite(expectedCount) || expectedCount <= 0) return 0;
  const diff = Math.abs(actualCount - expectedCount);
  if (diff === 0) return 30;
  if (diff === 1) return 18;
  if (diff === 2) return 6;
  return 0;
}

function matchesTitleFolder(segments: string[], prepared: PreparedSoulseekRequest) {
  const folder = segments.at(-1);
  const title = prepared.normalizedAlbumName;
  if (folder !== title && folder?.replace(/^(?:19|20)\d{2} | (?:19|20)\d{2}$/u, "") !== title)
    return false;
  if (!prepared.upgrade) return true;
  const parent = segments.at(-2);
  if (
    parent?.endsWith(" the") &&
    prepared.normalizedArtistNames.includes("the " + parent.slice(0, -4))
  )
    return true;
  return segments
    .slice(0, -1)
    .every((name) => /^(?:music|shared|albums|flac|lossless)$/u.test(name));
}

function buildFolderEvidence(
  group: SoulseekGroup,
  prepared: PreparedSoulseekRequest,
  parsedFiles: { baseName: string; parsed: ParsedSoulseekFilename }[],
) {
  const directoryText = String(group.directoryPath || "");
  const start = group.parts[0]?.startsWith("@@") ? 1 : 0;
  const normalizedSegments = group.parts.slice(start, -1).map(getNormalizedText);
  const artistScore = bestArtistScore(prepared.normalizedArtistNames, normalizedSegments);
  const albumScore =
    prepared.normalizedAlbumName &&
    normalizedSegmentsContain(normalizedSegments, prepared.normalizedAlbumName)
      ? 100
      : 0;
  const years = extractYears(directoryText);
  const expectedYear = prepared.expectedYear;
  const trackCountScore = scoreFolderTrackCount(
    group.audioFiles.length,
    prepared.expectedTrackCount,
  );
  const tracklist = scoreTracklistMatch(parsedFiles, prepared.normalizedAlbumTrackTitles);
  return {
    directoryPath: directoryText,
    artistScore,
    albumScore,
    years,
    yearMatched: expectedYear ? years.includes(expectedYear) : false,
    yearConflicting: expectedYear ? years.length > 0 && !years.includes(expectedYear) : false,
    trackCountScore,
    tracklistScore: tracklist.score,
    releaseEvidence:
      tracklist.matchedCount >= 2 ||
      (albumScore > 0 &&
        (!prepared.titleIsAlbum || matchesTitleFolder(normalizedSegments, prepared))),
    tracklistMatchedCount: tracklist.matchedCount,
    tracklistRatio: tracklist.ratio,
    user: group.user,
    blacklisted: false,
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
  const discTrack = /^(\d{1,2})-(\d{2,3})(?:\s*[-._)\]]|\s+-\s+|\s+)\s*/.exec(raw);
  if (discTrack) {
    return {
      leadingTrackNumber: Number(discTrack[2]),
      withoutNumber: raw.slice(discTrack[0].length).trim(),
    };
  }
  const leading = /^(\d{1,3})(?:\s*[-._)\]]|\s+-\s+)\s*/.exec(raw);
  return {
    leadingTrackNumber: leading ? Number(leading[1]) : null,
    withoutNumber: leading ? raw.slice(leading[0].length).trim() : raw,
  };
}

function normalizedAlbumLabel(value: string) {
  return getNormalizedText(value.replace(/[[(](?:19|20)\d{2}[)\]]/g, " "));
}

function stripAlbumPrefix(
  title: string,
  prepared: PreparedSoulseekRequest,
): { title: string; trackNumber: number | null } | null {
  if (!prepared.normalizedAlbumName) return null;
  const match = /^(.+?)\s+(?:-|–|—)\s+(?=\S)/.exec(title);
  if (!match?.[1] || normalizedAlbumLabel(match[1]) !== prepared.normalizedAlbumName) return null;
  const remainder = title.slice(match[0].length).replace(/^(\d{2,3})\s+(?=[^\s\-–—])/, "$1 - ");
  const { leadingTrackNumber, withoutNumber } = extractLeadingTrackPrefix(remainder);
  if (leadingTrackNumber == null || !withoutNumber) return null;
  return { title: withoutNumber, trackNumber: leadingTrackNumber };
}

function parseUnderscoreAlbumTitle(
  baseName: string,
  prepared: PreparedSoulseekRequest,
  isKnownArtist: (name: string) => boolean,
) {
  if (!prepared.normalizedAlbumName || !baseName.includes("_")) return null;
  const tokens = baseName
    .split("_")
    .map((token) => token.trim())
    .filter(Boolean);
  for (let trackIndex = 2; trackIndex < tokens.length - 1; trackIndex += 1) {
    const trackToken = tokens[trackIndex];
    if (!trackToken || !/^\d{2,3}$/.test(trackToken)) continue;
    const prefix = tokens.slice(0, trackIndex);
    for (let albumStart = 1; albumStart < prefix.length; albumStart += 1) {
      const album = normalizedAlbumLabel(prefix.slice(albumStart).join(" "));
      if (album !== prepared.normalizedAlbumName) continue;
      const artist = prefix.slice(0, albumStart).join(" ").trim();
      const title = tokens
        .slice(trackIndex + 1)
        .join(" ")
        .trim();
      if (!artist || !title) continue;
      return {
        artist,
        title,
        matched: isKnownArtist(artist),
        trackNumber: Number(trackToken),
      };
    }
  }
  return null;
}

function parseKnownFilenamePair(
  text: string,
  prepared: PreparedSoulseekRequest,
  isKnownArtist: (name: string) => boolean,
  leadingTrackNumber: number | null,
) {
  const parsed = splitArtistTitlePair(text);
  if (!parsed || !isKnownArtist(parsed.artist)) return null;
  const withoutAlbum = stripAlbumPrefix(parsed.title, prepared);
  return {
    ...parsed,
    title: withoutAlbum?.title ?? parsed.title,
    matched: true,
    trackNumber: leadingTrackNumber ?? withoutAlbum?.trackNumber ?? null,
  };
}

function unmatchedFilenameParse(
  raw: string,
  withoutNumber: string,
  leadingTrackNumber: number | null,
) {
  const withoutNumberParse = withoutNumber !== raw ? splitArtistTitlePair(withoutNumber) : null;
  if (withoutNumberParse) {
    return { ...withoutNumberParse, matched: false, trackNumber: leadingTrackNumber };
  }
  const fullParse = splitArtistTitlePair(raw);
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

// Parses "Artist - Title" file names. When a leading track number is
// consumed, that number is returned so the candidate can carry the track
// number. A parsed artist that does not match the request is kept as
// contradicted evidence (negative evidence, not missing evidence), while a
// purely numeric leading segment is a track number, never an artist.
function parseFilenameArtistTitle(baseName: string, prepared: PreparedSoulseekRequest) {
  const raw = baseName.trim();
  const { leadingTrackNumber, withoutNumber } = extractLeadingTrackPrefix(raw);
  const scene = splitSceneArtistTitle(withoutNumber, prepared.artistNames);
  if (scene) return { ...scene, matched: true, trackNumber: leadingTrackNumber };
  const isKnownArtist = (name: string) =>
    prepared.normalizedArtistSet.size === 0
      ? !isNumericSegment(name)
      : prepared.normalizedArtistSet.has(artistLabel(name));
  const candidates = withoutNumber === raw ? [raw] : [withoutNumber, raw];
  for (const candidate of candidates) {
    const parsed = parseKnownFilenamePair(
      candidate,
      prepared,
      isKnownArtist,
      candidate === raw ? null : leadingTrackNumber,
    );
    if (parsed) return parsed;
  }
  const underscore = parseUnderscoreAlbumTitle(withoutNumber, prepared, isKnownArtist);
  if (underscore) {
    return { ...underscore, trackNumber: leadingTrackNumber ?? underscore.trackNumber };
  }
  return unmatchedFilenameParse(raw, withoutNumber, leadingTrackNumber);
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
  ambiguousTitleAlbum: boolean,
) {
  // Artist evidence: the folder names the artist strongly enough to
  // vouch for guest/featured file names, otherwise an unmatched filename
  // artist is a contradiction.
  const folderVouchesForArtist = folder.artistScore >= 92;
  const artistContradicted = Boolean(parsed?.artist && !parsed.matched && !folderVouchesForArtist);
  const artistMissing = !parsed?.artist && !hasCandidateArtist && folder.artistScore < 45;
  const ambiguousTitleAlbumArtist =
    !artistContradicted && !parsed?.matched && ambiguousTitleAlbum && folder.artistScore < 45;
  return {
    artistContradicted,
    artistMissing,
    ambiguousTitleAlbumArtist,
    titleOnly: artistMissing && !folder.releaseEvidence,
  };
}

function buildSoulseekFolderEntry(
  folder: ReturnType<typeof buildFolderEvidence>,
  parsed: ParsedSoulseekFilename,
  hasCandidateArtist: boolean,
  ambiguousTitleAlbum: boolean,
  albumDir: string,
) {
  return {
    ...folder,
    filenameArtist: parsed?.artist ?? null,
    filenameArtistMatched: parsed ? parsed.matched : null,
    filenameTitle: parsed?.title ?? null,
    directoryAlbum: albumDir || null,
    ...resolveSoulseekArtistFlags(folder, parsed, hasCandidateArtist, ambiguousTitleAlbum),
  };
}

function buildSoulseekFileEntry<File extends SlskdFile>(
  item: File,
  parsed: ParsedSoulseekFilename,
  ambiguousTitleAlbum: boolean,
  folder: ReturnType<typeof buildFolderEvidence>,
  albumDir: string,
) {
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
      ambiguousTitleAlbum,
      albumDir,
    ),
    advertisedDurationMs,
  };
}

function prepareSoulseekFolder<File extends SlskdFile>(
  group: SoulseekGroup<File>,
  prepared: PreparedSoulseekRequest,
  plausibleOnly = false,
) {
  const delta = trackCountDelta(prepared.expectedTrackCount, group.audioFiles.length);
  if (plausibleOnly && prepared.hasAlbumContext && delta > 5) return null;
  const parsedFiles = group.audioFiles.map((item) => {
    const baseName = getFileBaseName(String(item.file || ""));
    return { item, baseName, parsed: parseFilenameArtistTitle(baseName, prepared) };
  });
  const folder = buildFolderEvidence(group, prepared, parsedFiles);
  folder.plausible = !prepared.hasAlbumContext || (delta <= 5 && hasAlbumEvidence(folder));
  if (plausibleOnly && !folder.plausible) return null;
  return { folder, parsedFiles };
}

export function* soulseekEntries<File extends SlskdFile>(
  results: File[],
  request: SearchTrackRequest,
  { isUserBlacklisted, plausibleOnly, upgrade }: SoulseekOptions = {},
) {
  const prepared = prepareSoulseekRequest(request, upgrade === true);
  for (const group of groupSoulseekSearchResults(results)) {
    if (isUserBlacklisted?.(group.user)) continue;
    const listing = prepareSoulseekFolder(group, prepared, plausibleOnly);
    if (!listing) continue;
    const { folder, parsedFiles } = listing;
    const albumDir = group.parts.at(-2) || "";
    for (const { item, parsed } of parsedFiles) {
      const entry = buildSoulseekFileEntry(
        item,
        parsed,
        prepared.ambiguousTitleAlbum,
        folder,
        albumDir,
      );
      if (entry && !(upgrade && entry.folder.titleOnly)) yield entry;
    }
  }
}

export function buildSoulseekCandidates<File extends SlskdFile>(
  results: File[],
  request: SearchTrackRequest,
  options: SoulseekOptions = {},
) {
  const candidates = [];
  const providerEvidence = [];
  for (const { candidate, folder, advertisedDurationMs } of soulseekEntries(
    results,
    request,
    options,
  )) {
    candidates.push(candidate);
    providerEvidence.push({ folder, advertisedDurationMs });
  }
  return { candidates, providerEvidence };
}
