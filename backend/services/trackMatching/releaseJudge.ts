import { distance } from "fastest-levenshtein";
import {
  bestArtistSimilarity,
  comparePosition,
  compareRecording,
  keySimilarity,
  MATCH_POLICY,
  normalizeMatchText,
  pairTracksWithFiles,
  parseListingTitle,
  prepareRecordingRequest,
  readRecordingMbid,
  titleKey,
  titleMatchText,
} from "./nativeMatcher.ts";
import {
  labelContradictions,
  prepareVariantRequest,
  RELEASE_MIX_VARIANTS,
  type NameList,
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

const IDENTITY_BLOCKERS = new Set(["title", "recording-mbid", "artist", "duration", "position"]);
const PLACEHOLDER_TITLE = /^(?:audio\s*)?track\s*\d{1,3}$/u;

type ReleaseManifestTrack = Pick<
  BuiltReleaseManifestTrack,
  | "title"
  | "artists"
  | "artistAliases"
  | "durationMs"
  | "pressingDurationsMs"
  | "trackNumber"
  | "discNumber"
  | "recordingMbid"
  | "recordingMbidAliases"
>;

type ReleaseManifest = Pick<BuiltReleaseManifest, "title" | "artistNames" | "secondaryTypes"> & {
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

type JudgedListing = Omit<ReleaseListing, "files"> & { files: ReleaseListingFile[] };

type Policy = typeof MATCH_POLICY;
type Position = ReturnType<typeof comparePosition>;
type VariantPrep = ReturnType<typeof prepareVariantRequest>;
type TitleFacts = ReturnType<typeof titleFacts>;
type TrackEntry = ReturnType<typeof trackRequest>;
type PreparedManifest = { label: VariantPrep; tracks: TrackEntry[] };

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
  isrcUnambiguous: boolean;
};

type JudgeContext = {
  listing: JudgedListing;
  policy: Policy;
  labelArtists: NameList;
  artistVouched: boolean;
  ordered: boolean;
  fileTitles: TitleFacts[];
  labels: Map<string, string[][] | null>;
  // How many release tracks and how many folder files resolve to each recording.
  isrcCounts: { tracks: Map<string, number>; files: Map<string, number> };
};

// Blockers an unambiguous ISRC cannot be vetoed by: the file's place and its
// artist credit. Title and length still can.
const ISRC_RELAXED_BLOCKERS = new Set(["position", "artist"]);

const countOf = (counts: Map<string, number>, id: string | null | undefined) =>
  id ? (counts.get(id) ?? 0) : 0;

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

function containsWords(text: string | null | undefined, phrase: string) {
  const words = normalizeMatchText(phrase);
  return Boolean(words) && ` ${normalizeMatchText(text)} `.includes(` ${words} `);
}

function namesArtist(label: string | null | undefined, performers: string[], threshold: number) {
  return (
    performers.some((name) => containsWords(label, name)) ||
    (bestArtistSimilarity(performers, [label]) ?? 0) >= threshold
  );
}

// An artist label that names no one on the release claims another artist.
// "Various Artists" names no one.
function artistConflict(label: string | null | undefined, performers: string[], policy: Policy) {
  if (!label || isVariousArtistsCredit(label) || performers.length === 0) return false;
  return (
    !namesArtist(label, performers, policy.minArtistNonConflictSimilarity) &&
    !performers.some((name) => otherScript(label, name))
  );
}

function releaseName(manifest: ReleaseManifest) {
  return normalizeMatchText(coreAlbumTitle(manifest.title));
}

// The parts of an album label that name an album: what is left after the
// artist, years, discs, formats, and bracketed notes.
function albumClaims(label: string | null | undefined, performers: string[], policy: Policy) {
  return String(label || "")
    .replace(/[[({][^\])}]*[\])}]/gu, " - ")
    .split(/\s+[-–—]\s+|\s*[\\/|]\s*/u)
    .filter(
      (segment) =>
        !isVariousArtistsCredit(segment) &&
        (bestArtistSimilarity(performers, [segment]) ?? 0) < policy.minArtistSimilarity,
    )
    .map((segment) => normalizeMatchText(coreAlbumTitle(segment)).split(" "))
    .map((words) => {
      let start = 0;
      let end = words.length;
      while (start < end && isReleaseNoiseWord(words[start] ?? "")) start += 1;
      while (end > start && isReleaseNoiseWord(words[end - 1] ?? "")) end -= 1;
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
  manifest: ReleaseManifest,
  performers: string[],
  policy: Policy,
) {
  const release = releaseName(manifest);
  const claims = albumClaims(label, performers, policy);
  return (
    Boolean(release) &&
    claims.length > 0 &&
    !claims.some((claim) => namesAlbum(claim, release, policy))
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
  const request = {
    title: track.title,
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
  };
}

// A search judges every folder against one manifest, so the request side is
// prepared once per manifest.
const preparedRequests = new WeakMap<ReleaseManifest, PreparedManifest>();

function preparedRequest(manifest: ReleaseManifest) {
  let prepared = preparedRequests.get(manifest);
  if (!prepared) {
    prepared = {
      label: prepareVariantRequest({
        albumName: manifest.title,
        artists: manifest.artistNames,
        secondaryTypes: manifest.secondaryTypes,
        releaseTracks: manifest.tracks,
      }),
      tracks: manifest.tracks.map((track) => trackRequest(manifest, track)),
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
  const { listing, policy, labelArtists, artistVouched, ordered, fileTitles, labels } = context;
  const { track } = entry;
  const blocked = (blockers: string[], named: boolean, position: Position | null): PairEdge => ({
    fileIndex,
    trackIndex,
    blockers,
    named,
    position,
    eligible: false,
    sameSong: false,
    score: 0,
    isrcUnambiguous: false,
  });
  const fileTitle = fileTitles[fileIndex] ?? titleFacts(file.title);
  const titled = readsAsTitle(entry.title, fileTitle);
  const recordingId = readRecordingMbid(file.recordingMbid);
  const sameRecording = Boolean(recordingId) && entry.recordingIds.includes(recordingId);
  // A file whose ISRC the catalogue maps to this track's recording is this
  // track, however its title reads. A file that names another track's place
  // still cannot take it.
  const isrcRecordingId = readRecordingMbid(file.isrcRecordingMbid);
  const sameIsrc = Boolean(isrcRecordingId) && entry.recordingIds.includes(isrcRecordingId);
  // The ISRC is unambiguous when it names this track's recording, that recording
  // is on the release once, and only this file of the folder resolves to it.
  const isrcUnambiguous =
    sameIsrc &&
    countOf(context.isrcCounts.tracks, isrcRecordingId) === 1 &&
    countOf(context.isrcCounts.files, isrcRecordingId) === 1;
  const similarTitle =
    titled && keySimilarity(entry.title.key, fileTitle.key) >= policy.minTitleSimilarity;
  if (titled && !similarTitle && !sameRecording && !sameIsrc)
    return blocked(["title"], false, null);
  const position = comparePosition(track, file, ordered ? trackIndex + 1 : null);
  if (position === "different" && !isrcUnambiguous)
    return blocked(["position"], similarTitle || sameRecording, position);
  const candidate = fileCandidate(listing, file, labelArtists);
  const comparison = compareRecording(
    entry.request,
    titled ? candidate : { ...candidate, title: null, versionTitle: file.title },
    policy,
    entry.prepared,
    labels,
  );
  const blockers = comparison.contradictions.filter(
    (variant) =>
      !RELEASE_MIX_VARIANTS.has(variant) &&
      !(isrcUnambiguous && ISRC_RELAXED_BLOCKERS.has(variant)),
  );
  const gap = comparison.durationGapMs;
  // The ISRC names the recording, so a pressing's length within the outer
  // window cannot block its place. Past the window it still does.
  if (
    gap != null &&
    gap > policy.selectedDurationGapMs &&
    !blockers.includes("duration") &&
    !(sameIsrc && gap <= MATCH_POLICY.maxDurationGapMs)
  )
    blockers.push("duration");
  const recording = comparison.evidence.includes("recording-mbid");
  const titleEvidence = comparison.evidence.includes("title");
  const exactTitle = comparison.titleSimilarity === 1;
  const placed = position === "same";
  const identity =
    recording ||
    sameIsrc ||
    (titleEvidence && gap != null) ||
    (exactTitle && placed) ||
    (!titled && placed && gap != null && (artistVouched || comparison.evidence.includes("artist")));
  const implausible = implausibleBitrateKbps({ ...file, trackTitle: track.title }) != null;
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
    isrcUnambiguous,
  };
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
  prepared: VariantPrep,
  listing: JudgedListing,
  performers: string[],
  policy: Policy,
) {
  const product = listing.albumLabel
    ? otherProductMarker(listing.albumLabel, [manifest.title, ...manifest.artistNames], {
        album: true,
      })
    : null;
  if (product) return { reason: "other-product", markers: [product] };
  if (artistConflict(listing.artistLabel, performers, policy))
    return { reason: "artist-conflict", markers: [] };
  const variants = labelVariants(prepared, listing);
  if (variants.length) return { reason: "unrequested-variant", markers: variants };
  const albums = [listing.albumLabel, ...listing.files.map((file) => file.album)].filter(Boolean);
  if ([...new Set(albums)].some((album) => albumConflict(album, manifest, performers, policy))) {
    return { reason: "album-conflict", markers: [] };
  }
  return null;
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
  const files = listing.files || [];
  const performers = performerNames(manifest);
  const artistVouched =
    Boolean(listing.artistLabel) &&
    !isVariousArtistsCredit(listing.artistLabel) &&
    namesArtist(listing.artistLabel, performers, policy.minArtistSimilarity);
  const prepared = preparedRequest(manifest);
  const isrcCounts = { tracks: new Map<string, number>(), files: new Map<string, number>() };
  for (const entry of prepared.tracks)
    for (const id of new Set(entry.recordingIds.filter((value): value is string => Boolean(value))))
      isrcCounts.tracks.set(id, (isrcCounts.tracks.get(id) ?? 0) + 1);
  for (const file of files) {
    const id = readRecordingMbid(file.isrcRecordingMbid);
    if (id) isrcCounts.files.set(id, (isrcCounts.files.get(id) ?? 0) + 1);
  }
  const context: JudgeContext = {
    listing: { ...listing, files },
    policy,
    labelArtists: artistVouched ? [listing.artistLabel] : [],
    artistVouched,
    ordered: manifest.tracks.every((track) => Number(track.trackNumber) > 0),
    fileTitles: files.map((file) => titleFacts(file.title)),
    labels: new Map(),
    isrcCounts,
  };
  const judged = prepared.tracks.map((entry, trackIndex) =>
    files.map((file, fileIndex) => judgePair(context, entry, trackIndex, file, fileIndex)),
  );
  const edges = judged.map((trackEdges) =>
    trackEdges
      .filter((edge) => edge.eligible)
      .sort((left, right) => right.score - left.score || left.fileIndex - right.fileIndex),
  );
  const assignment = pairTracksWithFiles(edges, files.length);
  const fileForTrack: (number | null)[] = manifest.tracks.map(() => null);
  for (const pair of assignment.pairs) fileForTrack[pair.trackIndex] = pair.fileIndex;

  const copiesForTrack: number[][] = fileForTrack.map((fileIndex) =>
    fileIndex == null ? [] : [fileIndex],
  );
  const missing = assignment.unassignedTrackIndexes;
  const extras: number[] = [];
  for (const fileIndex of assignment.unassignedFileIndexes) {
    const copyOf = edges
      .flatMap((trackEdges) => trackEdges)
      .filter((edge) => edge.fileIndex === fileIndex && edge.sameSong)
      .map((edge) => edge.trackIndex);
    const [onlyCopyOf] = copyOf;
    if (copyOf.length === 1 && onlyCopyOf !== undefined)
      copiesForTrack[onlyCopyOf]?.push(fileIndex);
    // A paired track's song whose length misses the window, such as a VBR
    // MP3 beside its FLAC, is another copy, though not one to download.
    const unverified = judged.some(
      (trackEdges, trackIndex) =>
        failedPairing(trackEdges[fileIndex], policy) &&
        (missing.includes(trackIndex) || trackEdges[fileIndex]?.sameSong === true),
    );
    if (copyOf.length === 0 && !unverified) extras.push(fileIndex);
  }
  const fit = assignment.pairs.length
    ? assignment.pairs.reduce((sum, pair) => sum + pair.score, 0) / assignment.pairs.length
    : 0;

  const label = labelRejection(manifest, prepared.label, context.listing, performers, policy);
  // A peer who shares generated silence at the release's lengths mixes it
  // with real files, so two such copies of release tracks condemn the folder.
  // One is a damaged or silent track, which the download check refuses alone.
  const implausible =
    new Set(
      edges.flatMap((trackEdges) =>
        trackEdges.filter((edge) => edge.implausible).map((edge) => edge.fileIndex),
      ),
    ).size > 1;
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
  const reason =
    label?.reason ||
    (implausible ? "implausible-file" : null) ||
    (markers.length ? "unrequested-variant" : "missing-tracks");
  return {
    kind: "rejected" as const,
    reason,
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

// For a track search after the release search: the listing holds the
// requested place on this release, whole or with only other tracks absent or
// unverified.
export function releaseHolds(
  manifest: ReleaseManifest,
  listing: ReleaseListing,
  index: number,
  policy: Policy = MATCH_POLICY,
) {
  const verdict = judgeRelease(manifest, listing, policy);
  if (verdict.kind !== "exact" && verdict.reason !== "missing-tracks") return false;
  return verdict.fileForTrack[index] != null;
}
