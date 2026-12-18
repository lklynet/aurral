import { distance } from "fastest-levenshtein";
import {
  comparePosition,
  compareRecording,
  keyedArtistSimilarity,
  keySimilarity,
  MATCH_POLICY,
  normalizeMatchText,
  pairTracksWithFiles,
  parseListingTitle,
  prepareRecordingRequest,
  readRecordingMbid,
  requestedArtistKeys,
  titleKey,
  titleMatchText,
} from "./nativeMatcher.ts";
import {
  labelContradictions,
  type NameList,
  prepareVariantRequest,
  RELEASE_MIX_VARIANTS,
} from "./semanticPolicy.ts";
import {
  coreAlbumTitle,
  hasNonLatinLetter,
  inOtherScript as otherScript,
  isReleaseNoiseWord,
  otherProductMarker,
} from "./titleText.ts";
import { isVariousArtistsCredit } from "../../../lib/artistCredit.ts";
import { implausibleBitrateKbps } from "./candidateNormalizer.ts";
import type {
  ReleaseManifest as BuiltReleaseManifest,
  ReleaseManifestTrack as BuiltReleaseManifestTrack,
} from "../releaseManifest.ts";

const IDENTITY_BLOCKERS = new Set([
  "title",
  "recording-mbid",
  "isrc-recording-mbid",
  "artist",
  "duration",
  "position",
]);
const PLACEHOLDER_TITLE = /^(?:audio\s*)?track\s*\d{1,3}$/u;

type ReleaseManifestTrack = Pick<
  BuiltReleaseManifestTrack,
  | "title"
  | "titleAliases"
  | "artists"
  | "artistAliases"
  | "durationMs"
  | "pressingDurationsMs"
  | "trackNumber"
  | "discNumber"
  | "recordingMbid"
  | "recordingMbidAliases"
>;

type ReleaseManifest = Pick<
  BuiltReleaseManifest,
  "title" | "albumAliases" | "artistNames" | "secondaryTypes"
> & {
  tracks: ReleaseManifestTrack[];
};

type ReleaseListingFile = {
  title?: string | null;
  artists?: NameList;
  album?: string | null;
  durationMs?: number | null;
  recordingMbid?: string | null;
  isrc?: string | null;
  isrcRecordingMbid?: string | null;
  filename?: string | null;
  path?: string | null;
  trackNumber?: number | null;
  discNumber?: number | null;
  sizeBytes?: number | null;
};

type ReleaseListing = {
  artistLabel?: string | null;
  albumLabel?: string | null;
  files?: ReleaseListingFile[];
};

type JudgedListing = Omit<ReleaseListing, "files"> & {
  files: ReleaseListingFile[];
};

type Policy = typeof MATCH_POLICY;
type Position = ReturnType<typeof comparePosition>;
type VariantPrep = ReturnType<typeof prepareVariantRequest>;
type TitleFacts = ReturnType<typeof titleFacts>;
type TrackEntry = ReturnType<typeof trackRequest>;
type PreparedManifest = {
  label: VariantPrep;
  tracks: TrackEntry[];
  performers: string[];
  performerWords: string[];
  performerKeys: ReturnType<typeof requestedArtistKeys>;
  releaseNames: string[];
  ordered: boolean;
};

type PairEdge = {
  fileIndex: number;
  trackIndex: number;
  blockers: string[];
  position: Position | null;
  named: boolean;
  eligible: boolean;
  sameSong: boolean;
  score: number;
  implausible?: boolean;
  evidence?: string[];
  durationGapMs?: number | null;
  titleSimilarity?: number;
};

type FileCandidate = ReturnType<typeof fileCandidate>;

type JudgeContext = {
  listing: JudgedListing;
  policy: Policy;
  labelArtists: NameList;
  artistVouched: boolean;
  ordered: boolean;
  fileTitles: TitleFacts[];
  fileCandidates: FileCandidate[];
  labels: Map<string, string[][] | null>;
};

const names = (value: NameList) =>
  (Array.isArray(value) ? value : [value]).map((name) => String(name || "").trim()).filter(Boolean);

function performerNames(manifest: ReleaseManifest) {
  return [
    ...new Set([
      ...manifest.artistNames,
      ...manifest.tracks.flatMap((track) => [
        ...names(track.artists),
        ...names(track.artistAliases),
      ]),
    ]),
  ].filter((name) => !isVariousArtistsCredit(name));
}

function namesArtist(
  label: string | null | undefined,
  prepared: PreparedManifest,
  threshold: number,
) {
  const paddedLabel = ` ${normalizeMatchText(label)} `;
  return (
    prepared.performerWords.some((words) => paddedLabel.includes(` ${words} `)) ||
    (keyedArtistSimilarity(prepared.performerKeys, [label]) ?? 0) >= threshold
  );
}

// An artist label that names no one on the release claims another artist.
// "Various Artists" names no one.
function artistConflict(
  label: string | null | undefined,
  prepared: PreparedManifest,
  policy: Policy,
) {
  if (!label || isVariousArtistsCredit(label) || prepared.performers.length === 0) {
    return false;
  }
  return (
    !namesArtist(label, prepared, policy.minArtistNonConflictSimilarity) &&
    !prepared.performers.some((name) => otherScript(label, name))
  );
}

function releaseNames(manifest: ReleaseManifest) {
  return [
    ...new Set(
      [manifest.title, ...(manifest.albumAliases || [])]
        .map((title) => normalizeMatchText(coreAlbumTitle(title)))
        .filter(Boolean),
    ),
  ];
}

// The parts of an album label that name an album: what is left after the
// artist, years, discs, formats, and bracketed notes.
function albumClaims(label: string | null | undefined, prepared: PreparedManifest, policy: Policy) {
  return String(label || "")
    .replace(/[[({][^\])}]*[\])}]/gu, " - ")
    .split(/\s+[-–—]\s+|\s*[\\/|]\s*/u)
    .filter(
      (segment) =>
        !isVariousArtistsCredit(segment) &&
        (keyedArtistSimilarity(prepared.performerKeys, [segment]) ?? 0) <
          policy.minArtistSimilarity,
    )
    .map((segment) => normalizeMatchText(coreAlbumTitle(segment)).split(" "))
    .map((words) => {
      let start = 0;
      let end = words.length;
      while (start < end && isReleaseNoiseWord(words[start] ?? "")) {
        start += 1;
      }
      while (end > start && isReleaseNoiseWord(words[end - 1] ?? "")) {
        end -= 1;
      }
      return words.slice(start, end).join(" ");
    })
    .filter(Boolean);
}

function namesAlbum(claim: string, release: string, policy: Policy) {
  return (
    otherScript(claim, release) ||
    ` ${claim} `.includes(` ${release} `) ||
    ` ${release} `.includes(` ${claim} `) ||
    similarity(claim, release) >= policy.minTitleSimilarity
  );
}

function similarity(left: string, right: string) {
  const longest = Math.max(left.length, right.length);
  return longest ? 1 - distance(left, right) / longest : 0;
}

// An album label that names an album must name this one. A label of only an
// artist, a year, or a format claims nothing.
function albumConflict(
  label: string | null | undefined,
  prepared: PreparedManifest,
  policy: Policy,
) {
  const releases = prepared.releaseNames;
  if (releases.length === 0) return false;
  const claims = albumClaims(label, prepared, policy);
  return (
    claims.length > 0 &&
    !claims.some((claim) => releases.some((release) => namesAlbum(claim, release, policy)))
  );
}

function labelVariants(prepared: VariantPrep, listing: JudgedListing) {
  return [
    ...new Set(
      [listing.albumLabel, listing.artistLabel]
        .filter(Boolean)
        .flatMap((label) => labelContradictions(label, prepared)),
    ),
  ];
}

function trackRequest(manifest: ReleaseManifest, track: ReleaseManifestTrack) {
  const titleAliases = names(track.titleAliases);
  const request = {
    title: track.title,
    titleAliases,
    artists: names(track.artists),
    artistAliases: names(track.artistAliases),
    durationMs: track.durationMs,
    pressingDurationsMs: track.pressingDurationsMs || [],
    recordingMbid: track.recordingMbid,
    recordingMbidAliases: names(track.recordingMbidAliases),
    albumName: manifest.title,
    secondaryTypes: names(manifest.secondaryTypes),
    releaseTracks: manifest.tracks,
  };
  return {
    track,
    request,
    prepared: prepareRecordingRequest(request),
    recordingIds: [track.recordingMbid, ...request.recordingMbidAliases]
      .map(readRecordingMbid)
      .filter(Boolean),
    title: titleFacts(track.title),
    titles: [track.title, ...titleAliases].map(titleFacts),
  };
}

// A search judges every folder against one manifest, so the request side is
// prepared once per manifest.
const preparedRequests = new WeakMap<ReleaseManifest, PreparedManifest>();

function preparedRequest(manifest: ReleaseManifest) {
  let prepared = preparedRequests.get(manifest);
  if (!prepared) {
    const performers = performerNames(manifest);
    prepared = {
      label: prepareVariantRequest({
        albumName: manifest.title,
        artists: manifest.artistNames,
        secondaryTypes: manifest.secondaryTypes,
        releaseTracks: manifest.tracks,
      }),
      tracks: manifest.tracks.map((track) => trackRequest(manifest, track)),
      performers,
      performerWords: performers.map(normalizeMatchText).filter(Boolean),
      performerKeys: requestedArtistKeys(performers),
      releaseNames: releaseNames(manifest),
      ordered: manifest.tracks.every((track) => Number(track.trackNumber) > 0),
    };
    preparedRequests.set(manifest, prepared);
  }
  return prepared;
}

function titleFacts(title: string | null | undefined) {
  const text = titleMatchText(title);
  return {
    text,
    key: titleKey(title),
    placeholder: PLACEHOLDER_TITLE.test(text),
    nonLatin: hasNonLatinLetter(title),
  };
}

// A placeholder such as "Track 01", or a title in another script than the
// track's, says nothing about which track a file is.
function readsAsTitle(track: TitleFacts, file: TitleFacts) {
  return (
    Boolean(file.text) &&
    !(file.placeholder && !track.placeholder) &&
    file.nonLatin === track.nonLatin
  );
}

function directoryOf(path: string | null | undefined) {
  const parts = String(path || "").split(/[\\/]/);
  return parts.length > 1 ? parts.slice(0, -1).join("/") : null;
}

function fileCandidate(listing: JudgedListing, file: ReleaseListingFile, labelArtists: NameList) {
  const filename =
    file.filename ||
    String(file.path || "")
      .split(/[\\/]/)
      .at(-1) ||
    null;
  return {
    title: file.title,
    artists: names(file.artists).length ? names(file.artists) : labelArtists,
    durationMs: file.durationMs,
    recordingMbid: file.recordingMbid,
    isrcRecordingMbid: file.isrcRecordingMbid,
    album: [...new Set([file.album, listing.albumLabel].filter(Boolean))],
    filename: filename ? parseListingTitle(filename).title : null,
    directoryPath: directoryOf(file.path),
    trackNumber: file.trackNumber,
    discNumber: file.discNumber,
  };
}

function buildBlockedPairEdge(
  fileIndex: number,
  trackIndex: number,
  blockers: string[],
  named: boolean,
  position: Position | null,
): PairEdge {
  return {
    fileIndex,
    trackIndex,
    blockers,
    named,
    position,
    eligible: false,
    sameSong: false,
    score: 0,
  };
}

function hasPairRecordingIdentity(params: {
  recording: boolean;
  sameIsrc: boolean;
  titleEvidence: boolean;
  exactTitle: boolean;
  titled: boolean;
  placed: boolean;
  gap: number | null;
  artistVouched: boolean;
  hasArtistEvidence: boolean;
}) {
  const {
    recording,
    sameIsrc,
    titleEvidence,
    exactTitle,
    titled,
    placed,
    gap,
    artistVouched,
    hasArtistEvidence,
  } = params;
  return (
    recording ||
    sameIsrc ||
    (titleEvidence && gap != null) ||
    (exactTitle && placed) ||
    (!titled && placed && gap != null && (artistVouched || hasArtistEvidence))
  );
}

function collectPairBlockers(
  comparison: ReturnType<typeof compareRecording>,
  sameIsrc: boolean,
  policy: Policy,
) {
  const blockers = comparison.contradictions.filter(
    (variant) => !RELEASE_MIX_VARIANTS.has(variant),
  );
  // An unambiguous ISRC names the recording, so its length only has to fit
  // the matcher's full window. Other identity stays on the selected window.
  const durationLimitMs = sameIsrc ? policy.maxDurationGapMs : policy.selectedDurationGapMs;
  if (
    comparison.durationGapMs != null &&
    comparison.durationGapMs > durationLimitMs &&
    !blockers.includes("duration")
  ) {
    blockers.push("duration");
  }
  return blockers;
}

function scoreMatchedPairEdge(params: {
  fileIndex: number;
  trackIndex: number;
  file: ReleaseListingFile;
  trackTitle: string;
  position: Position;
  titled: boolean;
  sameIsrc: boolean;
  artistVouched: boolean;
  policy: Policy;
  comparison: ReturnType<typeof compareRecording>;
}): PairEdge {
  const {
    fileIndex,
    trackIndex,
    file,
    trackTitle,
    position,
    titled,
    sameIsrc,
    artistVouched,
    policy,
    comparison,
  } = params;
  const blockers = collectPairBlockers(comparison, sameIsrc, policy);
  const gap = comparison.durationGapMs;
  const recording = comparison.evidence.includes("recording-mbid");
  const titleEvidence = comparison.evidence.includes("title");
  const exactTitle = comparison.titleSimilarity === 1;
  const placed = position === "same";
  const identity = hasPairRecordingIdentity({
    recording,
    sameIsrc,
    titleEvidence,
    exactTitle,
    titled,
    placed,
    gap,
    artistVouched,
    hasArtistEvidence: comparison.evidence.includes("artist"),
  });
  const implausible = implausibleBitrateKbps({ ...file, trackTitle }) != null;
  return {
    fileIndex,
    trackIndex,
    blockers,
    position,
    named: recording || sameIsrc || titleEvidence,
    eligible: blockers.length === 0 && identity,
    sameSong: recording || sameIsrc || exactTitle || (!titled && placed),
    implausible,
    score: implausible ? 0 : comparison.score + (placed ? 0.05 : 0),
    evidence: [...comparison.evidence, ...(placed ? ["position"] : [])],
    durationGapMs: gap,
    titleSimilarity: comparison.titleSimilarity,
  };
}

function matchesRecordingIdList(id: string | null | undefined, recordingIds: (string | null)[]) {
  const normalized = readRecordingMbid(id);
  return normalized !== null && recordingIds.includes(normalized);
}

// A release track and a file are the same place on the release when nothing
// contradicts them, a known length agrees within the selection window, and
// something names the recording: its ID, its title with its length or its
// place, or, for a file with no readable title from the release's artist,
// its place and length.
function judgePair(
  context: JudgeContext,
  entry: TrackEntry,
  trackIndex: number,
  file: ReleaseListingFile,
  fileIndex: number,
): PairEdge {
  const { policy, artistVouched, ordered, fileTitles, fileCandidates, labels } = context;
  const { track } = entry;
  const fileTitle = fileTitles[fileIndex] ?? titleFacts(file.title);
  const titled = entry.titles.some((title) => readsAsTitle(title, fileTitle));
  const sameRecording = matchesRecordingIdList(file.recordingMbid, entry.recordingIds);
  const sameIsrc = matchesRecordingIdList(file.isrcRecordingMbid, entry.recordingIds);
  const similarTitle = entry.titles.some(
    (title) =>
      readsAsTitle(title, fileTitle) &&
      keySimilarity(title.key, fileTitle.key) >= policy.minTitleSimilarity,
  );
  if (titled && !similarTitle && !sameRecording && !sameIsrc) {
    return buildBlockedPairEdge(fileIndex, trackIndex, ["title"], false, null);
  }
  const position = comparePosition(track, file, ordered ? trackIndex + 1 : null);
  if (position === "different" && !sameIsrc) {
    return buildBlockedPairEdge(
      fileIndex,
      trackIndex,
      ["position"],
      similarTitle || sameRecording,
      position,
    );
  }
  const candidate =
    fileCandidates[fileIndex] ?? fileCandidate(context.listing, file, context.labelArtists);
  const comparison = compareRecording(
    entry.request,
    titled ? candidate : { ...candidate, title: null, versionTitle: file.title },
    policy,
    entry.prepared,
    labels,
  );
  return scoreMatchedPairEdge({
    fileIndex,
    trackIndex,
    file,
    trackTitle: track.title,
    position,
    titled,
    sameIsrc,
    artistVouched,
    policy,
    comparison,
  });
}

// A file that names a track at its place but missed the selection window, or
// has no length to check, is that track unverified rather than a song the
// release does not hold.
function failedPairing(edge: PairEdge | undefined, policy: Policy) {
  return (
    edge?.named === true &&
    edge.position !== "different" &&
    edge.blockers.every((blocker) => blocker === "duration") &&
    (edge.durationGapMs == null || edge.durationGapMs <= policy.maxDurationGapMs)
  );
}

function variantMarkers(edges: PairEdge[]) {
  return edges
    .filter(
      (edge) =>
        edge.named &&
        edge.blockers.length > 0 &&
        edge.blockers.every((blocker) => !IDENTITY_BLOCKERS.has(blocker)),
    )
    .flatMap((edge) => edge.blockers);
}

function labelRejection(
  manifest: ReleaseManifest,
  prepared: PreparedManifest,
  listing: JudgedListing,
  policy: Policy,
) {
  const product = listing.albumLabel
    ? otherProductMarker(listing.albumLabel, [manifest.title, ...manifest.artistNames], {
        album: true,
      })
    : null;
  if (product) return { reason: "other-product", markers: [product] };
  if (artistConflict(listing.artistLabel, prepared, policy)) {
    return { reason: "artist-conflict", markers: [] };
  }
  const variants = labelVariants(prepared.label, listing);
  if (variants.length) {
    return { reason: "unrequested-variant", markers: variants };
  }
  const albums = [listing.albumLabel, ...listing.files.map((file) => file.album)].filter(Boolean);
  if ([...new Set(albums)].some((album) => albumConflict(album, prepared, policy))) {
    return { reason: "album-conflict", markers: [] };
  }
  return null;
}

function classifyUnassignedReleaseFiles(params: {
  unassignedFileIndexes: number[];
  edges: PairEdge[][];
  judged: PairEdge[][];
  missing: number[];
  copiesForTrack: number[][];
  policy: Policy;
}) {
  const { unassignedFileIndexes, edges, judged, missing, copiesForTrack, policy } = params;
  const extras: number[] = [];
  for (const fileIndex of unassignedFileIndexes) {
    const copyOf = edges
      .flatMap((trackEdges) => trackEdges)
      .filter((edge) => edge.fileIndex === fileIndex && edge.sameSong)
      .map((edge) => edge.trackIndex);
    const [onlyCopyOf] = copyOf;
    if (copyOf.length === 1 && onlyCopyOf !== undefined) {
      copiesForTrack[onlyCopyOf]?.push(fileIndex);
    }
    // A paired track's song whose length misses the window, such as a VBR
    // MP3 beside its FLAC, is another copy, though not one to download.
    const unverified = judged.some(
      (trackEdges, trackIndex) =>
        failedPairing(trackEdges[fileIndex], policy) &&
        (missing.includes(trackIndex) || trackEdges[fileIndex]?.sameSong === true),
    );
    if (copyOf.length === 0 && !unverified) extras.push(fileIndex);
  }
  return extras;
}

function buildReleaseJudgeContext(
  prepared: PreparedManifest,
  listing: ReleaseListing,
  policy: Policy,
): JudgeContext {
  const files = listing.files || [];
  const judgedListing: JudgedListing = { ...listing, files };
  const artistVouched =
    Boolean(listing.artistLabel) &&
    !isVariousArtistsCredit(listing.artistLabel) &&
    namesArtist(listing.artistLabel, prepared, policy.minArtistSimilarity);
  const labelArtists = artistVouched ? [listing.artistLabel] : [];
  return {
    listing: judgedListing,
    policy,
    labelArtists,
    artistVouched,
    ordered: prepared.ordered,
    fileTitles: files.map((file) => titleFacts(file.title)),
    fileCandidates: files.map((file) => fileCandidate(judgedListing, file, labelArtists)),
    labels: new Map(),
  };
}

function hasMultipleImplausibleFiles(edges: PairEdge[][]) {
  // A peer who shares generated silence at the release's lengths mixes it
  // with real files, so two such copies of release tracks condemn the folder.
  // One is a damaged or silent track, which the download check refuses alone.
  return (
    new Set(
      edges.flatMap((trackEdges) =>
        trackEdges.filter((edge) => edge.implausible).map((edge) => edge.fileIndex),
      ),
    ).size > 1
  );
}

function buildAssignedTrackMappings(
  trackCount: number,
  pairs: { trackIndex: number; fileIndex: number; score: number }[],
) {
  const fileForTrack: (number | null)[] = Array.from({ length: trackCount }, () => null);
  for (const pair of pairs) fileForTrack[pair.trackIndex] = pair.fileIndex;
  const copiesForTrack: number[][] = fileForTrack.map((fileIndex) =>
    fileIndex == null ? [] : [fileIndex],
  );
  const fit = pairs.length ? pairs.reduce((sum, pair) => sum + pair.score, 0) / pairs.length : 0;
  return { fileForTrack, copiesForTrack, fit };
}

function buildEligibleEdges(
  prepared: PreparedManifest,
  context: JudgeContext,
  files: ReleaseListingFile[],
) {
  const judged = prepared.tracks.map((entry, trackIndex) =>
    files.map((file, fileIndex) => judgePair(context, entry, trackIndex, file, fileIndex)),
  );
  const edges = judged.map((trackEdges) =>
    trackEdges
      .filter((edge) => edge.eligible)
      .sort((left, right) => right.score - left.score || left.fileIndex - right.fileIndex),
  );
  return { judged, edges };
}

function resolveRejectionReason(
  label: ReturnType<typeof labelRejection>,
  implausible: boolean,
  markers: string[],
) {
  if (label) return label.reason;
  if (implausible) return "implausible-file";
  return markers.length ? "unrequested-variant" : "missing-tracks";
}

function prepareListing(manifest: ReleaseManifest, listing: ReleaseListing, policy: Policy) {
  const prepared = preparedRequest(manifest);
  const files = listing.files ?? [];
  const label = labelRejection(manifest, prepared, { ...listing, files }, policy);
  return {
    label,
    policy,
    match: () =>
      buildEligibleEdges(prepared, buildReleaseJudgeContext(prepared, listing, policy), files),
    fileCount: files.length,
  };
}

function releaseVerdict(
  { label, policy, fileCount }: ReturnType<typeof prepareListing>,
  { judged, edges }: ReturnType<typeof buildEligibleEdges>,
) {
  const implausible = hasMultipleImplausibleFiles(edges);
  const assignment = pairTracksWithFiles(edges, fileCount);
  const { fileForTrack, copiesForTrack, fit } = buildAssignedTrackMappings(
    edges.length,
    assignment.pairs,
  );
  const missing = assignment.unassignedTrackIndexes;
  const extras = classifyUnassignedReleaseFiles({
    unassignedFileIndexes: assignment.unassignedFileIndexes,
    edges,
    judged,
    missing,
    copiesForTrack,
    policy,
  });

  const unplaced = judged.filter((_, trackIndex) => missing.includes(trackIndex)).flat();
  const markers = [...new Set([...(label?.markers || []), ...variantMarkers(unplaced)])];
  if (!label && !implausible && missing.length === 0) {
    return {
      kind: "exact" as const,
      fileForTrack,
      copiesForTrack,
      fit,
      assignment,
      policyVersion: policy.version,
    };
  }
  return {
    kind: "rejected" as const,
    reason: resolveRejectionReason(label, implausible, markers),
    missing,
    extras,
    fileForTrack,
    copiesForTrack,
    fit,
    assignment,
    markers,
    policyVersion: policy.version,
  };
}

// Judges whether a listing holds the requested release: every track of the
// complete tracklist at its own place. A file left over that is not another
// copy of a track, such as a deluxe edition's bonus song, is never taken. A
// file the quality profile would refuse still counts, so a listing must
// include every audio file.
export function judgeRelease(
  manifest: ReleaseManifest,
  listing: ReleaseListing,
  policy: Policy = MATCH_POLICY,
) {
  const prepared = prepareListing(manifest, listing, policy);
  return releaseVerdict(prepared, prepared.match());
}

export function judgeReleaseExact(
  manifest: ReleaseManifest,
  listing: ReleaseListing,
  policy: Policy = MATCH_POLICY,
) {
  const prepared = prepareListing(manifest, listing, policy);
  if (prepared.label) return null;
  const matches = prepared.match();
  if (matches.edges.some((row) => !row.length)) return null;
  const verdict = releaseVerdict(prepared, matches);
  return verdict.kind === "exact" ? verdict : null;
}

// For a track search after the release search: the listing holds the
// requested place on this release, whole or with only other tracks absent or
// unverified.
export function releaseHolds(
  manifest: ReleaseManifest,
  listing: ReleaseListing,
  index: number,
  policy: Policy = MATCH_POLICY,
) {
  const prepared = prepareListing(manifest, listing, policy);
  if (prepared.label) return false;
  const matches = prepared.match();
  if (!matches.edges[index]?.length) return false;
  const verdict = releaseVerdict(prepared, matches);
  return (
    verdict.fileForTrack[index] != null &&
    (verdict.kind === "exact" || verdict.reason === "missing-tracks")
  );
}
