import { maximumWeightColumns } from "../maximumWeightColumns.ts";
import { distance } from "fastest-levenshtein";
import {
  checkVariantCompatibility,
  isPromoGroup,
  prepareVariantRequest,
} from "./semanticPolicy.ts";
import { foldDiacritics, hasNonAscii, symbolText } from "../providers/metadataRanking.ts";
import {
  coreAlbumTitle,
  discFolderNumber,
  dualScriptRenditions,
  hasNonLatinLetter,
  isMixedScript,
  withoutFeaturedArtists,
  withoutRemasterLabel,
} from "./titleText.ts";
import { isVariousArtistsCredit } from "../../../lib/artistCredit.ts";
import { implausibleBitrateKbps } from "./candidateNormalizer.ts";
import type { NameList, ReleaseTrack } from "./semanticPolicy.ts";
import { MAX_DURATION_GAP_MS } from "../../../lib/trackMatching.ts";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import { isrcKey } from "../importLists/catalogueIds.ts";

type MatchPolicy = {
  version: string;
  maxDurationGapMs: number;
  selectedDurationGapMs: number;
  minTitleSimilarity: number;
  minArtistSimilarity: number;
  minArtistNonConflictSimilarity: number;
  selectableScore: number;
  runnerUpMargin: number;
};

export const MATCH_POLICY: MatchPolicy = Object.freeze({
  version: "aurral-native-6",
  maxDurationGapMs: MAX_DURATION_GAP_MS,
  selectedDurationGapMs: 2000,
  minTitleSimilarity: 0.7,
  minArtistSimilarity: 0.9,
  minArtistNonConflictSimilarity: 0.4,
  selectableScore: 0.78,
  runnerUpMargin: 0.05,
});

// Rip tools write Spotify or Deezer IDs into the MusicBrainz tags. Only a
// UUID is a MusicBrainz recording ID.
export function readRecordingMbid(value: unknown) {
  const id = String(value || "")
    .trim()
    .toLowerCase();
  return UUID_REGEX.test(id) ? id : null;
}

// Download sources tag files with the recording's ISRC. Only a 12-character
// code counts, the same rule the catalogue lookup keys on, so tags with an
// empty or invalid entry first still name their recording.
export function readIsrc(value: unknown) {
  const list: unknown[] = Array.isArray(value) ? value : [value];
  for (const entry of list) {
    const key = isrcKey(typeof entry === "string" ? entry : null);
    if (key) return key.slice("isrc:".length);
  }
  return null;
}

type RecordingRequest = {
  title?: string | null;
  titleAliases?: NameList;
  albumName?: string | null;
  albumAliases?: NameList;
  releaseYear?: unknown;
  artists?: NameList;
  artist?: NameList;
  artistAliases?: NameList;
  secondaryTypes?: NameList;
  releaseTracks?: ReleaseTrack[] | null;
  albumTrackTitles?: string[] | null;
  trackNumber?: unknown;
  discNumber?: unknown;
  durationMs?: unknown;
  duration_ms?: unknown;
  pressingDurationsMs?: unknown;
  recordingMbid?: unknown;
  recording_mbid?: unknown;
  recordingMbidAliases?: NameList;
};

type RecordingCandidate = {
  title?: string | null;
  versionTitle?: string | null;
  fileNameTitle?: string | null;
  filename?: string | null;
  album?: NameList;
  artists?: NameList;
  artist?: NameList;
  path?: string | null;
  directoryPath?: string | null;
  recordingMbid?: unknown;
  recording_mbid?: unknown;
  isrcRecordingMbid?: unknown;
  durationMs?: unknown;
  duration_ms?: unknown;
  sizeBytes?: unknown;
  trackNumber?: unknown;
  discNumber?: unknown;
};

export function normalizeMatchText(value: string | null | undefined) {
  const str = String(value || "");
  if (!str) return "";
  if (!hasNonAscii(str)) {
    return str
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }
  return foldDiacritics(str.normalize("NFKD"))
    .toLowerCase()
    .replace(/\p{Variation_Selector}/gu, "")
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export function titleMatchText(title: string | null | undefined) {
  return normalizeMatchText(title) || symbolText(title);
}

// Text that may name an album, with "Volume 2" read as "Vol. 2".
export const albumLabelText = (label: string | null | undefined) =>
  normalizeMatchText(label).replace(/\bvolume\b/gu, "vol");

export const albumMatchText = (title: string | null | undefined) =>
  albumLabelText(coreAlbumTitle(title));

const albumKey = (title: string | null | undefined) =>
  albumMatchText(title) || titleMatchText(coreAlbumTitle(title));

export function isSameCoreAlbum(left: string | null | undefined, right: string | null | undefined) {
  const key = albumKey(left);
  return Boolean(key) && key === albumKey(right);
}

// Titles such as "/" and "..." have only punctuation to compare. File names
// replace it, so a caller that reads those treats such a title as unknown.
export function exactTitleText(title: string | null | undefined) {
  return (
    titleMatchText(title) ||
    String(title || "")
      .normalize("NFKC")
      .replace(/\s+/gu, "")
  );
}

function listingDisc(segments: string[], encoded: number | null, album: string | null | undefined) {
  const disc = encoded ?? discFolderNumber(segments.at(-2), { album });
  return typeof disc === "number" && Number.isInteger(disc) && disc > 0 ? { discNumber: disc } : {};
}

const LISTING_TITLE_PATTERNS = [
  /^(\d{1,2})-(\d{1,3})(?:\s*[-.]\s*|\s+)(.+)$/u,
  /^.+?\s+-\s+CD(\d{1,2})\s+-\s+(\d{1,3})\s+(.+)$/iu,
  /^\[(\d{1,2})\.(\d{1,3})\]\s*(.+)$/u,
  /^.+?\s+-\s+(\d{1,3})\s+-\s+(.+)$/u,
  /^(\d{1,3})[. -]+(.+)$/u,
  /^(.+?)\s+\((\d{1,3})\)$/u,
  /^[^_]+_[^_]+_(\d{2,3})_(.+)$/u,
  /^.+?\s+-\s+.+?\s+-\s+(\d{2,3})(?:\.\s*|\s+)(?!(?:inch|-)(?:\s|$)|["”])(.+)$/iu,
];

function matchListingTitlePattern(base: string) {
  for (const [index, pattern] of LISTING_TITLE_PATTERNS.entries()) {
    const match = pattern.exec(base);
    if (!match) continue;
    const title = (index === 5 ? match[1] : match.at(-1)) ?? "";
    const rawTrackNumber = index < 3 || index === 5 ? match[2] : match[1];
    const trackNumber = Number(rawTrackNumber);
    return {
      title: title.trim(),
      trackNumber: Number.isFinite(trackNumber) ? trackNumber : null,
      discNumber: index < 3 ? Number(match[1]) : null,
    };
  }
  return null;
}

// The album, when known, keeps a folder named for it from reading as a disc.
export function parseListingTitle(
  path: string | null | undefined,
  { album = null }: { album?: string | null } = {},
) {
  const segments = String(path || "").split(/[\\/]/);
  const base = (segments.at(-1) ?? "").replace(/\.[^.]+$/, "").trim();
  if (/^\d{1,3}$/u.test(base)) {
    return {
      title: null,
      trackNumber: Number(base),
      ...listingDisc(segments, null, album),
    };
  }
  const placeholder = /^(?:audio\s*)?track\s*(\d{1,3})$/iu.exec(base);
  if (placeholder) {
    return {
      title: base,
      trackNumber: Number(placeholder[1]),
      ...listingDisc(segments, null, album),
    };
  }
  const matched = matchListingTitlePattern(base);
  if (matched) {
    return {
      title: matched.title,
      trackNumber: matched.trackNumber,
      ...listingDisc(segments, matched.discNumber, album),
    };
  }
  return {
    title: base,
    trackNumber: null,
    ...listingDisc(segments, null, album),
  };
}

function isAsciiAlnumCode(code: number) {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
}

// Similarity of two normalized texts, from 0 to 1.
export function keySimilarity(a: string | null | undefined, b: string | null | undefined) {
  if (!a || !b) return 0;
  if (a.length > 512 || b.length > 512) return 0;
  if (a === b) return 1;
  if (
    (!isAsciiAlnumCode(a.charCodeAt(0)) && /^[\p{S}\p{P}]/u.test(a)) ||
    (!isAsciiAlnumCode(b.charCodeAt(0)) && /^[\p{S}\p{P}]/u.test(b))
  ) {
    return 0;
  }
  return 1 - distance(a, b) / Math.max(a.length, b.length);
}

const VARIANT_PATTERNS = [
  "live",
  "remix",
  "acoustic",
  "instrumental",
  "demo",
  "edit",
  "karaoke",
  "cover",
  "nightcore",
].map((variant) => ({ variant, pattern: new RegExp(`\\b${variant}\\b`, "u") }));

const MIX_VARIANT_PATTERN = /\b(extended|radio|club|dance|single) mix\b/u;

export function titleVersions(title: string | null | undefined) {
  const normalized = normalizeMatchText(title);
  if (!normalized) return [];
  const found: string[] = [];
  for (const { variant, pattern } of VARIANT_PATTERNS) {
    if (pattern.test(normalized)) found.push(variant);
  }
  const mix = MIX_VARIANT_PATTERN.exec(normalized);
  if (mix) found.push(`${mix[1]}-mix`);
  return found;
}

const BRACKETED_GUEST_CREDIT = /\s*[([]\s*(?:feat\.?|ft\.?|featuring|with)\s[^)\]]*[)\]]/giu;

function stripMatchTitleNoise(title: string | null | undefined) {
  const raw = String(title || "").trim();
  const withoutPromo = raw.replace(/[([]([^)\]]*)[)\]]/gu, (group: string, inner: string) =>
    isPromoGroup(inner) ? " " : group,
  );
  const base = withoutPromo.trim() ? withoutPromo : raw;
  return withoutFeaturedArtists(
    base
      .replace(BRACKETED_GUEST_CREDIT, " ")
      .replace(
        /\s*[[(][^\])]*\b(?:live|remix|acoustic|instrumental|demo|edit|karaoke|cover|nightcore|mix|mono|stereo|remaster(?:ed)?|feat\.?|ft\.?|featuring|official audio|official video|visualizer|lyrics|album version|original version|bonus|hidden track)\b[^\])]*[\])]/giu,
        "",
      )
      .replace(
        /\s+[-–—]\s+(?:(?!\s[-–—]\s).)*?\b(?:edit|mix|live|remix|acoustic|instrumental|demo|karaoke|remaster(?:ed)?)\b.*$/iu,
        "",
      )
      .replace(/\s+[-–—]\s+(?:mono|stereo)(?:\s+(?:version|mix))?\s*$/iu, ""),
  );
}

function coreMatchTitle(title: string | null | undefined) {
  return stripMatchTitleNoise(title).replace(/\s+/g, " ").trim();
}

function coreArtist(name: string | null | undefined) {
  return withoutFeaturedArtists(
    String(name || "").replace(/\s*[([]\s*(?:feat\.?|ft\.?|featuring|with)\s+[^)\]]*[)\]]/giu, ""),
  );
}

// "Kendrick Lamar, Drake" and "Blue Swede & Björn Skifs" credit each of
// their artists. "AC/DC" has no spaces around its slash and stays whole.
function creditedArtists(credit: string | null | undefined) {
  const whole = coreArtist(credit);
  const parts = whole
    .split(/\s*[,;]\s*|\s+(?:&|\/|x|×)\s+/iu)
    .map((part) => part.trim())
    .filter(Boolean);
  return [...new Set([whole, ...parts])];
}

function artistKey(name: string | null | undefined) {
  return (
    normalizeMatchText(String(name || "").replace(/&/g, " and ")).replace(/^the (?=\S)/u, "") ||
    symbolText(name)
  );
}

function artistKeys(name: string | null | undefined) {
  const key = artistKey(name);
  return key ? [key, key.replace(/ /g, "")] : [];
}

type ArtistMatchKeys = {
  keys: string[];
  mixed: boolean;
  renditionKeys: string[][];
};

function toArtistMatchKeys(raw: string | null | undefined): ArtistMatchKeys | null {
  const whole = coreArtist(raw);
  const keys = artistKeys(whole);
  if (!keys.length) return null;
  const mixed = isMixedScript(whole);
  const renditionKeys = mixed
    ? dualScriptRenditions(whole)
        .map(artistKeys)
        .filter((entry) => entry.length > 0)
    : [];
  return { keys, mixed, renditionKeys };
}

function pairKeySimilarity(left: string[], right: string[]) {
  return Math.max(keySimilarity(left[0], right[0]), keySimilarity(left[1], right[1]));
}

function compareArtistMatchKeys(left: ArtistMatchKeys, right: ArtistMatchKeys) {
  let best = pairKeySimilarity(left.keys, right.keys);
  if (best === 1) return 1;
  if (!right.mixed && left.renditionKeys.length) {
    for (const rendition of left.renditionKeys) {
      best = Math.max(best, pairKeySimilarity(rendition, right.keys));
    }
  } else if (!left.mixed && right.renditionKeys.length) {
    for (const rendition of right.renditionKeys) {
      best = Math.max(best, pairKeySimilarity(left.keys, rendition));
    }
  }
  return best;
}

export function keyedArtistSimilarity(requestedKeys: ArtistMatchKeys[], credits: NameList) {
  const offered = asNames(credits)
    .flatMap((credit) => {
      const whole = coreArtist(credit);
      const renditions = dualScriptRenditions(whole);
      const names = renditions.length ? [whole] : creditedArtists(credit);
      return names.map(toArtistMatchKeys);
    })
    .filter((entry): entry is ArtistMatchKeys => entry !== null);
  if (!requestedKeys.length || !offered.length) return null;
  let best = 0;
  for (const left of requestedKeys) {
    for (const right of offered) {
      const score = compareArtistMatchKeys(left, right);
      if (score > best) {
        best = score;
        if (best === 1) return 1;
      }
    }
  }
  return best;
}

export const requestedArtistKeys = (names: NameList) =>
  asNames(names)
    .filter((name) => !isVariousArtistsCredit(name))
    .map((name) => toArtistMatchKeys(name))
    .filter((entry): entry is ArtistMatchKeys => entry !== null);

export function bestArtistSimilarity(requestedNames: NameList, credits: NameList) {
  return keyedArtistSimilarity(requestedArtistKeys(requestedNames), credits);
}

function asNames<T>(value: T | T[] | null | undefined): T[] {
  if (Array.isArray(value)) return value.filter(Boolean);
  return value ? [value] : [];
}

function requestPerformers(request: RecordingRequest) {
  return [...asNames(request.artists || request.artist), ...asNames(request.artistAliases)].filter(
    (name) => !isVariousArtistsCredit(name),
  );
}

type TitleRendition = {
  core: string;
  key: string;
  nonLatin: boolean;
};

type PreparedTitleVariant = {
  core: string;
  key: string;
  mixed: boolean;
  nonLatin: boolean;
  renditions: TitleRendition[];
};

// Video uploaders often add the release year to a version name, as in
// "Song (1982 Dub version)" for a 1982 recording whose title says only
// "(Dub version)". The extra year does not name another version when it is
// the request's own release year and the rest of the group is a version label.
// The year stays significant in ordinary title notes such as "(Summer 1982)".
const VERSION_QUALIFIER_WORDS = new Set([
  "acoustic",
  "album",
  "alternate",
  "alternative",
  "bonus",
  "club",
  "concert",
  "cover",
  "dance",
  "demo",
  "dub",
  "edit",
  "extended",
  "hidden",
  "instrumental",
  "karaoke",
  "live",
  "mix",
  "mono",
  "nightcore",
  "original",
  "radio",
  "rehearsal",
  "remaster",
  "remastered",
  "remix",
  "reverb",
  "session",
  "single",
  "slowed",
  "sped",
  "stereo",
  "track",
  "unplugged",
  "up",
  "version",
]);

function isVersionQualifier(text: string) {
  const words = normalizeMatchText(text).split(" ").filter(Boolean);
  return words.length > 0 && words.every((word) => VERSION_QUALIFIER_WORDS.has(word));
}

function stripVersionYear(title: string | null | undefined, releaseYear: unknown) {
  const year = String(releaseYear ?? "").trim();
  if (!/^(?:19|20)\d{2}$/u.test(year)) return String(title || "");
  const leading = new RegExp(`^${year}\\s*[-–—]?\\s+(.+)$`, "u");
  const trailing = new RegExp(`^(.+?)\\s+${year}$`, "u");
  return String(title || "").replace(/[([]([^)\]]*)[)\]]/gu, (group, inner: string) => {
    const rest = leading.exec(inner)?.[1] ?? trailing.exec(inner)?.[1];
    if (!rest?.trim() || !isVersionQualifier(rest)) return group;
    return `${group[0]}${rest.trim()}${group.at(-1)}`;
  });
}

function toPreparedTitleVariant(
  raw: string | null | undefined,
  releaseYear?: unknown,
): PreparedTitleVariant | null {
  const stripped = stripMatchTitleNoise(
    releaseYear == null ? raw : stripVersionYear(raw, releaseYear),
  );
  const core = normalizeMatchText(stripped);
  const key = exactTitleText(stripped);
  if (!key) return null;
  const mixed = isMixedScript(stripped);
  const renditions = mixed
    ? dualScriptRenditions(stripped)
        .map((part) => {
          const partCore = normalizeMatchText(part);
          const partKey = partCore || symbolText(part);
          return partKey
            ? { core: partCore, key: partKey, nonLatin: hasNonLatinLetter(partCore) }
            : null;
        })
        .filter((entry): entry is TitleRendition => entry !== null)
    : [];
  return {
    core,
    key,
    mixed,
    nonLatin: hasNonLatinLetter(core),
    renditions,
  };
}

// The request side of `compareRecording`, worked out once for every
// candidate compared with it.
export function prepareRecordingRequest(request: RecordingRequest) {
  const lengths = [
    request.durationMs ?? request.duration_ms,
    ...asNames(request.pressingDurationsMs),
  ].map(Number);
  const titleVariants = [request.title, ...asNames(request.titleAliases)]
    .map((title) => toPreparedTitleVariant(title, request.releaseYear))
    .filter((entry): entry is PreparedTitleVariant => entry !== null);
  const coreTitles = titleVariants.map((entry) => entry.core).filter(Boolean);
  const requestedEditVariants = titleVersions(request.title).filter(
    (variant) => EDIT_VARIANTS.has(variant) || variant.endsWith("-mix"),
  );
  return {
    durations: [...new Set(lengths.filter((length) => Number.isFinite(length) && length > 0))],
    recordingIds: readRequestRecordingIds(request),
    releaseYear: request.releaseYear,
    titleVariants,
    coreTitles,
    hasNonLatinCoreTitle: titleVariants.some((entry) => entry.nonLatin),
    requestedEditVariants,
    variants: prepareVariantRequest({
      trackName: request.title,
      albumName: request.albumName,
      artists: asNames(request.artists || request.artist),
      artistAliases: asNames(request.artistAliases),
      secondaryTypes: asNames(request.secondaryTypes),
      releaseTracks: request.releaseTracks,
    }),
    performerKeys: requestedArtistKeys(requestPerformers(request)),
  };
}

// Every name around a request and a candidate can name a version: the
// title, the file name, the album, the artist, and the folders.
function variantContradictions(
  prepared: ReturnType<typeof prepareRecordingRequest>,
  candidate: RecordingCandidate,
  labels: Map<string, string[][] | null>,
) {
  return checkVariantCompatibility(
    null,
    {
      title: candidate.versionTitle || candidate.title,
      filename: candidate.filename || candidate.fileNameTitle,
      album: candidate.album,
      artists: asNames(candidate.artists || candidate.artist),
      path: candidate.path,
      directoryPath: candidate.directoryPath,
    },
    prepared.variants,
    labels,
  ).contradictions;
}

// The shared policy accepts an undeclared copy of a requested edit or mix
// and does not know a bare "(Edit)" or a radio, dance, or single mix.
const EDIT_VARIANTS = new Set(["edit", "remix"]);

function editContradiction(requested: string[], candidateTitle: string | null | undefined) {
  const candidateVariants = titleVersions(candidateTitle);
  for (const variant of candidateVariants) {
    if ((variant === "edit" || variant.endsWith("-mix")) && !requested.includes(variant)) {
      return variant;
    }
  }
  for (const variant of requested) {
    if (!variant.endsWith("-mix") && !candidateVariants.includes(variant)) {
      return variant;
    }
  }
  return null;
}

function readRequestRecordingIds(request: RecordingRequest) {
  return [request.recordingMbid || request.recording_mbid, ...asNames(request.recordingMbidAliases)]
    .map(readRecordingMbid)
    .filter((id): id is string => Boolean(id));
}

function evaluateRecordingIdentifiers(
  requestIds: string[],
  candidate: RecordingCandidate,
  contradictions: string[],
) {
  // MusicBrainz merges duplicate recordings, and files tagged before a merge
  // carry an ID that the recording keeps as an alias.
  const candidateId = readRecordingMbid(candidate.recordingMbid || candidate.recording_mbid) || "";
  const sameRecording = Boolean(candidateId) && requestIds.includes(candidateId);
  if (requestIds.length && candidateId && !sameRecording) {
    contradictions.push("recording-mbid");
  }
  // A file whose ISRC the catalogue maps to a requested recording is that
  // recording. Its title and length may still differ: pressings and taggers
  // vary both while the recording stays the same.
  const isrcRecordingId = readRecordingMbid(candidate.isrcRecordingMbid) || "";
  const sameIsrc = Boolean(isrcRecordingId) && requestIds.includes(isrcRecordingId);
  // A resolved ISRC that names another recording is as strong a contradiction
  // as a direct recording ID that does.
  if (requestIds.length && isrcRecordingId && !sameIsrc) {
    contradictions.push("isrc-recording-mbid");
  }
  return { sameRecording, sameIsrc };
}

function evaluateRecordingDuration(
  request: RecordingRequest,
  candidate: RecordingCandidate,
  prepared: ReturnType<typeof prepareRecordingRequest>,
  policy: MatchPolicy,
  contradictions: string[],
) {
  // A track's length on the release, or on another official pressing in the
  // same running order, since a rip of either is the same recording.
  const candidateDuration = Number(candidate.durationMs ?? candidate.duration_ms);
  const gap =
    prepared.durations.length && Number.isFinite(candidateDuration) && candidateDuration > 0
      ? Math.min(...prepared.durations.map((length) => Math.abs(length - candidateDuration)))
      : null;
  if (gap != null && gap > policy.maxDurationGapMs) {
    contradictions.push("duration");
  }
  if (
    implausibleBitrateKbps({
      path: candidate.path || candidate.filename,
      sizeBytes: candidate.sizeBytes,
      durationMs: candidateDuration,
      trackTitle: request.title,
    }) != null
  ) {
    contradictions.push("implausible-file");
  }
  return gap;
}

function collectRecordingEvidence(params: {
  sameRecording: boolean;
  sameIsrc: boolean;
  title: number;
  artist: number | null;
  gap: number | null;
  policy: MatchPolicy;
}) {
  const { sameRecording, sameIsrc, title, artist, gap, policy } = params;
  const evidence: string[] = [];
  if (sameRecording) evidence.push("recording-mbid");
  if (sameIsrc) evidence.push("isrc");
  if (title >= policy.minTitleSimilarity) evidence.push("title");
  if (artist != null && artist >= policy.minArtistSimilarity) {
    evidence.push("artist");
  }
  if (gap != null && gap <= policy.maxDurationGapMs) {
    evidence.push("duration");
  }
  const score = Math.min(
    1,
    title * 0.55 +
      (artist ?? 0) * 0.2 +
      (gap == null ? 0 : Math.max(0, 1 - gap / policy.maxDurationGapMs)) * 0.25 +
      (sameRecording || sameIsrc ? 0.2 : 0),
  );
  return { evidence, score };
}

function matchesScriptRendition(
  renditions: TitleRendition[],
  single: { core: string; key: string; nonLatin: boolean },
  minTitleSimilarity: number,
) {
  return renditions.some((rendition) => {
    if (rendition.nonLatin !== single.nonLatin) return false;
    return single.nonLatin
      ? rendition.core === single.core
      : keySimilarity(rendition.key, single.key) >= minTitleSimilarity;
  });
}

function variantHasNonLatinContradiction(
  wanted: PreparedTitleVariant,
  offered: PreparedTitleVariant,
  minTitleSimilarity: number,
) {
  if (!wanted.nonLatin && !offered.nonLatin) return false;
  if (wanted.core === offered.core) return false;
  if (!offered.mixed && wanted.renditions.length) {
    return !matchesScriptRendition(wanted.renditions, offered, minTitleSimilarity);
  }
  if (!wanted.mixed && offered.renditions.length) {
    return !matchesScriptRendition(offered.renditions, wanted, minTitleSimilarity);
  }
  return true;
}

function hasPreparedNonLatinTitleContradiction(
  prepared: ReturnType<typeof prepareRecordingRequest>,
  candidateTitle: string | null | undefined,
  minTitleSimilarity = MATCH_POLICY.minTitleSimilarity,
) {
  if (prepared.coreTitles.length === 0) return false;
  if (!prepared.hasNonLatinCoreTitle && !hasNonAscii(String(candidateTitle || ""))) return false;
  const offered = toPreparedTitleVariant(candidateTitle, prepared.releaseYear);
  if (!offered?.core) return false;
  if (!prepared.hasNonLatinCoreTitle && !offered.nonLatin) return false;
  return prepared.titleVariants
    .filter((entry) => Boolean(entry.core))
    .every((entry) => variantHasNonLatinContradiction(entry, offered, minTitleSimilarity));
}

function compareTitleVariants(left: PreparedTitleVariant, right: PreparedTitleVariant) {
  let best = keySimilarity(left.key, right.key);
  if (best === 1) return 1;
  if (!right.mixed && left.renditions.length) {
    for (const rendition of left.renditions) {
      best = Math.max(best, keySimilarity(rendition.key, right.key));
    }
  } else if (!left.mixed && right.renditions.length) {
    for (const rendition of right.renditions) {
      best = Math.max(best, keySimilarity(left.key, rendition.key));
    }
  }
  return best;
}

export function bestTitleSimilarity(
  prepared: ReturnType<typeof prepareRecordingRequest>,
  candidateTitle: string | null | undefined,
) {
  const offered = toPreparedTitleVariant(candidateTitle, prepared.releaseYear);
  if (!offered || prepared.titleVariants.length === 0) return 0;
  let best = 0;
  for (const variant of prepared.titleVariants) {
    const score = compareTitleVariants(variant, offered);
    if (score > best) {
      best = score;
      if (best === 1) return 1;
    }
  }
  return best;
}

function collectTitleAndVariantContradictions(
  candidate: RecordingCandidate,
  prepared: ReturnType<typeof prepareRecordingRequest>,
  labels: Map<string, string[][] | null>,
  contradictions: string[],
  policy: MatchPolicy,
) {
  if (hasPreparedNonLatinTitleContradiction(prepared, candidate.title, policy.minTitleSimilarity)) {
    contradictions.push("title");
  }
  const offeredTitle = [candidate.versionTitle || candidate.title, candidate.fileNameTitle]
    .filter(Boolean)
    .join(" ");
  const edit = offeredTitle && editContradiction(prepared.requestedEditVariants, offeredTitle);
  if (edit) contradictions.push(edit);
  for (const contradiction of variantContradictions(prepared, candidate, labels)) {
    if (!contradictions.includes(contradiction)) {
      contradictions.push(contradiction);
    }
  }
}

// `labels` remembers the names read for this request across the candidates
// of one search or one listing.
export function compareRecording(
  request: RecordingRequest,
  candidate: RecordingCandidate,
  policy: MatchPolicy = MATCH_POLICY,
  prepared: ReturnType<typeof prepareRecordingRequest> = prepareRecordingRequest(request),
  labels: Map<string, string[][] | null> = new Map(),
) {
  const contradictions: string[] = [];
  const { sameRecording, sameIsrc } = evaluateRecordingIdentifiers(
    prepared.recordingIds,
    candidate,
    contradictions,
  );
  collectTitleAndVariantContradictions(candidate, prepared, labels, contradictions, policy);
  const gap = evaluateRecordingDuration(request, candidate, prepared, policy, contradictions);

  const title = bestTitleSimilarity(prepared, candidate.title);
  const artist = keyedArtistSimilarity(
    prepared.performerKeys,
    candidate.artists || candidate.artist,
  );
  if (artist != null && artist < policy.minArtistNonConflictSimilarity) {
    contradictions.push("artist");
  }
  // The ISRC names the recording, so a different title or artist credit
  // cannot contradict it. Length still can, under the same window as a
  // recording ID.
  const effectiveContradictions = sameIsrc
    ? contradictions.filter(
        (contradiction) => contradiction !== "title" && contradiction !== "artist",
      )
    : contradictions;
  const { evidence, score } = collectRecordingEvidence({
    sameRecording,
    sameIsrc,
    title,
    artist,
    gap,
    policy,
  });
  return {
    contradictions: effectiveContradictions,
    evidence,
    score,
    titleSimilarity: title,
    artistSimilarity: artist,
    durationGapMs: gap,
  };
}

function isSelectableRecordingMatch(params: {
  best: ReturnType<typeof compareRecording> & { index: number };
  runnerUp: (ReturnType<typeof compareRecording> & { index: number }) | undefined;
  candidateCount: number;
  performerUnknown: boolean;
  policy: MatchPolicy;
}) {
  const { best, runnerUp, candidateCount, performerUnknown, policy } = params;
  const hasRecordingMbid = best.evidence.includes("recording-mbid");
  const strongDuration =
    hasRecordingMbid ||
    (best.durationGapMs != null && best.durationGapMs <= policy.selectedDurationGapMs);
  const singleCandidateNeedsExactDuration =
    candidateCount === 1 && !hasRecordingMbid && best.durationGapMs !== 0;
  return (
    strongDuration &&
    !singleCandidateNeedsExactDuration &&
    (!performerUnknown || hasRecordingMbid) &&
    best.score >= policy.selectableScore &&
    (!runnerUp || best.score - runnerUp.score >= policy.runnerUpMargin)
  );
}

export function decideRecording(
  request: RecordingRequest,
  candidates: RecordingCandidate[],
  policy: MatchPolicy = MATCH_POLICY,
) {
  const prepared = prepareRecordingRequest(request);
  const labels = new Map<string, string[][] | null>();
  const assessed = candidates.map((candidate, index) => ({
    index,
    candidate,
    ...compareRecording(request, candidate, policy, prepared, labels),
  }));
  const eligible = assessed
    .filter(
      (item) =>
        item.contradictions.length === 0 &&
        item.evidence.length >= 2 &&
        item.evidence.includes("title"),
    )
    .sort((left, right) => right.score - left.score || left.index - right.index);
  const best = eligible[0];
  const runnerUp = eligible[1];
  // A request whose credits yield no comparable performer key (such as
  // "Various Artists" or punctuation-only names) has no performer to check.
  const performerUnknown =
    prepared.performerKeys.length === 0 && asNames(request.artists || request.artist).length > 0;
  let decision = "skip";
  let selectedIndex: number | null = null;
  if (best) {
    const selectable = isSelectableRecordingMatch({
      best,
      runnerUp,
      candidateCount: candidates.length,
      performerUnknown,
      policy,
    });
    decision = selectable ? "selectable" : "uncertain";
    if (selectable) selectedIndex = best.index;
  }
  return {
    decision,
    selectedIndex,
    candidates: assessed,
    policyVersion: policy.version,
  };
}

const positiveNumber = (value: unknown) =>
  Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;

function matchesDiscHundredsPosition(
  fileTrack: number,
  trackDisc: number | null,
  trackNumber: number | null,
) {
  return Boolean(
    trackDisc &&
    fileTrack > 100 &&
    Math.floor(fileTrack / 100) === trackDisc &&
    fileTrack % 100 === trackNumber,
  );
}

// Where a file sits against a track: "same", "different", or "unknown". A
// file's disc, when known, must be the track's. Numbering restarts on each
// disc, runs on across discs when `runningNumber` gives the place on a
// complete, ordered tracklist, or counts discs in hundreds ("203" is disc 2,
// track 3).
export function comparePosition(
  track: { trackNumber?: unknown; discNumber?: unknown },
  file: { trackNumber?: unknown; discNumber?: unknown },
  runningNumber: number | null = null,
) {
  const fileTrack = positiveNumber(file.trackNumber);
  const trackNumber = positiveNumber(track.trackNumber);
  if (!fileTrack || !(trackNumber || runningNumber)) return "unknown";
  const fileDisc = positiveNumber(file.discNumber);
  const trackDisc = positiveNumber(track.discNumber);
  const discAgrees = !fileDisc || !trackDisc || fileDisc === trackDisc;
  if (!discAgrees) return "different";
  if (fileTrack === trackNumber || fileTrack === runningNumber) return "same";
  return matchesDiscHundredsPosition(fileTrack, trackDisc, trackNumber) ? "same" : "different";
}

// One-to-one: each track takes at most one file and each file at most one
// track, with as many pairs as possible and then the highest total score.
// `edges[trackIndex]` lists the files that track may take.
export function pairTracksWithFiles<Edge extends { fileIndex: number; score: number }>(
  edges: Edge[][],
  fileCount: number,
) {
  const cardinalityBonus = edges.length + 1;
  const weights = edges.map((trackEdges) => {
    const row = new Array<number>(fileCount + edges.length).fill(0);
    for (const edge of trackEdges) {
      row[edge.fileIndex] = cardinalityBonus + edge.score;
    }
    return row;
  });
  const assignedColumns = edges.length && fileCount ? maximumWeightColumns(weights) : [];
  const trackForFile = new Array<number>(fileCount).fill(-1);
  const pairs = assignedColumns.flatMap((fileIndex, trackIndex) => {
    const edge =
      fileIndex < fileCount
        ? edges[trackIndex]?.find((item) => item.fileIndex === fileIndex)
        : null;
    if (!edge) return [];
    trackForFile[fileIndex] = trackIndex;
    return [{ ...edge, trackIndex, fileIndex }];
  });
  const paired = new Set(pairs.map((pair) => pair.trackIndex));
  return {
    pairs,
    unassignedTrackIndexes: edges.flatMap((_, index) => (paired.has(index) ? [] : [index])),
    unassignedFileIndexes: trackForFile.flatMap((track, index) => (track < 0 ? [index] : [])),
  };
}

export function isSameAlbumTitle(
  requested: string | null | undefined,
  observed: string | null | undefined,
) {
  const left = normalizeMatchText(requested);
  return Boolean(left) && left === normalizeMatchText(observed);
}

// A file from the requested album whose position holds a different track is
// probably mislabeled. A file from a single, a compilation, or another
// edition has its own numbering, so its position says nothing, and so does
// a position on a later disc, which starts again at 1.
export function isSiblingTrackPosition(
  request: RecordingRequest,
  actualTrackNumber: unknown,
  actualDiscNumber: unknown = null,
) {
  const expected = Number(request.trackNumber || 0);
  const actual = Number(actualTrackNumber || 0);
  if (!(expected > 0 && actual > 0 && expected !== actual) || Number(actualDiscNumber) > 1) {
    return false;
  }
  const siblingTitle = request.albumTrackTitles?.[actual - 1];
  if (!siblingTitle) return false;
  const title = exactTitleText(request.title);
  return exactTitleText(siblingTitle) !== title || listPlacesRequest(request, expected, title);
}

// A repeated title is told apart by position alone, which needs a list that
// places the request itself: a later disc starts again at 1.
function listPlacesRequest(request: RecordingRequest, expected: number, title: string) {
  return (
    Number(request.discNumber || 1) === 1 &&
    exactTitleText(request.albumTrackTitles?.[expected - 1]) === title
  );
}

// Without a length, the place on the requested album tells a song from its
// demo or remix, which keep the title and sit on a bonus disc or elsewhere.
function isRequestedTrackPosition(
  request: RecordingRequest,
  actualTrackNumber: unknown,
  actualDiscNumber: unknown,
) {
  const expected = Number(request.trackNumber || 0);
  return (
    expected > 0 &&
    Number(actualTrackNumber) === expected &&
    (Number(request.discNumber) || 1) === (Number(actualDiscNumber) || 1)
  );
}

function hasFilenameTitleContradiction(
  prepared: ReturnType<typeof prepareRecordingRequest>,
  observed: RecordingCandidate,
  result: ReturnType<typeof compareRecording>,
  policy: MatchPolicy,
) {
  if (!observed.fileNameTitle || result.evidence.includes("isrc")) {
    return false;
  }
  if (
    hasPreparedNonLatinTitleContradiction(
      prepared,
      observed.fileNameTitle,
      policy.minTitleSimilarity,
    )
  ) {
    return true;
  }
  const bestFilenameSimilarity = bestTitleSimilarity(prepared, observed.fileNameTitle);
  return Boolean(
    result.titleSimilarity >= policy.minTitleSimilarity &&
    titleMatchText(observed.fileNameTitle) &&
    bestFilenameSimilarity < policy.minTitleSimilarity,
  );
}

function classifyVerifiedRecordingDecision(params: {
  request: RecordingRequest;
  observed: RecordingCandidate;
  prepared: ReturnType<typeof prepareRecordingRequest>;
  result: ReturnType<typeof compareRecording>;
  sameAlbum: boolean;
  policy: MatchPolicy;
}) {
  const { request, observed, prepared, result, sameAlbum, policy } = params;
  if (result.contradictions.length) return "no_match";
  if (result.evidence.includes("recording-mbid") || result.evidence.includes("isrc")) {
    return "matched";
  }
  if (!result.evidence.includes("title") || !result.evidence.includes("artist")) {
    return "ambiguous";
  }
  const durationFits =
    result.durationGapMs != null
      ? result.durationGapMs <= policy.selectedDurationGapMs
      : prepared.durations.length === 0 &&
        sameAlbum &&
        isRequestedTrackPosition(request, observed.trackNumber, observed.discNumber);
  return durationFits ? "matched" : "ambiguous";
}

export function verifyDownloadedRecording(
  request: RecordingRequest,
  observed: RecordingCandidate & { album?: string | null },
  policy: MatchPolicy = MATCH_POLICY,
) {
  const prepared = prepareRecordingRequest(request);
  const result = compareRecording(request, observed, policy, prepared);
  const sameAlbum = [request.albumName, ...asNames(request.albumAliases)].some((album) =>
    isSameAlbumTitle(album, observed.album),
  );
  // compareRecording normalizes the request's recording IDs before recording
  // the ISRC evidence, so this check reuses that result.
  const sameIsrc = result.evidence.includes("isrc");
  // A file placed at another track keeps its place unless its ISRC names this
  // recording; the resolver only stamps codes that are unambiguous.
  if (
    sameAlbum &&
    !sameIsrc &&
    isSiblingTrackPosition(request, observed.trackNumber, observed.discNumber)
  ) {
    result.contradictions.push("sibling-track-index");
  }
  if (hasFilenameTitleContradiction(prepared, observed, result, policy)) {
    result.contradictions.push("filename-title");
  }
  // Another song by the same artist with a similar length is not a near
  // match: without its title or recording ID, a file is a different song. A
  // resolved ISRC is its recording ID.
  if (
    !result.evidence.includes("recording-mbid") &&
    !sameIsrc &&
    !result.evidence.includes("title") &&
    !result.contradictions.includes("title")
  ) {
    result.contradictions.push("title");
  }
  const decision = classifyVerifiedRecordingDecision({
    request,
    observed,
    prepared,
    result,
    sameAlbum,
    policy,
  });
  return { decision, ...result, policyVersion: policy.version };
}

// The comparable core of a title, without versions, guests, and promotion.
export function titleKey(title: string | null | undefined, releaseYear?: unknown) {
  return titleMatchText(
    coreMatchTitle(releaseYear == null ? title : stripVersionYear(title, releaseYear)),
  );
}

export function titleSimilarity(
  requested: string | null | undefined,
  offered: string | null | undefined,
  releaseYear?: unknown,
) {
  return keySimilarity(titleKey(requested, releaseYear), titleKey(offered, releaseYear));
}

export const withoutGuests = (title: string | null | undefined) =>
  String(title || "")
    .replace(BRACKETED_GUEST_CREDIT, " ")
    .replace(/\s(?:feat\.?|ft\.?|featuring)\s[^([\-–—]*/giu, " ");

/** The same for every release of a song, so a remaster matches the original. */
export const songKey = (title: string) =>
  titleMatchText(withoutRemasterLabel(withoutGuests(title)));
