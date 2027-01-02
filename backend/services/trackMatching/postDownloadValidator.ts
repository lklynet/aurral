// Unified post-download validator.
//
// One provider-independent identity gate for every downloaded audio file.
// The file is parsed with music-metadata BEFORE Aurral repairs or overwrites
// any tag: the original embedded evidence is what gets validated, so a
// wrong download can never be laundered by writing expected metadata first.
//
// Post-download decisions:
//   VERIFIED   — the actual file is convincingly the requested recording
//   CONFLICTED — contradicted or untrustworthy; orchestrator retries the
//                next candidate/source (junk like karaoke tags never reaches
//                review)
//   AMBIGUOUS  — credible but conflicting evidence; orchestrator may hold
//                the file for review when alternatives are exhausted
//   FAILED     — file unusable (unreadable, quality-floor failure)
//
// Orchestrator compatibility: the result also carries legacy-shaped
// `valid`/`blocked` fields (VERIFIED→valid, AMBIGUOUS→blocked) so the
// existing review routing keeps working unchanged.

import path from "node:path";
import { stat } from "node:fs/promises";
import { availableParallelism } from "node:os";
import type { IAudioMetadata } from "music-metadata";
import { mapWithConcurrency } from "../discovery/helpers.ts";
import { parseFile } from "../musicMetadata.ts";
import { normalizeAlbumKey } from "./titleText.ts";
import { buildTrackRequest, recordingRequest, withRomanizedArtistAlias } from "./trackIdentity.ts";
import {
  claimedTitle,
  getFileBaseName,
  getFileName,
  implausibleBitrateKbps,
  parseFilenameArtistTitle,
} from "./candidateNormalizer.ts";
import {
  bestArtistSimilarity,
  MATCH_POLICY,
  parseListingTitle,
  readIsrc,
  readRecordingMbid,
  titleMatchText,
  titleSimilarity,
  verifyDownloadedRecording,
} from "./nativeMatcher.ts";
import { judgeRelease } from "./releaseJudge.ts";
import { resolveListingFileIsrcs } from "./isrcRecording.ts";
import {
  manifestIndexFor,
  sameRecordingPressingDurations,
  type ReleaseManifest,
} from "../releaseManifest.ts";
import {
  isRequestedYoutubeAlbum,
  isYoutubeMusicVideoTitle,
  readYoutubeFile,
} from "./youtubeEvidence.ts";
import { checkVariantCompatibility, prepareVariantRequest } from "./semanticPolicy.ts";
import { scoreTextMatch } from "../providers/metadataRanking.ts";
import {
  getAlbumByMbid,
  getRecordingReleases,
  type RecordingReleasePlacement,
} from "../providers/metadataProvider.ts";
import { validateParsedQuality } from "../qualityProfile.ts";
import {
  checkAudioIntegrity,
  measureBoundarySilenceMs,
  type AudioIntegrity,
} from "./audioIntegrity.ts";
import { logger } from "../logger.ts";

export const POST_DOWNLOAD_DECISIONS = {
  VERIFIED: "VERIFIED",
  CONFLICTED: "CONFLICTED",
  AMBIGUOUS: "AMBIGUOUS",
  FAILED: "FAILED",
};

type ValidationRequest = NonNullable<Parameters<typeof buildTrackRequest>[0]> & {
  upgradeForJobId?: string | null;
  manualReplacementSearch?: boolean;
};

export type SourceAudioMetadata = {
  title?: string | null;
  artists?: string[];
  album?: string | null;
  videoTitle?: string | null;
  channel?: string | null;
};

type ValidationOptions = {
  parseFile?: typeof parseFile;
  parsed?: IAudioMetadata;
  strict?: boolean;
  manualSelection?: boolean;
  albumImport?: boolean;
  release?: ReleaseManifest | null;
  loadPressingRelease?: () => Promise<ReleaseManifest | null>;
  isrcRecordingMbid?: string | null;
  sourceMetadata?: SourceAudioMetadata | null;
  exactSource?: boolean;
};

type ParsedFile = { filePath: string; parsed: IAudioMetadata };
type VerificationResult = ReturnType<typeof verifyDownloadedRecording>;

const MANUAL_RELEASE_FILE_TITLE_THRESHOLD = 70;
const STRICT_DURATION_GAP_MS = 1000;
const MAX_SILENCE_CORRECTION_GAP_MS = 5000;
const MIN_BOUNDARY_PADDING_MS = 1000;
// Beyond this, a file with the requested title is a different edit, a
// hidden-track rip, or a different song, never something worth a review.
const REVIEW_MAX_DURATION_GAP_MS = 30000;

function readTagText(value: unknown) {
  return String(value || "").trim() || null;
}

function rawString(value: unknown) {
  return typeof value === "string" ? value : undefined;
}

function normalizeValidationRequest(
  request: ValidationRequest | undefined,
  context: ValidationRequest | undefined,
) {
  const source: ValidationRequest = request || context || {};
  return {
    ...buildTrackRequest(source),
    upgradeForJobId: source.upgradeForJobId || null,
    manualReplacementSearch: source.manualReplacementSearch === true,
  };
}

// "01 Correct Track" -> "Correct Track"; "07. Song" -> "Song". A bare space
// separator only counts when the remainder keeps more than one word, so
// numeric titles such as "99 Problems" survive.
function stripLeadingTrackNumber(baseName: string) {
  const raw = String(baseName || "").trim();
  const punctuated = /^\s*\d{1,3}\s*[-._)\]]\s*(.+)$/.exec(raw)?.[1]?.trim();
  if (punctuated) return punctuated;
  const remainder = /^\s*\d{1,3}\s+(\S.*)$/.exec(raw)?.[1]?.trim();
  if (remainder && /\s/.test(remainder)) return remainder;
  return raw || null;
}

function readDurationMsFromParsed(parsed: IAudioMetadata) {
  const seconds = Number(parsed.format.duration || 0);
  return seconds > 0 ? Math.round(seconds * 1000) : null;
}

function evidencePath(filePath: string, source?: string) {
  // slskd appends .NET ticks before the extension when the original name is taken.
  return source === "soulseek" ? filePath.replace(/_6\d{17}(?=\.[^./\\]+$)/u, "") : filePath;
}

// A downloaded file as the release judge reads a listing entry.
export function downloadedFileEvidence(
  filePath: string,
  parsed: IAudioMetadata,
  { album = null, source }: { album?: string | null; source?: string } = {},
) {
  const listedPath = evidencePath(filePath, source);
  const listing = parseListingTitle(listedPath, { album });
  return {
    title: String(parsed.common.title || listing.title || "").trim(),
    artists: [...new Set([parsed.common.artist, ...(parsed.common.artists ?? [])].filter(Boolean))],
    durationMs: readDurationMsFromParsed(parsed),
    trackNumber: parsed.common.trackNumber || listing.trackNumber || null,
    discNumber: parsed.common.discNumber || listing.discNumber || null,
    recordingMbid: readRecordingMbid(parsed.common.mbRecordingId),
    isrc: readIsrc(parsed.common.isrcs),
    album: String(parsed.common.album || "").trim() || null,
    filename: path.basename(listedPath),
    path: filePath,
  };
}

// Builds the canonical candidate representation from what the FILE itself
// claims (embedded tags first, filename as secondary evidence). This is the
// evidence that gets validated — never the values Aurral is about to write.
type PreDownloadCandidate = {
  provider?: { id?: string | null; uploader?: string | null } | null;
  raw?: Record<string, unknown> | null;
};

function roundedFiniteOrNull(value: unknown) {
  return value != null && Number.isFinite(Number(value)) ? Math.round(Number(value)) : null;
}

function roundedPositiveOrNull(value: unknown) {
  return Number(value) > 0 ? Math.round(Number(value)) : null;
}

function readActualQuality(format: IAudioMetadata["format"]) {
  return {
    format: String(format.container || "").toLowerCase() || null,
    bitrate: roundedPositiveOrNull(format.bitrate),
    bitDepth: roundedPositiveOrNull(format.bitsPerSample),
    sampleRate: roundedPositiveOrNull(format.sampleRate),
  };
}

function readProviderUploader(
  preDownloadCandidate: PreDownloadCandidate | null,
  sourceMetadata?: SourceAudioMetadata | null,
) {
  const raw = preDownloadCandidate?.raw;
  return (
    preDownloadCandidate?.provider?.uploader ||
    raw?.channel ||
    raw?.uploader ||
    readTagText(sourceMetadata?.channel) ||
    null
  );
}

function readActualProvider(
  preDownloadCandidate: PreDownloadCandidate | null,
  sourceMetadata?: SourceAudioMetadata | null,
) {
  return {
    id: preDownloadCandidate?.provider?.id || null,
    uploader: readProviderUploader(preDownloadCandidate, sourceMetadata),
  };
}

function readUniqueTagTexts(values: readonly unknown[]) {
  return [...new Set(values.map((entry) => readTagText(entry)).filter((entry) => entry !== null))];
}

function readActualArtists(
  common: IAudioMetadata["common"],
  sourceMetadata: SourceAudioMetadata | null,
) {
  const embedded = readUniqueTagTexts([
    common.artist,
    ...(Array.isArray(common.artists) ? common.artists : []),
    common.albumArtist,
  ]);
  return embedded.length ? embedded : readUniqueTagTexts(sourceMetadata?.artists ?? []);
}

function readActualTitleFields(
  common: IAudioMetadata["common"],
  baseName: string,
  sourceMetadata: SourceAudioMetadata | null,
) {
  const taggedTitle = readTagText(common.title) || readTagText(sourceMetadata?.title);
  const filenameTitle = taggedTitle ? null : stripLeadingTrackNumber(baseName);
  const title = taggedTitle || baseName;
  return {
    title,
    filenameTitle,
    cleanedTitle: claimedTitle(taggedTitle || filenameTitle || title),
    album: readTagText(common.album) || readTagText(sourceMetadata?.album),
  };
}

export function buildActualFileCandidate(
  parsed: IAudioMetadata,
  filePath: string,
  source: string | undefined,
  preDownloadCandidate: PreDownloadCandidate | null = null,
  sourceMetadata: SourceAudioMetadata | null = null,
) {
  const { common } = parsed;
  const fileName = getFileName(evidencePath(filePath, source));
  const baseName = getFileBaseName(fileName);
  return {
    source,
    ...readActualTitleFields(common, baseName, sourceMetadata),
    artists: readActualArtists(common, sourceMetadata),
    durationMs: readDurationMsFromParsed(parsed),
    year: roundedFiniteOrNull(common.year),
    trackNumber: roundedFiniteOrNull(common.trackNumber),
    discNumber: roundedFiniteOrNull(common.discNumber),
    recordingMbid: readRecordingMbid(common.mbRecordingId) || null,
    isrc: readIsrc(common.isrcs),
    releaseMbid: readTagText(common.mbReleaseId) || null,
    filename: fileName,
    path: filePath,
    quality: readActualQuality(parsed.format),
    provider: readActualProvider(preDownloadCandidate, sourceMetadata),
    raw: preDownloadCandidate?.raw || {},
  };
}

function joinPhrases(phrases: string[]) {
  return phrases.length > 1
    ? `${phrases.slice(0, -1).join(", ")} and ${phrases.at(-1)}`
    : phrases[0];
}

function describeReviewReason({
  verification,
  titleAgrees,
  artists,
  actualDurationMs,
  requestedDurationMs,
  maxDurationGapMs,
}: {
  verification: VerificationResult;
  titleAgrees: boolean;
  artists: unknown[];
  actualDurationMs: number | null;
  requestedDurationMs: number | null;
  maxDurationGapMs: number;
}) {
  const issues = [];
  const gap = verification.durationGapMs;
  if (gap == null) {
    issues.push("has no comparable length");
  } else if (gap > maxDurationGapMs) {
    const seconds = (Math.ceil(gap / 100) / 10).toFixed(1);
    issues.push(
      `is ${seconds}s ${(actualDurationMs ?? 0) > (requestedDurationMs ?? 0) ? "longer" : "shorter"} than the requested track`,
    );
  }
  if (!verification.evidence.includes("title") || !titleAgrees) {
    issues.push("has a title that only partly matches the requested track");
  }
  if (!verification.evidence.includes("artist")) {
    issues.push(
      artists.length
        ? "has an artist tag that only partly matches the requested artist"
        : "has no artist tag",
    );
  }
  return `downloaded file ${joinPhrases(issues)}`;
}

const NAMED_VARIANT_TAGS = [
  "karaoke",
  "live",
  "remix",
  "acoustic",
  "instrumental",
  "demo",
  "edit",
  "cover",
  "nightcore",
];

function computeReleaseDurationWindow(
  trackRequest: ReturnType<typeof normalizeValidationRequest>,
  isrcRecordingMbid: string | null,
) {
  const requestedRecordingIds = new Set(
    [trackRequest.recordingMbid, ...trackRequest.recordingMbidAliases]
      .map(readRecordingMbid)
      .filter((id): id is string => id !== null),
  );
  const isrcRecordingId = readRecordingMbid(isrcRecordingMbid);
  const isrcNamesRequestedRecording =
    isrcRecordingId !== null && requestedRecordingIds.has(isrcRecordingId);
  return isrcNamesRequestedRecording
    ? MATCH_POLICY.maxDurationGapMs
    : MATCH_POLICY.selectedDurationGapMs;
}

function resolveCandidateFilenameTitle(
  actualFilename: string,
  trackRequest: ReturnType<typeof normalizeValidationRequest>,
  requestedArtists: string[],
  hasYtdlpIdFilename: boolean,
) {
  const listedTitle = parseListingTitle(actualFilename).title;
  // "Artist [Album] 08 - Title" names more than the artist before the title,
  // so the last part counts when it is closer to the requested title.
  const filenameTitle =
    parseFilenameArtistTitle(listedTitle, requestedArtists).title ||
    [listedTitle, claimedTitle(listedTitle)]
      .filter((option): option is string => Boolean(option))
      .reduce<string | null>(
        (kept, option) =>
          kept === null ||
          titleSimilarity(trackRequest.trackName, option, trackRequest.releaseYear) >
            titleSimilarity(trackRequest.trackName, kept, trackRequest.releaseYear)
            ? option
            : kept,
        null,
      );
  if (hasYtdlpIdFilename) return null;
  const shouldKeep =
    /\s[-–—]\s|\b(?:live|remix|karaoke|instrumental|acoustic|demo|edit|cover|nightcore)\b/iu.test(
      actualFilename,
    ) || /(?!\p{Script=Latin})\p{L}/u.test(`${trackRequest.trackName} ${filenameTitle}`);
  return shouldKeep ? filenameTitle : null;
}

function formatValidationContradictions(
  verification: VerificationResult,
  isEditionMismatch: boolean,
  actual: ReturnType<typeof buildActualFileCandidate>,
) {
  return verification.contradictions.map((entry) => {
    if (isEditionMismatch) return "edition-mismatch";
    if (entry === "recording-mbid") return "recording-mbid-conflict";
    if (entry === "variant" || entry === "filename-variant") {
      const namedVariant = NAMED_VARIANT_TAGS.find((name) =>
        new RegExp(`\\b${name}\\b`, "iu").test(`${actual.title} ${actual.filename}`),
      );
      return namedVariant || entry;
    }
    return entry;
  });
}

function resolvePostDownloadMaxGapMs(params: {
  hasRelease: boolean;
  releaseDurationGapMs: number;
  exactIdentity: boolean;
  strict: boolean;
  tagsConfirmIdentity: boolean;
}) {
  if (params.hasRelease) return params.releaseDurationGapMs;
  if (params.exactIdentity) return MATCH_POLICY.maxDurationGapMs;
  if (params.strict && !params.tagsConfirmIdentity) return STRICT_DURATION_GAP_MS;
  return MATCH_POLICY.selectedDurationGapMs;
}

function resolvePostDownloadDecision(
  matched: boolean,
  durationUncertain: boolean,
  reviewable: boolean,
  automaticUpgrade: boolean,
) {
  if (matched && !durationUncertain) return POST_DOWNLOAD_DECISIONS.VERIFIED;
  if (reviewable && !automaticUpgrade) return POST_DOWNLOAD_DECISIONS.AMBIGUOUS;
  return POST_DOWNLOAD_DECISIONS.CONFLICTED;
}

function resolvePostDownloadReason(params: {
  decision: string;
  isEditionMismatch: boolean;
  reviewReason: string | null;
  contradictions: string[];
}) {
  if (params.decision === POST_DOWNLOAD_DECISIONS.VERIFIED) return null;
  if (params.isEditionMismatch) {
    return "edition-mismatch: downloaded file is from another edition of the requested release group";
  }
  if (params.reviewReason) return params.reviewReason;
  if (params.contradictions.length) {
    return `downloaded file contradicts the requested recording: ${params.contradictions.join(", ")}`;
  }
  return "downloaded file has no original identity tags";
}

function readYoutubeValidationOverlay(
  source: string | undefined,
  actual: ReturnType<typeof buildActualFileCandidate>,
  requestedArtists: string[],
  trackName: string | null,
  sourceMetadata?: SourceAudioMetadata | null,
) {
  // A YouTube Music song carries its own track, artists, and album, so its
  // metadata is read as any other file's.
  if (source !== "ytdlp" || actual.raw.song === true) return null;
  return readYoutubeFile(
    {
      tagTitle: actual.title,
      tagArtists: actual.artists,
      videoTitle: rawString(actual.raw.title) || readTagText(sourceMetadata?.videoTitle),
      channel: rawString(actual.provider.uploader),
    },
    requestedArtists,
    trackName,
  );
}

function isReleaseGroupEditionMismatch(
  parsed: IAudioMetadata,
  options: ValidationOptions,
  trackRequest: ReturnType<typeof normalizeValidationRequest>,
  verification: VerificationResult,
) {
  const fileReleaseGroupMbid = readTagText(parsed.common.mbReleaseGroupId);
  const requestedReleaseGroupMbid = String(
    options.release?.releaseGroupMbid || trackRequest.albumMbid || "",
  ).trim();
  const sameReleaseGroup = Boolean(
    fileReleaseGroupMbid &&
    requestedReleaseGroupMbid &&
    fileReleaseGroupMbid.toLowerCase() === requestedReleaseGroupMbid.toLowerCase(),
  );
  return (
    sameReleaseGroup &&
    verification.contradictions.length > 0 &&
    verification.contradictions.every(
      (entry) => entry === "recording-mbid" || entry === "isrc-recording-mbid",
    )
  );
}

function isDurationOnlyReviewableConflict(
  hasOriginalIdentityTags: boolean,
  verification: VerificationResult,
) {
  return (
    hasOriginalIdentityTags &&
    verification.contradictions.length === 1 &&
    verification.contradictions[0] === "duration" &&
    verification.durationGapMs !== null &&
    verification.durationGapMs <= REVIEW_MAX_DURATION_GAP_MS &&
    verification.evidence.includes("title") &&
    verification.evidence.includes("artist")
  );
}

function runDownloadedRecordingVerification(params: {
  actual: ReturnType<typeof buildActualFileCandidate>;
  trackRequest: ReturnType<typeof normalizeValidationRequest>;
  source: string | undefined;
  options: ValidationOptions;
  isrcRecordingMbid: string | null;
  releaseDurationGapMs: number;
  youtube: ReturnType<typeof readYoutubeValidationOverlay>;
  requestedArtists: string[];
}) {
  const {
    actual,
    trackRequest,
    source,
    options,
    isrcRecordingMbid,
    releaseDurationGapMs,
    youtube,
    requestedArtists,
  } = params;
  const hasYtdlpIdFilename =
    source === "ytdlp" && getFileBaseName(actual.filename) === readTagText(actual.provider.id);
  const importedRelease = options.albumImport === true ? options.release : null;
  return verifyDownloadedRecording(
    recordingRequest(trackRequest, importedRelease),
    {
      title: youtube ? youtube.title : actual.title,
      versionTitle: youtube?.versionTitle,
      fileNameTitle: resolveCandidateFilenameTitle(
        actual.filename,
        trackRequest,
        requestedArtists,
        hasYtdlpIdFilename,
      ),
      artists: youtube ? youtube.artists : actual.artists,
      durationMs: actual.durationMs,
      recordingMbid: actual.recordingMbid,
      isrcRecordingMbid,
      album: actual.album,
      path: actual.path,
      filename: hasYtdlpIdFilename ? null : actual.filename,
      trackNumber: actual.trackNumber,
      discNumber: actual.discNumber,
    },
    options.release ? { ...MATCH_POLICY, maxDurationGapMs: releaseDurationGapMs } : MATCH_POLICY,
  );
}

function isExactReleaseIdentity(params: {
  parsed: IAudioMetadata;
  actual: ReturnType<typeof buildActualFileCandidate>;
  trackRequest: ReturnType<typeof normalizeValidationRequest>;
  source: string | undefined;
  sourceMetadata?: SourceAudioMetadata | null;
  youtube: ReturnType<typeof readYoutubeValidationOverlay>;
  verification: VerificationResult;
}) {
  const { parsed, actual, trackRequest, source, sourceMetadata, youtube, verification } = params;
  const hasOriginalTitle = Boolean(
    readTagText(parsed.common.title) || readTagText(sourceMetadata?.title),
  );
  const tagsConfirmIdentity =
    hasOriginalTitle &&
    verification.evidence.includes("title") &&
    verification.evidence.includes("artist");
  // Editions of one recording differ by a few seconds of mastering, fade, or
  // silence, so an exact title and artist allow the matcher's full duration
  // window, as Lidarr does. A YouTube upload needs to be the artist's own
  // audio upload too: re-uploads are often re-timed. A YouTube Music song on
  // another album may be another mix or a live take of the same title.
  const releaseAudio = youtube
    ? youtube.officialAudio
    : source !== "ytdlp" ||
      isRequestedYoutubeAlbum(trackRequest, actual.album || rawString(actual.raw.album));
  return {
    tagsConfirmIdentity,
    exactIdentity: tagsConfirmIdentity && verification.titleSimilarity === 1 && releaseAudio,
  };
}

function hasRecordingProof(verification: VerificationResult) {
  return verification.evidence.includes("recording-mbid") || verification.evidence.includes("isrc");
}

function hasDurationUncertainty(verification: VerificationResult, maxDurationGapMs: number) {
  return (
    verification.durationGapMs != null &&
    verification.durationGapMs > maxDurationGapMs &&
    !hasRecordingProof(verification)
  );
}

function hasOriginalIdentityEvidence(
  parsed: IAudioMetadata,
  sourceMetadata?: SourceAudioMetadata | null,
) {
  return Boolean(
    readTagText(parsed.common.title) ||
    readTagText(parsed.common.artist) ||
    readTagText(sourceMetadata?.title) ||
    (sourceMetadata?.artists?.length ?? 0) > 0,
  );
}

function classifyIdentityDecision(params: {
  parsed: IAudioMetadata;
  actual: ReturnType<typeof buildActualFileCandidate>;
  trackRequest: ReturnType<typeof normalizeValidationRequest>;
  source: string | undefined;
  options: ValidationOptions;
  strict: boolean;
  releaseDurationGapMs: number;
  youtube: ReturnType<typeof readYoutubeValidationOverlay>;
  verification: VerificationResult;
}) {
  const {
    parsed,
    actual,
    trackRequest,
    source,
    options,
    strict,
    releaseDurationGapMs,
    youtube,
    verification,
  } = params;
  const hasOriginalIdentityTags = hasOriginalIdentityEvidence(parsed, options.sourceMetadata);
  const { tagsConfirmIdentity, exactIdentity } = isExactReleaseIdentity({
    parsed,
    actual,
    trackRequest,
    source,
    sourceMetadata: options.sourceMetadata,
    youtube,
    verification,
  });
  const maxDurationGapMs = resolvePostDownloadMaxGapMs({
    hasRelease: Boolean(options.release),
    releaseDurationGapMs,
    exactIdentity,
    strict,
    tagsConfirmIdentity,
  });
  const durationUncertain = hasDurationUncertainty(verification, maxDurationGapMs);
  // Uploaders add words such as "Concept" or "Reworked" that no version rule
  // knows, so a YouTube title must match exactly.
  const titleAgrees = source !== "ytdlp" || verification.titleSimilarity === 1;
  const exactCleanDurationMatch =
    exactIdentity && verification.contradictions.length === 0 && verification.durationGapMs != null;
  const matched = titleAgrees && (verification.decision === "matched" || exactCleanDurationMatch);
  const reviewable =
    isDurationOnlyReviewableConflict(hasOriginalIdentityTags, verification) ||
    (verification.decision !== "no_match" && hasOriginalIdentityTags);
  // The Library already has a copy, so an automatic upgrade that is not
  // verified is dropped instead of asking anyone to review it.
  const automaticUpgrade =
    Boolean(trackRequest.upgradeForJobId) && !trackRequest.manualReplacementSearch;
  const decision = resolvePostDownloadDecision(
    matched,
    durationUncertain,
    reviewable,
    automaticUpgrade,
  );
  return { decision, reviewable, titleAgrees, maxDurationGapMs };
}

function exactSourceIdentity(
  actual: ReturnType<typeof buildActualFileCandidate>,
  trackRequest: ReturnType<typeof normalizeValidationRequest>,
  verification: VerificationResult,
) {
  const gap = verification.durationGapMs;
  const conflict = gap != null && gap > MATCH_POLICY.maxDurationGapMs;
  if (!conflict) {
    return {
      decision: POST_DOWNLOAD_DECISIONS.VERIFIED,
      reason: null,
      contradictions: [],
      verification,
    };
  }
  const seconds = (Math.ceil(gap / 100) / 10).toFixed(1);
  const direction =
    (actual.durationMs ?? 0) > (trackRequest.durationMs ?? 0) ? "longer" : "shorter";
  return {
    decision: POST_DOWNLOAD_DECISIONS.CONFLICTED,
    reason: `downloaded file is ${seconds}s ${direction} than the requested track`,
    contradictions: ["duration"],
    verification,
  };
}

function evaluateDownloadedRecordingIdentity(params: {
  parsed: IAudioMetadata;
  actual: ReturnType<typeof buildActualFileCandidate>;
  trackRequest: ReturnType<typeof normalizeValidationRequest>;
  source: string | undefined;
  options: ValidationOptions;
  strict: boolean;
  isrcRecordingMbid: string | null;
}) {
  const { parsed, actual, source, options, strict, isrcRecordingMbid } = params;
  const album = source === "soulseek" && normalizeAlbumKey(actual.album);
  const trackRequest =
    album && album === normalizeAlbumKey(params.trackRequest.albumName)
      ? withRomanizedArtistAlias(params.trackRequest)
      : params.trackRequest;
  const releaseDurationGapMs = computeReleaseDurationWindow(trackRequest, isrcRecordingMbid);
  const requestedArtists = [trackRequest.artistName, ...trackRequest.artistAliases].filter(
    (name): name is string => Boolean(name),
  );
  const youtube = readYoutubeValidationOverlay(
    source,
    actual,
    requestedArtists,
    trackRequest.trackName,
    options.sourceMetadata,
  );
  const verification = runDownloadedRecordingVerification({
    actual,
    trackRequest,
    source,
    options,
    isrcRecordingMbid,
    releaseDurationGapMs,
    youtube,
    requestedArtists,
  });
  if (options.exactSource) return exactSourceIdentity(actual, trackRequest, verification);
  const isEditionMismatch = isReleaseGroupEditionMismatch(
    parsed,
    options,
    trackRequest,
    verification,
  );
  const contradictions = formatValidationContradictions(verification, isEditionMismatch, actual);
  const { decision, reviewable, titleAgrees, maxDurationGapMs } = classifyIdentityDecision({
    parsed,
    actual,
    trackRequest,
    source,
    options,
    strict,
    releaseDurationGapMs,
    youtube,
    verification,
  });
  const reviewReason =
    decision !== POST_DOWNLOAD_DECISIONS.VERIFIED && reviewable
      ? describeReviewReason({
          verification,
          titleAgrees,
          artists: youtube ? youtube.artists : actual.artists,
          actualDurationMs: actual.durationMs,
          requestedDurationMs: trackRequest.durationMs,
          maxDurationGapMs,
        })
      : null;
  const reason = resolvePostDownloadReason({
    decision,
    isEditionMismatch,
    reviewReason,
    contradictions,
  });
  return { decision, reason, contradictions, verification };
}

function hasOnlyPressingDurationMismatch(
  initial: ReturnType<typeof evaluateDownloadedRecordingIdentity>,
) {
  const evidence = initial.verification;
  return (
    initial.decision !== POST_DOWNLOAD_DECISIONS.VERIFIED &&
    (evidence.durationGapMs ?? 0) > MATCH_POLICY.selectedDurationGapMs &&
    evidence.titleSimilarity === 1 &&
    evidence.artistSimilarity === 1 &&
    initial.contradictions.every((reason) => reason === "duration")
  );
}

function conflictsWithPressingGroup(
  parsed: IAudioMetadata,
  request: ReturnType<typeof normalizeValidationRequest>,
  verification: VerificationResult,
) {
  const fileGroup = readTagText(parsed.common.mbReleaseGroupId)?.toLowerCase();
  const requestGroup = request.albumMbid?.toLowerCase();
  return Boolean(
    fileGroup && requestGroup && fileGroup !== requestGroup && !hasRecordingProof(verification),
  );
}

type IdentityParams = Parameters<typeof evaluateDownloadedRecordingIdentity>[0];

async function verifyWithBoundarySilence(
  params: IdentityParams,
  initial: ReturnType<typeof evaluateDownloadedRecordingIdentity>,
) {
  const { actual, trackRequest } = params;
  const actualMs = actual.durationMs;
  const targetMs = trackRequest.durationMs;
  if (params.source !== "ytdlp" || !actualMs || !targetMs || initial.contradictions.length)
    return initial;
  if (
    !hasOnlyPressingDurationMismatch(initial) ||
    actualMs <= targetMs ||
    actualMs - targetMs > MAX_SILENCE_CORRECTION_GAP_MS
  )
    return initial;
  const paddingMs = await measureBoundarySilenceMs(actual.path, actualMs);
  if (
    paddingMs < MIN_BOUNDARY_PADDING_MS ||
    Math.abs(actualMs - paddingMs - targetMs) > MATCH_POLICY.selectedDurationGapMs
  )
    return initial;

  const result = evaluateDownloadedRecordingIdentity({
    ...params,
    actual: { ...actual, durationMs: actualMs - paddingMs },
  });
  if (result.decision !== POST_DOWNLOAD_DECISIONS.VERIFIED) return initial;
  result.verification.evidence.push("boundary-silence");
  return result;
}

function youtubeAlternateAlbum({ actual, parsed, source, trackRequest }: IdentityParams) {
  if (source !== "ytdlp" || !actual.album || !trackRequest.albumName) return null;
  // A held file can outlive its search result. In that case require the original
  // title tag verbatim after normalization, before YouTube title cleanup.
  // Keep the video checks active and require catalogue evidence for the album.
  if (actual.raw.song !== true) {
    const tagTitle = titleMatchText(parsed.common.title);
    if (
      actual.raw.song != null ||
      actual.provider.id ||
      actual.provider.uploader ||
      actual.raw.title ||
      !tagTitle ||
      tagTitle !== titleMatchText(trackRequest.trackName)
    ) {
      return null;
    }
  }
  return isRequestedYoutubeAlbum(trackRequest, actual.album) ? null : actual.album;
}

async function youtubeAlbumDurations(params: IdentityParams, durationGapMs: number) {
  const { actual, parsed, trackRequest } = params;
  const recordingMbid = readRecordingMbid(trackRequest.recordingMbid);
  const albumName = youtubeAlternateAlbum(params);
  if (!recordingMbid || !albumName || durationGapMs > MATCH_POLICY.maxDurationGapMs) return [];

  const { artist, artists, mbReleaseGroupId } = parsed.common;
  const wantedArtists = [trackRequest.artistName, ...trackRequest.artistAliases];
  if (bestArtistSimilarity(wantedArtists, [artist || "", ...(artists ?? [])]) !== 1) return [];

  const taggedAlbum = { ...trackRequest, albumName };
  const fileGroup = mbReleaseGroupId?.toLowerCase();
  const fileRelease = actual.releaseMbid?.toLowerCase();
  const lookup = await getRecordingReleases(recordingMbid).catch(() => null);
  return (lookup?.placements ?? [])
    .filter(
      (placement) =>
        placement.status === "Official" &&
        (!fileGroup || placement.releaseGroupMbid.toLowerCase() === fileGroup) &&
        (!fileRelease || placement.releaseMbid.toLowerCase() === fileRelease) &&
        (isRequestedYoutubeAlbum(taggedAlbum, placement.releaseTitle) ||
          isRequestedYoutubeAlbum(taggedAlbum, placement.releaseGroupTitle)),
    )
    .flatMap((placement) => placement.tracks.map((track) => track.durationMs))
    .filter((duration): duration is number => duration != null && duration > 0);
}

type TaggedCatalogueRelease = { title: string; releaseId?: string; groupId?: string };

function catalogueReleaseMatchesTags(
  placement: RecordingReleasePlacement,
  tags: TaggedCatalogueRelease | undefined,
) {
  if (!tags) return true;
  return (
    (!tags.releaseId || placement.releaseMbid.toLowerCase() === tags.releaseId) &&
    (!tags.groupId || placement.releaseGroupMbid.toLowerCase() === tags.groupId) &&
    [placement.releaseTitle, placement.releaseGroupTitle].some(
      (title) => titleMatchText(title) === tags.title,
    )
  );
}

async function corroboratedRecordingDurations(
  recordingMbid: string,
  actualMs: number,
  request: ReturnType<typeof normalizeValidationRequest>,
  taggedRelease?: TaggedCatalogueRelease,
) {
  const lookup = await getRecordingReleases(recordingMbid).catch(() => null);
  const expectedVersion = prepareVariantRequest(request);
  const checkedLabels = new Map<string, string[][] | null>();
  const lengthsByGroup = new Map<string, number>();
  let taggedReleaseAgrees = !taggedRelease;
  for (const placement of lookup?.placements ?? []) {
    if (placement.status !== "Official") continue;
    const releaseLabels = { album: [placement.releaseTitle, placement.releaseGroupTitle] };
    if (
      checkVariantCompatibility(null, releaseLabels, expectedVersion, checkedLabels)
        .contextContradictions.length
    )
      continue;
    for (const track of placement.tracks) {
      const length = track.durationMs;
      if (length && Math.abs(length - actualMs) <= MATCH_POLICY.selectedDurationGapMs) {
        lengthsByGroup.set(placement.releaseGroupMbid, length);
        taggedReleaseAgrees ||= catalogueReleaseMatchesTags(placement, taggedRelease);
      }
    }
  }
  return taggedReleaseAgrees && lengthsByGroup.size >= 2 ? [...lengthsByGroup.values()] : [];
}

async function requestedReleaseTrack(
  request: ReturnType<typeof normalizeValidationRequest>,
  recordingMbid: string,
) {
  if (!request.albumMbid || !request.releaseMbid) return null;
  const album = await getAlbumByMbid(request.albumMbid, { withFallbackReleases: true }).catch(
    () => null,
  );
  const release = album?.releases.find(
    (release) => release.status === "Official" && release.id === request.releaseMbid,
  );
  const matches = release?.tracks.filter(
    (track) =>
      track.recordingId === recordingMbid &&
      (!request.trackNumber || track.trackPosition === request.trackNumber) &&
      (!request.discNumber || (track.mediumNumber || 1) === request.discNumber),
  );
  return matches?.length === 1 ? matches[0] : null;
}

function needsMissingReference(
  { parsed, source, actual, trackRequest }: IdentityParams,
  initial: ReturnType<typeof evaluateDownloadedRecordingIdentity>,
) {
  return (
    source === "ytdlp" &&
    initial.decision !== POST_DOWNLOAD_DECISIONS.VERIFIED &&
    !trackRequest.durationMs &&
    !trackRequest.pressingDurationsMs.length &&
    initial.verification.titleSimilarity === 1 &&
    initial.contradictions.every((reason) => reason === "artist") &&
    !conflictsWithPressingGroup(parsed, trackRequest, initial.verification) &&
    (!actual.album || isRequestedYoutubeAlbum(trackRequest, actual.album))
  );
}

async function verifyWithMissingReference(
  params: IdentityParams,
  initial: ReturnType<typeof evaluateDownloadedRecordingIdentity>,
) {
  const { actual, parsed, trackRequest } = params;
  const recordingMbid = readRecordingMbid(trackRequest.recordingMbid);
  const actualMs = actual.durationMs;
  if (!recordingMbid || !actualMs || !needsMissingReference(params, initial)) return initial;

  const track = await requestedReleaseTrack(trackRequest, recordingMbid);
  if (!track?.credits?.length) return initial;
  const catalogueArtists = track.credits.map((credit) => credit.name);
  const { artist, artists = [] } = parsed.common;
  const actualArtists = [artist, ...artists];
  if (bestArtistSimilarity(catalogueArtists, actualArtists) !== 1) return initial;

  const lengths = track.durationMs
    ? [track.durationMs]
    : await corroboratedRecordingDurations(recordingMbid, actualMs, trackRequest);
  if (!lengths.some((ms) => Math.abs(ms - actualMs) <= MATCH_POLICY.selectedDurationGapMs))
    return initial;
  const result = evaluateDownloadedRecordingIdentity({
    ...params,
    trackRequest: {
      ...trackRequest,
      artistAliases: [...new Set([...trackRequest.artistAliases, ...catalogueArtists])],
      pressingDurationsMs: lengths,
    },
  });
  return result.decision === POST_DOWNLOAD_DECISIONS.VERIFIED ? result : initial;
}

function permitsUnlabelledCatalogueTiming({
  actual,
  parsed,
  source,
  trackRequest,
}: IdentityParams) {
  const { title, artist, artists = [], mbReleaseGroupId } = parsed.common;
  return (
    source === "ytdlp" &&
    !actual.album &&
    !actual.releaseMbid &&
    !mbReleaseGroupId &&
    !isYoutubeMusicVideoTitle(rawString(actual.raw.title)) &&
    Boolean(title && titleMatchText(title) === titleMatchText(trackRequest.trackName)) &&
    bestArtistSimilarity(
      [trackRequest.artistName, ...trackRequest.artistAliases],
      [artist, ...artists],
    ) === 1
  );
}

function unlabelledCatalogueDurations(
  params: IdentityParams,
  actualMs: number,
  initialGapMs: number | null,
) {
  const { trackRequest } = params;
  const recordingMbid = readRecordingMbid(trackRequest.recordingMbid);
  if (
    !recordingMbid ||
    (initialGapMs ?? Infinity) > MATCH_POLICY.maxDurationGapMs ||
    !permitsUnlabelledCatalogueTiming(params)
  )
    return [];
  return corroboratedRecordingDurations(recordingMbid, actualMs, trackRequest);
}

function usenetCatalogueDurations(params: IdentityParams, actualMs: number) {
  const { actual, parsed, source, trackRequest } = params;
  const recordingMbid = readRecordingMbid(trackRequest.recordingMbid);
  const title = titleMatchText(parsed.common.album);
  if (
    source !== "usenet" ||
    !title ||
    !recordingMbid ||
    titleMatchText(parsed.common.title) !== titleMatchText(trackRequest.trackName) ||
    bestArtistSimilarity(
      [trackRequest.artistName, ...trackRequest.artistAliases],
      [parsed.common.artist || "", ...(parsed.common.artists ?? [])],
    ) !== 1
  ) {
    return [];
  }
  return corroboratedRecordingDurations(recordingMbid, actualMs, trackRequest, {
    title,
    releaseId: actual.releaseMbid?.toLowerCase(),
    groupId: parsed.common.mbReleaseGroupId?.toLowerCase(),
  });
}

async function alternativeReferenceDurations(
  params: IdentityParams,
  initial: ReturnType<typeof evaluateDownloadedRecordingIdentity>,
  actualDurationMs: number,
) {
  const { parsed, trackRequest, options } = params;
  const nearFile = (duration: number) =>
    Math.abs(duration - actualDurationMs) <= MATCH_POLICY.selectedDurationGapMs;
  if (
    trackRequest.releaseMbid &&
    !conflictsWithPressingGroup(parsed, trackRequest, initial.verification)
  ) {
    const release = options.release ?? (await options.loadPressingRelease?.().catch(() => null));
    if (release) {
      const lengths = sameRecordingPressingDurations(trackRequest, release).filter(nearFile);
      if (lengths.length) return lengths;
    }
  }
  const usenetLengths = await usenetCatalogueDurations(params, actualDurationMs);
  if (usenetLengths.length) return usenetLengths;
  const alternates = await youtubeAlbumDurations(
    params,
    initial.verification.durationGapMs ?? Infinity,
  );
  const albumLengths = alternates.filter(nearFile);
  if (albumLengths.length) return albumLengths;
  return unlabelledCatalogueDurations(params, actualDurationMs, initial.verification.durationGapMs);
}

async function evaluateWithExtraEvidence(
  params: IdentityParams,
  readIntegrity: () => Promise<AudioIntegrity>,
) {
  const initial = evaluateDownloadedRecordingIdentity(params);
  if (!hasOnlyPressingDurationMismatch(initial)) return verifyWithMissingReference(params, initial);
  const { trackRequest, actual } = params;
  const pressingDurationsMs =
    trackRequest.recordingMbid && actual.durationMs
      ? await alternativeReferenceDurations(params, initial, actual.durationMs)
      : [];
  if (!pressingDurationsMs.length)
    return (await readIntegrity()).status === "clean"
      ? verifyWithBoundarySilence(params, initial)
      : initial;
  return evaluateDownloadedRecordingIdentity({
    ...params,
    trackRequest: { ...trackRequest, pressingDurationsMs },
  });
}

async function checkImplausibleDownloadedBitrate(
  filePath: string,
  parsed: IAudioMetadata,
  actualDurationMs: number | null,
  trackTitle: string | null,
) {
  return implausibleBitrateKbps({
    path: filePath,
    lossless: typeof parsed.format.lossless === "boolean" ? parsed.format.lossless : null,
    sizeBytes: (await stat(filePath).catch(() => null))?.size,
    durationMs: actualDurationMs,
    trackTitle,
  });
}

// Only a file whose metadata came from the file itself is decoded. A caller
// that substitutes its own parser has already read the bytes - an album import
// that validated them once, or a fixture path with no audio behind it - and
// decoding the path again would fail the caller's file rather than the track.
async function audioIntegrityOf(
  filePath: string,
  parseFn: typeof parseFile,
  durationMs: number | null,
  allowSplit: boolean,
): Promise<AudioIntegrity> {
  if (parseFn !== parseFile) {
    return { status: "unchecked", reason: "the caller supplied the file's metadata" };
  }
  return checkAudioIntegrity(filePath, { durationMs, allowSplit });
}

async function loadParsedMetadata(
  filePath: string,
  parseFn: typeof parseFile,
  preParsed: IAudioMetadata | undefined,
) {
  if (preParsed) return preParsed;
  try {
    return await parseFn(filePath, { duration: true });
  } catch {
    return null;
  }
}

async function evaluateIdentityAndIntegrity(
  params: IdentityParams,
  filePath: string,
  parseFn: typeof parseFile,
  manualSelection: boolean,
) {
  let integrityPromise: Promise<AudioIntegrity> | undefined;
  const readIntegrity = () =>
    (integrityPromise ??= audioIntegrityOf(
      filePath,
      parseFn,
      params.actual.durationMs,
      params.options.albumImport !== true,
    ));

  const identity = manualSelection ? null : await evaluateWithExtraEvidence(params, readIntegrity);
  const integrity =
    identity?.decision === POST_DOWNLOAD_DECISIONS.CONFLICTED ? null : await readIntegrity();
  return { identity, corruptionReason: integrity?.status === "corrupt" ? integrity.reason : null };
}

export async function validateDownloadedTrackFile({
  request,
  context,
  candidate,
  filePath,
  source,
  options = {},
}: {
  request?: ValidationRequest;
  context?: ValidationRequest;
  candidate?: PreDownloadCandidate | null;
  filePath: string;
  source?: string;
  options?: ValidationOptions;
}) {
  const trackRequest = normalizeValidationRequest(request, context);
  const strict = options.strict === true;
  const parseFn = options.parseFile || parseFile;
  const parsed = await loadParsedMetadata(filePath, parseFn, options.parsed);
  if (!parsed) {
    return {
      decision: POST_DOWNLOAD_DECISIONS.FAILED,
      valid: false,
      blocked: false,
      reason: "downloaded file is not readable audio",
      filePath,
      parsedTags: null,
    };
  }

  const actual = buildActualFileCandidate(
    parsed,
    filePath,
    source,
    candidate,
    options.sourceMetadata,
  );
  const actualDurationMs = actual.durationMs;
  const kbps = await checkImplausibleDownloadedBitrate(
    filePath,
    parsed,
    actualDurationMs,
    trackRequest.trackName,
  );
  if (kbps != null) {
    return {
      decision: POST_DOWNLOAD_DECISIONS.FAILED,
      valid: false,
      blocked: false,
      reason: `downloaded file is ${kbps.toFixed(1)} kbit/s, too small for its length to hold music`,
      filePath,
      actual: { tags: actual, durationMs: actualDurationMs },
      actualDurationMs,
      parsedTags: actual,
    };
  }

  const manualSelection = options.manualSelection === true;
  const quality = validateParsedQuality(parsed, filePath, {
    upgradeForJobId: trackRequest.upgradeForJobId || null,
    manualReplacementSearch: trackRequest.manualReplacementSearch,
    manualSelection,
  });
  if (!quality.valid) {
    return {
      decision: POST_DOWNLOAD_DECISIONS.FAILED,
      valid: false,
      blocked: false,
      reason: quality.reason || "downloaded file failed the quality profile",
      filePath,
      quality: quality.quality,
      actual: { tags: actual, durationMs: actualDurationMs },
      actualDurationMs,
      parsedTags: actual,
    };
  }

  // The caller resolves a folder's ISRCs once and passes each file's recording
  // here. A file without a resolved ISRC validates exactly as before.
  const { identity, corruptionReason } = await evaluateIdentityAndIntegrity(
    {
      parsed,
      actual,
      trackRequest,
      source,
      options,
      strict,
      isrcRecordingMbid: options.isrcRecordingMbid ?? null,
    },
    filePath,
    parseFn,
    manualSelection,
  );
  if (corruptionReason !== null) {
    return {
      decision: POST_DOWNLOAD_DECISIONS.FAILED,
      valid: false,
      blocked: false,
      reason: `downloaded file does not decode cleanly: ${corruptionReason}`,
      filePath,
      quality: quality.quality,
      actual: { tags: actual, durationMs: actualDurationMs },
      actualDurationMs,
      parsedTags: actual,
    };
  }

  if (!identity) {
    return {
      decision: POST_DOWNLOAD_DECISIONS.VERIFIED,
      valid: true,
      blocked: false,
      reason: null,
      filePath,
      source,
      actualDurationMs,
      quality: quality.quality,
      strict: false,
      actual: { tags: actual, durationMs: actualDurationMs },
      parsedTags: actual,
      manualSelection: true,
    };
  }

  const { decision, reason, contradictions, verification } = identity;
  logger.debug("matcher", "post-download validation", {
    source,
    stage: "post-download",
    decision,
    durationDiffMs: verification.durationGapMs,
    policyVersion: verification.policyVersion,
  });
  const verified = decision === POST_DOWNLOAD_DECISIONS.VERIFIED;
  return {
    decision,
    valid: verified,
    blocked: decision === POST_DOWNLOAD_DECISIONS.AMBIGUOUS,
    reason,
    contradictions,
    filePath,
    source,
    distance: 1 - verification.score,
    recommendation: verified ? "strong" : "none",
    native: verification,
    actualDurationMs,
    quality: quality.quality,
    strict,
    actual: { tags: actual, durationMs: actualDurationMs },
    parsedTags: actual,
  };
}

const POOL_PARSE_CONCURRENCY = 4;
const poolValidationConcurrency = () => Math.min(4, Math.max(1, availableParallelism()));

async function parseDownloadedCandidateFiles(
  filePaths: string[],
  parseFn: typeof parseFile,
): Promise<ParsedFile[]> {
  const results = await mapWithConcurrency(filePaths, POOL_PARSE_CONCURRENCY, async (filePath) => {
    try {
      return {
        filePath,
        parsed: await parseFn(filePath, { duration: true }),
      };
    } catch {
      return null;
    }
  });
  return results.filter((entry): entry is ParsedFile => entry !== null);
}

async function resolveReleaseCandidatePool(
  parsedFiles: ParsedFile[],
  release: NonNullable<ValidationOptions["release"]>,
  releaseIndex: number,
  isrcByPath: Map<string, string>,
) {
  const files = await resolveListingFileIsrcs(
    parsedFiles.map(({ filePath, parsed }) =>
      downloadedFileEvidence(filePath, parsed, { album: release.title }),
    ),
    release,
  );
  parsedFiles.forEach(({ filePath }, index) => {
    const recording = files[index]?.isrcRecordingMbid;
    if (recording) isrcByPath.set(filePath, recording);
  });
  const verdict = judgeRelease(release, { files });
  const copies = verdict.copiesForTrack[releaseIndex] ?? [];
  const placed = new Set(verdict.assignment.pairs.map((pair) => pair.fileIndex));
  return copies.length > 0
    ? copies.flatMap((index) => parsedFiles[index] ?? [])
    : parsedFiles.filter((_, index) => !placed.has(index));
}

async function selectManualReleaseFile(params: {
  parsedFiles: ParsedFile[];
  trackRequest: ReturnType<typeof normalizeValidationRequest>;
  candidate: PreDownloadCandidate | null;
  source: string | undefined;
  options: ValidationOptions;
  isrcByPath: Map<string, string>;
  optionsForFile: (filePath: string, base?: ValidationOptions) => ValidationOptions;
}) {
  const { parsedFiles, trackRequest, candidate, source, options, isrcByPath, optionsForFile } =
    params;
  const expectedTrackNumber = Number(trackRequest.trackNumber || 0);
  const selected = parsedFiles
    .map((entry, index) => {
      const taggedTitle = readTagText(entry.parsed.common.title);
      const filename = getFileBaseName(entry.filePath);
      const actualTrackNumber = Number(entry.parsed.common.trackNumber || 0);
      const titleScore = Math.max(
        scoreTextMatch(taggedTitle, trackRequest.trackName),
        scoreTextMatch(filename, trackRequest.trackName),
      );
      const trackNumberMatches =
        expectedTrackNumber > 0 && actualTrackNumber === expectedTrackNumber;
      return { entry, index, titleScore, trackNumberMatches };
    })
    .sort(
      (left, right) =>
        right.titleScore - left.titleScore ||
        Number(right.trackNumberMatches) - Number(left.trackNumberMatches) ||
        left.index - right.index,
    )[0];
  if (selected?.entry && selected.titleScore >= MANUAL_RELEASE_FILE_TITLE_THRESHOLD) {
    const validation = await validateDownloadedTrackFile({
      request: trackRequest,
      candidate,
      filePath: selected.entry.filePath,
      source,
      options: {
        ...optionsForFile(selected.entry.filePath, options),
        parsed: selected.entry.parsed,
      },
    });
    if (validation.valid) {
      return {
        filePath: selected.entry.filePath,
        validation,
        isrcRecordingMbid: isrcByPath.get(selected.entry.filePath) ?? null,
      };
    }
  }
  return {
    filePath: null,
    validation: {
      decision: POST_DOWNLOAD_DECISIONS.FAILED,
      valid: false,
      blocked: false,
      reason: "selected release does not contain a file matching the requested track",
    },
    isrcRecordingMbid: null,
  };
}

type ValidationOutcome = Awaited<ReturnType<typeof validateDownloadedTrackFile>>;

function isBetterVerifiedCandidate(
  best: { filePath: string; validation: ValidationOutcome; rank: number } | null,
  rank: number,
  validation: ValidationOutcome,
) {
  if (!best || rank < best.rank) return true;
  return (
    rank === best.rank && (validation.distance ?? Infinity) < (best.validation.distance ?? Infinity)
  );
}

function isStrongerRejectedCandidate(
  strongestRejected: ValidationOutcome | null,
  validation: ValidationOutcome,
) {
  return (
    !strongestRejected ||
    (validation.distance ?? Infinity) < (strongestRejected.distance ?? Infinity)
  );
}

async function selectBestVerifiedFromPool(params: {
  pool: ParsedFile[];
  trackRequest: ReturnType<typeof normalizeValidationRequest>;
  candidate: PreDownloadCandidate | null;
  source: string | undefined;
  isrcByPath: Map<string, string>;
  optionsForFile: (filePath: string, base?: ValidationOptions) => ValidationOptions;
}) {
  const { pool, trackRequest, candidate, source, isrcByPath, optionsForFile } = params;
  const validations = await mapWithConcurrency(
    pool,
    poolValidationConcurrency(),
    async ({ filePath, parsed }) => ({
      filePath,
      validation: await validateDownloadedTrackFile({
        request: trackRequest,
        candidate,
        filePath,
        source,
        options: { ...optionsForFile(filePath), parsed },
      }),
    }),
  );
  let best: { filePath: string; validation: ValidationOutcome; rank: number } | null = null;
  let strongestRejected: ValidationOutcome | null = null;
  for (const { filePath, validation } of validations) {
    // Conflicted files are never import candidates: only verified files and
    // genuinely ambiguous ones (review-worthy) come back from here.
    if (
      validation.decision !== POST_DOWNLOAD_DECISIONS.VERIFIED &&
      validation.decision !== POST_DOWNLOAD_DECISIONS.AMBIGUOUS
    ) {
      if (isStrongerRejectedCandidate(strongestRejected, validation)) {
        strongestRejected = validation;
      }
      continue;
    }
    const rank = validation.decision === POST_DOWNLOAD_DECISIONS.VERIFIED ? 0 : 1;
    if (isBetterVerifiedCandidate(best, rank, validation)) {
      best = { filePath, validation, rank };
    }
  }
  if (!best) return { filePath: null, validation: strongestRejected, isrcRecordingMbid: null };
  return {
    filePath: best.filePath,
    validation: best.validation,
    isrcRecordingMbid: isrcByPath.get(best.filePath) ?? null,
  };
}

function buildFileOptionsResolver(
  options: ValidationOptions,
  fileOptions: ValidationOptions,
  releaseIndex: number | null,
  isrcByPath: Map<string, string>,
) {
  // A request that the manifest does not place keeps the wider exact-identity
  // duration window; only a placed file is judged against the release.
  return (
    filePath: string,
    base: ValidationOptions = releaseIndex != null ? options : fileOptions,
  ): ValidationOptions => {
    const isrcRecordingMbid = isrcByPath.get(filePath);
    return isrcRecordingMbid ? { ...base, isrcRecordingMbid } : base;
  };
}

async function resolveCandidatePoolForRelease(
  parsedFiles: ParsedFile[],
  release: ValidationOptions["release"],
  manualSelection: boolean,
  trackRequest: ReturnType<typeof normalizeValidationRequest>,
  isrcByPath: Map<string, string>,
) {
  const releaseIndex = release && !manualSelection ? manifestIndexFor(release, trackRequest) : null;
  const pool =
    release && releaseIndex != null && parsedFiles.length > 0
      ? await resolveReleaseCandidatePool(parsedFiles, release, releaseIndex, isrcByPath)
      : parsedFiles;
  return { releaseIndex, pool };
}

// Selects the best matching audio file from a downloaded release folder.
// With the release the track is on, the release judge places each file, so
// only the files at the track's place are its candidates and a file placed
// at another track never is, even with the same title on another disc.
// Otherwise every file is validated individually and the strongest VERIFIED
// result wins.
export async function selectVerifiedDownloadedFile({
  request,
  context,
  filePaths = [],
  candidate = null,
  source,
  options = {},
}: {
  request?: Parameters<typeof normalizeValidationRequest>[0];
  context?: Parameters<typeof normalizeValidationRequest>[1];
  filePaths?: string[];
  candidate?: PreDownloadCandidate | null;
  source?: string;
  options?: ValidationOptions;
} = {}) {
  const trackRequest = normalizeValidationRequest(request, context);
  const parseFn = options.parseFile || parseFile;
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    return { filePath: null, validation: null, isrcRecordingMbid: null };
  }

  const parsedFiles = await parseDownloadedCandidateFiles(filePaths, parseFn);
  const { release, ...fileOptions } = options;
  const manualSelection = options.manualSelection === true;
  const isrcByPath = new Map<string, string>();
  const { releaseIndex, pool } = await resolveCandidatePoolForRelease(
    parsedFiles,
    release,
    manualSelection,
    trackRequest,
    isrcByPath,
  );
  const optionsForFile = buildFileOptionsResolver(options, fileOptions, releaseIndex, isrcByPath);

  if (manualSelection && parsedFiles.length > 1) {
    return selectManualReleaseFile({
      parsedFiles,
      trackRequest,
      candidate,
      source,
      options,
      isrcByPath,
      optionsForFile,
    });
  }

  return selectBestVerifiedFromPool({
    pool,
    trackRequest,
    candidate,
    source,
    isrcByPath,
    optionsForFile,
  });
}
