import { buildTrackRequest, recordingRequest, type SearchTrackRequest } from "./trackIdentity.ts";
import {
  getCapabilities,
  normalizeCandidate,
  type CandidateTrack,
  type RawCandidate,
} from "./candidateNormalizer.ts";
import {
  bestTitleSimilarity,
  compareRecording,
  decideRecording,
  isSameAlbumTitle,
  isSiblingTrackPosition,
  MATCH_POLICY,
  parseListingTitle,
  prepareRecordingRequest,
} from "./nativeMatcher.ts";
import {
  isRequestedYoutubeAlbum,
  parseYoutubeTitle,
  readYoutubeUpload,
} from "./youtubeEvidence.ts";
import type { buildSoulseekCandidates, soulseekEntries } from "./providers/soulseekProvider.ts";
import { isVariousArtistsCredit } from "../../../lib/artistCredit.ts";

export type RawSearchResult = RawCandidate & {
  file?: string | null;
  source?: never;
  song?: unknown;
};
type NormalizedCandidate<Raw extends RawSearchResult = RawSearchResult> = CandidateTrack<Raw> & {
  song?: never;
};
export type SearchResult<Raw extends RawSearchResult = RawSearchResult> =
  | Raw
  | NormalizedCandidate<Raw>;
type ProviderEvidence = ReturnType<typeof buildSoulseekCandidates>["providerEvidence"][number];
type EvidenceSource<Raw extends RawSearchResult = RawSearchResult> =
  | ProviderEvidence[]
  | ((candidate: NormalizedCandidate<Raw>, index: number) => ProviderEvidence | null)
  | null;

export const DECISION_RANK = { accept: 0, verify: 1, review: 2, reject: 3 } as const;
type Decision = keyof typeof DECISION_RANK;

// A YouTube Music song names its artists, album, and length the way a store
// does, unlike a video, whose artist and title have to be read from its title.
function isYoutubeSong(candidate: NormalizedCandidate) {
  return candidate.source === "ytdlp" && candidate.raw.song === true;
}

function isNormalizedCandidate<Raw extends RawSearchResult>(
  entry: SearchResult<Raw>,
): entry is NormalizedCandidate<Raw> {
  return Boolean(entry?.source);
}

function normalizeSourceCandidates<Raw extends RawSearchResult>(
  source: string | undefined,
  candidates: SearchResult<Raw>[],
  request: SearchTrackRequest,
): NormalizedCandidate<Raw>[] {
  const capabilities = getCapabilities(source);
  const knownArtistNames = [request.artistName, ...(request.artistAliases || [])].filter(
    (name): name is string => Boolean(name),
  );
  return candidates
    .map((entry) =>
      isNormalizedCandidate(entry)
        ? entry
        : normalizeCandidate(source, entry, {
            capabilities:
              entry.song === true ? { ...capabilities, structuredArtist: true } : capabilities,
            parseFilename: Boolean(capabilities.filename && !entry.title),
            knownArtistNames,
          }),
    )
    .filter((entry): entry is NormalizedCandidate<Raw> => Boolean(entry));
}

function requestArtistNames(request: SearchTrackRequest) {
  return [request.artistName, ...(request.artistAliases || [])].filter(Boolean);
}

function youtubeMatcherCandidate(candidate: NormalizedCandidate, request: SearchTrackRequest) {
  const names = requestArtistNames(request);
  const claim = parseYoutubeTitle(candidate.title, names, request.trackName);
  const upload = readYoutubeUpload(candidate.title, candidate.provider.uploader, names);
  return {
    ...candidate,
    title: claim.title,
    versionTitle: claim.versionTitle,
    artists: [claim.artist, upload.channelArtist].filter(Boolean),
    durationMs: candidate.durationMs,
    recordingMbid: candidate.recordingMbid,
  };
}

function resolveCandidateArtists(
  candidate: NormalizedCandidate,
  request: SearchTrackRequest,
  evidence: ProviderEvidence | null,
) {
  if (candidate.artists.length) return candidate.artists;
  if ((evidence?.folder.artistScore ?? 0) >= 92) {
    return requestArtistNames(request)
      .filter((name) => !isVariousArtistsCredit(name))
      .slice(0, 1);
  }
  return [];
}

function matcherCandidate(
  candidate: NormalizedCandidate,
  request: SearchTrackRequest,
  evidence: ProviderEvidence | null,
) {
  if (candidate.source === "ytdlp" && !isYoutubeSong(candidate))
    return youtubeMatcherCandidate(candidate, request);
  const title =
    candidate.filenameTitle ||
    (candidate.path ? parseListingTitle(candidate.path).title : null) ||
    candidate.cleanedTitle ||
    candidate.title;
  return {
    ...candidate,
    title,
    artists: resolveCandidateArtists(candidate, request, evidence),
    durationMs: candidate.durationMs,
    recordingMbid: candidate.recordingMbid,
  };
}

function isOfficialYoutubeAudio(candidate: NormalizedCandidate, request: SearchTrackRequest) {
  return (
    candidate.source === "ytdlp" &&
    readYoutubeUpload(candidate.title, candidate.provider.uploader, requestArtistNames(request))
      .officialAudio
  );
}

type AssessedCandidate = ReturnType<typeof decideRecording>["candidates"][number];

function isCandidateRejected(params: {
  locked: boolean;
  contradiction: boolean;
  songOffAlbum: boolean;
  exactSong: boolean;
  titleSimilarity: number;
}) {
  return (
    params.locked ||
    params.contradiction ||
    (params.songOffAlbum && !params.exactSong) ||
    params.titleSimilarity < MATCH_POLICY.minTitleSimilarity
  );
}

function resolveCandidateDecision(params: {
  locked: boolean;
  contradiction: boolean;
  songOffAlbum: boolean;
  exactSong: boolean;
  songOnRequestedAlbum: boolean;
  selectedIndex: number | null;
  index: number;
  match: AssessedCandidate;
  evidence: ProviderEvidence | null;
  strongFolder: boolean;
}): Decision {
  const {
    locked,
    contradiction,
    songOffAlbum,
    exactSong,
    songOnRequestedAlbum,
    selectedIndex,
    index,
    match,
    evidence,
    strongFolder,
  } = params;
  if (
    isCandidateRejected({
      locked,
      contradiction,
      songOffAlbum,
      exactSong,
      titleSimilarity: match.titleSimilarity,
    })
  ) {
    return "reject";
  }
  if (evidence?.folder.titleOnly) return "review";
  if (exactSong) return songOnRequestedAlbum ? "accept" : "verify";
  if (selectedIndex === index && !evidence?.folder.yearConflicting) return "accept";
  const verifiable =
    (match.score >= MATCH_POLICY.selectableScore && match.evidence.length >= 2) || strongFolder;
  return verifiable ? "verify" : "review";
}

function resolveCandidateRejectReason(
  locked: boolean,
  contradiction: boolean,
  songOffAlbum: boolean,
  exactSong: boolean,
) {
  if (locked) return "locked";
  if (contradiction) return "contradiction";
  if (songOffAlbum && !exactSong) return "other-album";
  return null;
}

function recommendationForDecision(decision: Decision) {
  if (decision === "accept") return "strong";
  if (decision === "verify") return "medium";
  return "none";
}

function assessCandidateTrackPosition(
  request: SearchTrackRequest,
  candidate: NormalizedCandidate,
  evidence: ProviderEvidence | null,
) {
  const expectedTrackNumber = Number(request.trackNumber || 0);
  const actualTrackNumber = Number(candidate.trackNumber || 0);
  const trackNumberMismatch =
    expectedTrackNumber > 0 && actualTrackNumber > 0 && expectedTrackNumber !== actualTrackNumber;
  const fromRequestedAlbum = evidence?.folder
    ? evidence.folder.albumScore >= 92
    : isSameAlbumTitle(request.albumName, candidate.album);
  const siblingConflict =
    fromRequestedAlbum &&
    isSiblingTrackPosition(
      {
        title: request.trackName,
        trackNumber: request.trackNumber,
        albumTrackTitles: request.albumTrackTitles,
        discNumber: request.discNumber,
      },
      actualTrackNumber,
      candidate.discNumber,
    );
  return { trackNumberMismatch, siblingConflict };
}

function assessYoutubeSongMatch(
  candidate: NormalizedCandidate,
  request: SearchTrackRequest,
  match: AssessedCandidate,
) {
  // A song with the requested artist, title, and length is the recording.
  // On the requested album it leaves nothing to choose between, even
  // beside another copy of it. On another album it may be another mix or
  // a live take with the same title, so it is checked after download like
  // any upload. Any other song must be on the requested album.
  const song = isYoutubeSong(candidate);
  const songOnRequestedAlbum = song && isRequestedYoutubeAlbum(request, candidate.album);
  const exactSong =
    song &&
    match.contradictions.length === 0 &&
    match.titleSimilarity === 1 &&
    (match.artistSimilarity ?? 0) >= MATCH_POLICY.minArtistSimilarity &&
    match.durationGapMs != null &&
    match.durationGapMs <= MATCH_POLICY.selectedDurationGapMs;
  return { songOnRequestedAlbum, exactSong, songOffAlbum: song && !songOnRequestedAlbum };
}

function collectCandidateContradictions(
  match: ReturnType<typeof compareRecording>,
  evidence: ProviderEvidence | null,
  siblingConflict: boolean,
) {
  return [
    ...match.contradictions,
    ...(evidence?.folder.artistContradicted ? ["artist"] : []),
    ...(evidence?.folder.ambiguousTitleAlbumArtist ? ["ambiguous-artist"] : []),
    ...(siblingConflict ? ["sibling-track-index"] : []),
  ];
}

function buildAurralEvidence(
  match: AssessedCandidate,
  evidence: ProviderEvidence | null,
  trackNumberMismatch: boolean,
) {
  const yearConflicting = evidence?.folder.yearConflicting;
  return {
    recordingMbid: match.evidence.includes("recording-mbid") ? true : null,
    duration: match.durationGapMs == null ? null : { diffMs: match.durationGapMs },
    folder: evidence?.folder || null,
    year: yearConflicting == null ? null : { conflicting: yearConflicting },
    trackNumber: { mismatch: trackNumberMismatch },
  };
}

function isStrongFolderMatch(evidence: ProviderEvidence | null, titleSimilarity: number) {
  return (
    (evidence?.folder.artistScore ?? 0) >= 92 &&
    (evidence?.folder.albumScore ?? 0) >= 92 &&
    titleSimilarity === 1
  );
}

function readFolderCompositeScore(evidence: ProviderEvidence | null) {
  return (
    Number(evidence?.folder.tracklistScore || 0) + Number(evidence?.folder.albumScore || 0) / 10
  );
}

function evaluateCandidateEntry<Raw extends RawSearchResult>(params: {
  match: AssessedCandidate;
  index: number;
  candidate: NormalizedCandidate<Raw>;
  matchedInput: ReturnType<typeof matcherCandidate> | undefined;
  evidence: ProviderEvidence | null;
  request: SearchTrackRequest;
  selectedIndex: number | null;
}) {
  const { match, index, candidate, matchedInput, evidence, request, selectedIndex } = params;
  const locked = candidate.provider.locked === true;
  const { trackNumberMismatch, siblingConflict } = assessCandidateTrackPosition(
    request,
    candidate,
    evidence,
  );
  const contradictions = collectCandidateContradictions(match, evidence, siblingConflict);
  const contradiction = contradictions.length > 0;
  const strongFolder = isStrongFolderMatch(evidence, match.titleSimilarity);
  const { songOnRequestedAlbum, exactSong, songOffAlbum } = assessYoutubeSongMatch(
    candidate,
    request,
    match,
  );
  const decision = resolveCandidateDecision({
    locked,
    contradiction,
    songOffAlbum,
    exactSong,
    songOnRequestedAlbum,
    selectedIndex,
    index,
    match,
    evidence,
    strongFolder,
  });
  const missingArtistReason =
    !matchedInput?.artists.length && !evidence?.folder.artistScore
      ? ["requested artist missing"]
      : [];
  return {
    candidateIndex: index,
    candidate,
    decision,
    reason: resolveCandidateRejectReason(locked, contradiction, songOffAlbum, exactSong),
    reasons: [...match.contradictions, ...missingArtistReason],
    contradictions,
    distance: 1 - match.score,
    rawDistance: 1 - match.score,
    titleSimilarity: match.titleSimilarity,
    artistSimilarity: match.artistSimilarity,
    recommendation: recommendationForDecision(decision),
    aurralEvidence: buildAurralEvidence(match, evidence, trackNumberMismatch),
    folderScore: readFolderCompositeScore(evidence),
    officialAudio: isOfficialYoutubeAudio(candidate, request),
    songOnRequestedAlbum,
    policyVersion: MATCH_POLICY.version,
  };
}

function evaluate<Raw extends RawSearchResult>(
  request: SearchTrackRequest,
  normalized: NormalizedCandidate<Raw>[],
  providerEvidence: EvidenceSource<Raw>,
) {
  const evidenceFor = (candidate: NormalizedCandidate<Raw>, index: number) =>
    typeof providerEvidence === "function"
      ? providerEvidence(candidate, index)
      : providerEvidence?.[index] || null;
  const matchedInputs = normalized.map((candidate, index) =>
    matcherCandidate(candidate, request, evidenceFor(candidate, index)),
  );
  const assessed = decideRecording(recordingRequest(request), matchedInputs);
  const evaluations = assessed.candidates
    .flatMap((match, index) => {
      const candidate = normalized[index];
      if (!candidate) return [];
      return [
        evaluateCandidateEntry({
          match,
          index,
          candidate,
          matchedInput: matchedInputs[index],
          evidence: evidenceFor(candidate, index),
          request,
          selectedIndex: assessed.selectedIndex,
        }),
      ];
    })
    .sort(
      (left, right) =>
        DECISION_RANK[left.decision] - DECISION_RANK[right.decision] ||
        Number(right.songOnRequestedAlbum) - Number(left.songOnRequestedAlbum) ||
        Number(right.officialAudio) - Number(left.officialAudio) ||
        left.distance - right.distance ||
        right.folderScore - left.folderScore ||
        left.candidateIndex - right.candidateIndex,
    );
  const best = evaluations[0] || null;
  const bestDecision = best?.decision || "reject";
  const bestRecommendation = best?.recommendation || "none";
  return {
    decision: bestDecision,
    recommendation: bestRecommendation,
    gap: null,
    thresholds: MATCH_POLICY,
    request,
    candidates: normalized,
    evaluations,
    policyVersion: MATCH_POLICY.version,
    summary: {
      decision: bestDecision,
      recommendation: bestRecommendation,
      gap: null,
      thresholds: MATCH_POLICY,
      bestCandidateIndex: best?.candidateIndex ?? null,
      runnerUpCandidateIndex: evaluations[1]?.candidateIndex ?? null,
    },
  };
}

export function hasSoulseekMatches<Raw extends RawSearchResult>(
  request: SearchTrackRequest,
  entries: ReturnType<typeof soulseekEntries<Raw>>,
  eligible: (raw: Raw) => boolean,
  minimum: number,
) {
  const recording = recordingRequest(request);
  const prepared = prepareRecordingRequest(recording);
  const labels = new Map<string, string[][] | null>();
  let passing = 0;
  for (const evidence of entries) {
    const { candidate } = evidence;
    if (candidate.provider.locked) continue;
    const input = matcherCandidate(candidate, request, evidence);
    if (
      bestTitleSimilarity(prepared, input.title) < MATCH_POLICY.minTitleSimilarity ||
      !eligible(candidate.raw)
    )
      continue;
    const match = compareRecording(recording, input, MATCH_POLICY, prepared, labels);
    const { siblingConflict } = assessCandidateTrackPosition(request, candidate, evidence);
    if (collectCandidateContradictions(match, evidence, siblingConflict).length) continue;
    if (++passing >= minimum) return true;
  }
  return false;
}

export function prefilterCandidates<Raw extends RawSearchResult = RawSearchResult>({
  request,
  source,
  candidates = [],
}: {
  request?: SearchTrackRequest;
  source?: string;
  candidates?: SearchResult<Raw>[];
} = {}) {
  const trackRequest = request || buildTrackRequest({});
  const normalized = normalizeSourceCandidates(source, candidates, trackRequest);
  const assessment = decideRecording(
    recordingRequest(trackRequest),
    normalized.map((candidate) => matcherCandidate(candidate, trackRequest, null)),
  );
  return normalized.map((candidate, index) => {
    const match = assessment.candidates[index];
    const contradictions = match?.contradictions ?? [];
    const rejected =
      candidate.provider.locked === true ||
      contradictions.length > 0 ||
      (match?.titleSimilarity ?? 0) < MATCH_POLICY.minTitleSimilarity;
    let reason: "locked" | "contradiction" | null = null;
    if (rejected) reason = candidate.provider.locked ? "locked" : "contradiction";
    return {
      candidateIndex: index,
      candidate,
      rejected,
      reason,
      titleSimilarity: match?.titleSimilarity ?? 0,
      contradictions,
      reasons: contradictions,
    };
  });
}

export type TrackEvaluation<Raw extends RawSearchResult = RawSearchResult> = ReturnType<
  typeof evaluate<Raw>
>;
export type CandidateEvaluation<Raw extends RawSearchResult = RawSearchResult> =
  TrackEvaluation<Raw>["evaluations"][number];

function formatLength(durationMs: number) {
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

function isDurationOnlyRejectedCandidate<Raw extends RawSearchResult>(
  entry: CandidateEvaluation<Raw>,
  include?: (entry: CandidateEvaluation<Raw>) => boolean,
) {
  if (include && !include(entry)) return false;
  if (entry.reason === "locked") return false;
  if (entry.contradictions.length !== 1 || entry.contradictions[0] !== "duration") return false;
  if (entry.reasons.includes("requested artist missing")) return false;
  return entry.titleSimilarity >= MATCH_POLICY.minTitleSimilarity;
}

export function formatNoSuitableResultsReason<Raw extends RawSearchResult>(
  baseReason: string,
  evaluation: TrackEvaluation<Raw> | null | undefined,
  expectedDurationMs: number | null | undefined,
  include?: (entry: CandidateEvaluation<Raw>) => boolean,
) {
  const expected = Number(expectedDurationMs);
  if (!evaluation?.evaluations.length || !Number.isFinite(expected) || expected <= 0) {
    return baseReason;
  }
  let closestDurationMs: number | null = null;
  let smallestDiffMs = Infinity;
  for (const entry of evaluation.evaluations) {
    if (!isDurationOnlyRejectedCandidate(entry, include)) continue;
    const candidateDuration = Number(entry.candidate.durationMs);
    if (!Number.isFinite(candidateDuration) || candidateDuration <= 0) continue;
    const diff = Math.abs(candidateDuration - expected);
    if (diff < smallestDiffMs) {
      smallestDiffMs = diff;
      closestDurationMs = candidateDuration;
    }
  }
  if (closestDurationMs == null) return baseReason;
  return `${baseReason} (closest length ${formatLength(closestDurationMs)}, expected ${formatLength(expected)})`;
}

export async function evaluateTrackCandidates<Raw extends RawSearchResult = RawSearchResult>({
  request,
  context,
  source,
  candidates = [],
  providerEvidence = null,
}: {
  request?: SearchTrackRequest;
  context?: Parameters<typeof buildTrackRequest>[0];
  source?: string;
  candidates?: SearchResult<Raw>[];
  providerEvidence?: EvidenceSource<Raw>;
} = {}) {
  const trackRequest = request || buildTrackRequest(context);
  if (!trackRequest.trackName) throw new Error("evaluateTrackCandidates requires a trackName");
  return evaluate(
    trackRequest,
    normalizeSourceCandidates(source, candidates, trackRequest),
    providerEvidence,
  );
}
