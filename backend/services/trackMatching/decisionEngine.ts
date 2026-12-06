import { buildTrackRequest, recordingRequest, type SearchTrackRequest } from "./trackIdentity.ts";
import {
  getCapabilities,
  normalizeCandidate,
  type CandidateTrack,
  type RawCandidate,
} from "./candidateNormalizer.ts";
import {
  decideRecording,
  isSameAlbumTitle,
  isSiblingTrackPosition,
  MATCH_POLICY,
  parseListingTitle,
} from "./nativeMatcher.ts";
import {
  isRequestedYoutubeAlbum,
  parseYoutubeTitle,
  readYoutubeUpload,
} from "./youtubeEvidence.ts";
import type { buildSoulseekCandidates } from "./providers/soulseekProvider.ts";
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

const DECISION_RANK = { accept: 0, verify: 1, review: 2, reject: 3 } as const;
type Decision = keyof typeof DECISION_RANK;

// A YouTube Music song names its artists, album, and length the way a store
// does, unlike a video, whose artist and title have to be read from its title.
function isYoutubeSong(candidate: NormalizedCandidate) {
  return candidate.source === "ytdlp" && candidate.raw?.song === true;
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
              entry?.song === true ? { ...capabilities, structuredArtist: true } : capabilities,
            parseFilename: Boolean(capabilities.filename && !entry?.title),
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
  const upload = readYoutubeUpload(candidate.title, candidate.provider?.uploader, names);
  return {
    ...candidate,
    title: claim.title,
    versionTitle: claim.versionTitle,
    artists: [claim.artist, upload.channelArtist].filter(Boolean),
    durationMs: candidate.durationMs,
    recordingMbid: candidate.recordingMbid,
  };
}

function matcherCandidate(
  candidate: NormalizedCandidate,
  request: SearchTrackRequest,
  evidence: ProviderEvidence | null,
) {
  if (candidate.source === "ytdlp" && !isYoutubeSong(candidate))
    return youtubeMatcherCandidate(candidate, request);
  const parsed = candidate.path ? parseListingTitle(candidate.path) : null;
  return {
    ...candidate,
    title: candidate.filenameTitle || parsed?.title || candidate.cleanedTitle || candidate.title,
    artists: candidate.artists?.length
      ? candidate.artists
      : (evidence?.folder?.artistScore ?? 0) >= 92
        ? requestArtistNames(request)
            .filter((name) => !isVariousArtistsCredit(name))
            .slice(0, 1)
        : [],
    durationMs: candidate.durationMs,
    recordingMbid: candidate.recordingMbid,
  };
}

function isOfficialYoutubeAudio(candidate: NormalizedCandidate, request: SearchTrackRequest) {
  return (
    candidate.source === "ytdlp" &&
    readYoutubeUpload(candidate.title, candidate.provider?.uploader, requestArtistNames(request))
      .officialAudio
  );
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
      const matchedInput = matchedInputs[index];
      const evidence = evidenceFor(candidate, index);
      const locked = candidate.provider?.locked === true;
      const expectedTrackNumber = Number(request.trackNumber || 0);
      const actualTrackNumber = Number(candidate.trackNumber || 0);
      const trackNumberMismatch =
        expectedTrackNumber > 0 &&
        actualTrackNumber > 0 &&
        expectedTrackNumber !== actualTrackNumber;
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
          },
          actualTrackNumber,
          candidate.discNumber,
        );
      const contradiction =
        match.contradictions.length > 0 ||
        evidence?.folder?.artistContradicted === true ||
        evidence?.folder?.ambiguousTitleAlbumArtist === true ||
        siblingConflict;
      const strongFolder =
        (evidence?.folder?.artistScore ?? 0) >= 92 &&
        (evidence?.folder?.albumScore ?? 0) >= 92 &&
        match.titleSimilarity === 1;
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
      const songOffAlbum = song && !songOnRequestedAlbum;
      const decision: Decision =
        locked ||
        contradiction ||
        (songOffAlbum && !exactSong) ||
        match.titleSimilarity < MATCH_POLICY.minTitleSimilarity
          ? "reject"
          : exactSong && songOnRequestedAlbum
            ? "accept"
            : exactSong
              ? "verify"
              : assessed.selectedIndex === index && !evidence?.folder?.yearConflicting
                ? "accept"
                : (match.score >= MATCH_POLICY.selectableScore && match.evidence.length >= 2) ||
                    strongFolder
                  ? "verify"
                  : "review";
      return [
        {
          candidateIndex: index,
          candidate,
          decision,
          reason: locked
            ? "locked"
            : contradiction
              ? "contradiction"
              : songOffAlbum && !exactSong
                ? "other-album"
                : null,
          reasons: [
            ...match.contradictions,
            ...(!matchedInput?.artists?.length && !evidence?.folder?.artistScore
              ? ["requested artist missing"]
              : []),
          ],
          contradictions: [
            ...match.contradictions,
            ...(evidence?.folder?.artistContradicted ? ["artist"] : []),
            ...(evidence?.folder?.ambiguousTitleAlbumArtist ? ["ambiguous-artist"] : []),
            ...(siblingConflict ? ["sibling-track-index"] : []),
          ],
          distance: 1 - match.score,
          rawDistance: 1 - match.score,
          titleSimilarity: match.titleSimilarity,
          recommendation:
            decision === "accept" ? "strong" : decision === "verify" ? "medium" : "none",
          aurralEvidence: {
            recordingMbid: match.evidence.includes("recording-mbid") ? true : null,
            duration: match.durationGapMs == null ? null : { diffMs: match.durationGapMs },
            folder: evidence?.folder || null,
            year:
              evidence?.folder?.yearConflicting == null
                ? null
                : { conflicting: evidence.folder.yearConflicting },
            trackNumber: { mismatch: trackNumberMismatch },
          },
          folderScore:
            Number(evidence?.folder?.tracklistScore || 0) +
            Number(evidence?.folder?.albumScore || 0) / 10,
          officialAudio: isOfficialYoutubeAudio(candidate, request),
          songOnRequestedAlbum,
          policyVersion: MATCH_POLICY.version,
        },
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
  return {
    decision: best?.decision || "reject",
    recommendation: best?.recommendation || "none",
    gap: null,
    thresholds: MATCH_POLICY,
    request,
    candidates: normalized,
    evaluations,
    policyVersion: MATCH_POLICY.version,
    summary: {
      decision: best?.decision || "reject",
      recommendation: best?.recommendation || "none",
      gap: null,
      thresholds: MATCH_POLICY,
      bestCandidateIndex: best?.candidateIndex ?? null,
      runnerUpCandidateIndex: evaluations[1]?.candidateIndex ?? null,
    },
  };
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
      candidate.provider?.locked === true ||
      contradictions.length > 0 ||
      (match?.titleSimilarity ?? 0) < MATCH_POLICY.minTitleSimilarity;
    return {
      candidateIndex: index,
      candidate,
      rejected,
      reason: rejected ? (candidate.provider?.locked ? "locked" : "contradiction") : null,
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

export function formatNoSuitableResultsReason<Raw extends RawSearchResult>(
  baseReason: string,
  evaluation: TrackEvaluation<Raw> | null | undefined,
  expectedDurationMs: number | null | undefined,
  include?: (entry: CandidateEvaluation<Raw>) => boolean,
) {
  const expected = Number(expectedDurationMs);
  if (!evaluation?.evaluations?.length || !Number.isFinite(expected) || expected <= 0) {
    return baseReason;
  }
  let closestDurationMs: number | null = null;
  let smallestDiffMs = Infinity;
  for (const entry of evaluation.evaluations) {
    if (include && !include(entry)) continue;
    if (entry.reason === "locked") continue;
    if (entry.contradictions.length !== 1 || entry.contradictions[0] !== "duration") continue;
    if (entry.reasons.includes("requested artist missing")) continue;
    if (entry.titleSimilarity < MATCH_POLICY.minTitleSimilarity) continue;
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
