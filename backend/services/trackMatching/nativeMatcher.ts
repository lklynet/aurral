import { distance } from "fastest-levenshtein";
import {
  checkVariantCompatibility,
  compareVariantProfiles,
  extractVariants,
  prepareVariantRequest,
  RELEASE_MIX_VARIANTS,
  stripPromoDescriptors,
} from "./semanticPolicy.ts";
import { foldDiacritics, symbolText } from "../providers/metadataRanking.ts";
import { discFolderNumber, withoutFeaturedArtists } from "./titleText.ts";
import { isVariousArtistsCredit } from "../../../lib/artistCredit.ts";
import { implausibleBitrateKbps } from "./candidateNormalizer.ts";
import type { NameList, ReleaseTrack } from "./semanticPolicy.ts";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import { logger } from "../logger.ts";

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
  maxDurationGapMs: 10000,
  selectedDurationGapMs: 2000,
  minTitleSimilarity: 0.7,
  minArtistSimilarity: 0.9,
  minArtistNonConflictSimilarity: 0.4,
  selectableScore: 0.78,
  runnerUpMargin: 0.05,
});

export function getMatcherStatus() {
  return { available: true, checked: true, policyVersion: MATCH_POLICY.version, error: null };
}

// Rip tools write Spotify or Deezer IDs into the MusicBrainz tags. Only a
// UUID is a MusicBrainz recording ID.
// How many release tracks and how many folder files resolve to each recording.
export type IsrcRecordingCounts = { tracks: Map<string, number>; files: Map<string, number> };

export function isrcRecordingCounts(
  trackRecordingIds: ReadonlyArray<ReadonlyArray<unknown>>,
  fileIsrcRecordingIds: ReadonlyArray<unknown>,
): IsrcRecordingCounts {
  const tracks = new Map<string, number>();
  const files = new Map<string, number>();
  for (const ids of trackRecordingIds) {
    const distinct = new Set(ids.map(readRecordingMbid).filter((id): id is string => Boolean(id)));
    for (const id of distinct) tracks.set(id, (tracks.get(id) ?? 0) + 1);
  }
  for (const value of fileIsrcRecordingIds) {
    const id = readRecordingMbid(value);
    if (id) files.set(id, (files.get(id) ?? 0) + 1);
  }
  return { tracks, files };
}

// An ISRC is unambiguous for a track when it resolves to that track's recording,
// the recording is on the release once, and no other file of the folder
// resolves to it. The release judge and the per-file validator share this.
export function isIsrcUnambiguous(
  counts: IsrcRecordingCounts,
  isrcRecordingMbid: unknown,
  trackRecordingIds: ReadonlyArray<unknown>,
) {
  const id = readRecordingMbid(isrcRecordingMbid);
  if (!id) return false;
  return (
    trackRecordingIds.some((value) => readRecordingMbid(value) === id) &&
    (counts.tracks.get(id) ?? 0) === 1 &&
    (counts.files.get(id) ?? 0) === 1
  );
}

export function readRecordingMbid(value: unknown) {
  const id = String(value || "")
    .trim()
    .toLowerCase();
  return UUID_REGEX.test(id) ? id : null;
}

// Download sources tag files with the recording's ISRC. Only a 12-character
// code counts, the same rule the catalogue lookup keys on.
export function readIsrc(value: unknown) {
  const list: unknown[] = Array.isArray(value) ? value : [value];
  const code = String(list[0] ?? "")
    .replace(/[^a-z0-9]/gi, "")
    .toUpperCase();
  return code.length === 12 ? code : null;
}

type RecordingRequest = {
  title?: string | null;
  albumName?: string | null;
  artists?: NameList;
  artist?: NameList;
  artistAliases?: NameList;
  secondaryTypes?: NameList;
  // An imported release's tracks also carry their recording IDs.
  releaseTracks?:
    | (ReleaseTrack & { recordingMbid?: unknown; recordingMbidAliases?: NameList })[]
    | null;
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
  return foldDiacritics(String(value || "").normalize("NFKD"))
    .toLowerCase()
    .replace(/\p{Variation_Selector}/gu, "")
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export function titleMatchText(title: string | null | undefined) {
  return normalizeMatchText(title) || symbolText(title);
}

function listingDisc(segments: string[], encoded: number | null, album: string | null | undefined) {
  const disc = encoded ?? discFolderNumber(segments.at(-2), { album });
  return Number.isInteger(disc) && disc! > 0 ? { discNumber: disc } : {};
}

// The album, when known, keeps a folder named for it from reading as a disc.
export function parseListingTitle(
  path: string | null | undefined,
  { album = null }: { album?: string | null } = {},
) {
  const segments = String(path || "").split(/[\\/]/);
  const base = segments
    .at(-1)!
    .replace(/\.[^.]+$/, "")
    .trim();
  if (/^\d{1,3}$/u.test(base))
    return { title: null, trackNumber: Number(base), ...listingDisc(segments, null, album) };
  const placeholder = /^(?:audio\s*)?track\s*(\d{1,3})$/iu.exec(base);
  if (placeholder)
    return {
      title: base,
      trackNumber: Number(placeholder[1]),
      ...listingDisc(segments, null, album),
    };
  const patterns = [
    /^(\d{1,2})-(\d{1,3})(?:\s*[-.]\s*|\s+)(.+)$/u,
    /^.+?\s+-\s+CD(\d{1,2})\s+-\s+(\d{1,3})\s+(.+)$/iu,
    /^\[(\d{1,2})\.(\d{1,3})\]\s*(.+)$/u,
    /^.+?\s+-\s+(\d{1,3})\s+-\s+(.+)$/u,
    /^(\d{1,3})[. -]+(.+)$/u,
    /^(.+?)\s+\((\d{1,3})\)$/u,
  ];
  for (const [index, pattern] of patterns.entries()) {
    const match = pattern.exec(base);
    if (!match) continue;
    const title = (index === 5 ? match[1] : match.at(-1)) ?? "";
    const trackNumber = Number(index < 3 ? match[2] : index === 5 ? match[2] : match[1]);
    return {
      title: title.trim(),
      trackNumber: Number.isFinite(trackNumber) ? trackNumber : null,
      ...listingDisc(segments, index < 3 ? Number(match[1]) : null, album),
    };
  }
  return { title: base, trackNumber: null, ...listingDisc(segments, null, album) };
}

// Similarity of two normalized texts, from 0 to 1.
export function keySimilarity(a: string | null | undefined, b: string | null | undefined) {
  if (!a || !b) return 0;
  if (a.length > 512 || b.length > 512) return 0;
  if (a === b) return 1;
  if (/^\p{S}/u.test(a) || /^\p{S}/u.test(b)) return 0;
  return 1 - distance(a, b) / Math.max(a.length, b.length);
}

function similarity(left: string | null | undefined, right: string | null | undefined) {
  return keySimilarity(normalizeMatchText(left), normalizeMatchText(right));
}

const VARIANTS = [
  "live",
  "remix",
  "acoustic",
  "instrumental",
  "demo",
  "edit",
  "karaoke",
  "cover",
  "nightcore",
];

function variants(title: string | null | undefined) {
  const normalized = normalizeMatchText(title);
  const found = VARIANTS.filter((variant) => new RegExp(`\\b${variant}\\b`, "u").test(normalized));
  const mix = /\b(extended|radio|club|dance|single|album) mix\b/u.exec(normalized);
  if (mix) found.push(`${mix[1]}-mix`);
  return found;
}

function coreMatchTitle(title: string | null | undefined) {
  return withoutFeaturedArtists(
    (stripPromoDescriptors(title) || String(title || ""))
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
  return normalizeMatchText(String(name || "").replace(/&/g, " and ")).replace(/^the (?=\S)/u, "");
}

function artistKeys(name: string | null | undefined) {
  const key = artistKey(name);
  return [key, key.replace(/ /g, "")];
}

function keyedArtistSimilarity(requestedKeys: string[][], credits: NameList) {
  const offered = asNames(credits).flatMap((credit) => creditedArtists(credit).map(artistKeys));
  if (!requestedKeys.length || !asNames(credits).length) return null;
  return Math.max(
    0,
    ...requestedKeys.flatMap(([left, leftJoined]) =>
      offered.map(([right, rightJoined]) =>
        Math.max(keySimilarity(left, right), keySimilarity(leftJoined, rightJoined)),
      ),
    ),
  );
}

const requestedArtistKeys = (names: NameList) =>
  asNames(names)
    .filter((name) => !isVariousArtistsCredit(name))
    .map((name) => artistKeys(coreArtist(name)));

export function bestArtistSimilarity(requestedNames: NameList, credits: NameList) {
  return keyedArtistSimilarity(requestedArtistKeys(requestedNames), credits);
}

function nonLatinTitleContradiction(
  left: string | null | undefined,
  right: string | null | undefined,
) {
  const a = normalizeMatchText(coreMatchTitle(left));
  const b = normalizeMatchText(coreMatchTitle(right));
  return Boolean(a && b && a !== b && /(?!\p{Script=Latin})\p{L}/u.test(`${a} ${b}`));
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

// The request side of `compareRecording`, worked out once for every
// candidate compared with it.
export function prepareRecordingRequest(request: RecordingRequest) {
  const lengths = [
    request.durationMs ?? request.duration_ms,
    ...asNames(request.pressingDurationsMs),
  ].map(Number);
  return {
    durations: [...new Set(lengths.filter((length) => Number.isFinite(length) && length > 0))],
    variants: prepareVariantRequest({
      trackName: request.title,
      albumName: request.albumName,
      artists: asNames(request.artists || request.artist),
      artistAliases: asNames(request.artistAliases),
      secondaryTypes: asNames(request.secondaryTypes),
      releaseTracks: request.releaseTracks,
    }),
    titleKey: titleKey(request.title),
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
// and does not know a bare "(Edit)" or a radio, dance, single, or album mix.
const EDIT_VARIANTS = new Set(["edit", "remix"]);

function editContradiction(
  requestTitle: string | null | undefined,
  candidateTitle: string | null | undefined,
) {
  const requested = variants(requestTitle).filter(
    (variant) => EDIT_VARIANTS.has(variant) || variant.endsWith("-mix"),
  );
  const offered = variants(candidateTitle).filter(
    (variant) => variant === "edit" || variant.endsWith("-mix"),
  );
  return (
    offered.find((variant) => !requested.includes(variant)) ||
    requested.find(
      (variant) => !variant.endsWith("-mix") && !variants(candidateTitle).includes(variant),
    ) ||
    null
  );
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
  if (nonLatinTitleContradiction(request.title, candidate.title)) contradictions.push("title");
  // MusicBrainz merges duplicate recordings, and files tagged before a merge
  // carry an ID that the recording keeps as an alias.
  const requestIds = [
    request.recordingMbid || request.recording_mbid,
    ...asNames(request.recordingMbidAliases),
  ]
    .map(readRecordingMbid)
    .filter(Boolean);
  const requestId = requestIds[0] || "";
  const candidateId = readRecordingMbid(candidate.recordingMbid || candidate.recording_mbid) || "";
  const sameRecording = Boolean(candidateId) && requestIds.includes(candidateId);
  if (requestId && candidateId && !sameRecording) contradictions.push("recording-mbid");
  // A file whose ISRC the catalogue maps to a requested recording is that
  // recording. Its title and length may still differ: pressings and taggers
  // vary both while the recording stays the same.
  const isrcRecordingId = readRecordingMbid(candidate.isrcRecordingMbid) || "";
  const sameIsrc = Boolean(isrcRecordingId) && requestIds.includes(isrcRecordingId);
  const offeredTitle = [candidate.versionTitle || candidate.title, candidate.fileNameTitle]
    .filter(Boolean)
    .join(" ");
  const edit = offeredTitle && editContradiction(request.title, offeredTitle);
  if (edit) contradictions.push(edit);
  for (const contradiction of variantContradictions(prepared, candidate, labels)) {
    if (!contradictions.includes(contradiction)) contradictions.push(contradiction);
  }
  // A track's length on the release, or on another official pressing in the
  // same running order, since a rip of either is the same recording.
  const candidateDuration = Number(candidate.durationMs ?? candidate.duration_ms);
  const gap =
    prepared.durations.length && Number.isFinite(candidateDuration) && candidateDuration > 0
      ? Math.min(...prepared.durations.map((length) => Math.abs(length - candidateDuration)))
      : null;
  if (gap != null && gap > policy.maxDurationGapMs) contradictions.push("duration");
  if (
    implausibleBitrateKbps({
      path: candidate.path || candidate.filename,
      sizeBytes: candidate.sizeBytes,
      durationMs: candidateDuration,
      trackTitle: request.title,
    }) != null
  )
    contradictions.push("implausible-file");

  const title = keySimilarity(prepared.titleKey, titleKey(candidate.title));
  const artist = keyedArtistSimilarity(
    prepared.performerKeys,
    candidate.artists || candidate.artist,
  );
  if (artist != null && artist < policy.minArtistNonConflictSimilarity)
    contradictions.push("artist");
  // The ISRC names the recording, so a different title or a pressing's
  // length cannot contradict it. A length past the outer window still does:
  // that is no longer a pressing of the requested recording. The narrowed
  // windows some callers pass target title-matched files, not identified ones.
  const effectiveContradictions = sameIsrc
    ? contradictions.filter(
        (contradiction) =>
          contradiction !== "title" &&
          (contradiction !== "duration" || (gap != null && gap > MATCH_POLICY.maxDurationGapMs)),
      )
    : contradictions;
  const evidence = [];
  if (sameRecording) evidence.push("recording-mbid");
  if (sameIsrc) evidence.push("isrc");
  if (title >= policy.minTitleSimilarity) evidence.push("title");
  if (artist != null && artist >= policy.minArtistSimilarity) evidence.push("artist");
  if (gap != null && gap <= policy.maxDurationGapMs) evidence.push("duration");
  const score = Math.min(
    1,
    title * 0.55 +
      (artist ?? 0) * 0.2 +
      (gap == null ? 0 : Math.max(0, 1 - gap / policy.maxDurationGapMs)) * 0.25 +
      (evidence.includes("recording-mbid") || evidence.includes("isrc") ? 0.2 : 0),
  );
  return {
    contradictions: effectiveContradictions,
    evidence,
    score,
    titleSimilarity: title,
    artistSimilarity: artist,
    durationGapMs: gap,
  };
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
  // A request credited only to "Various Artists" has no performer to check.
  const performerUnknown =
    requestPerformers(request).length === 0 &&
    asNames(request.artists || request.artist).length > 0;
  let decision = "skip";
  let selectedIndex = null;
  if (best) {
    const strongDuration =
      best.evidence.includes("recording-mbid") ||
      (best.durationGapMs != null && best.durationGapMs <= policy.selectedDurationGapMs);
    const singleCandidateNeedsExactDuration =
      candidates.length === 1 &&
      !best.evidence.includes("recording-mbid") &&
      best.durationGapMs !== 0;
    decision =
      strongDuration &&
      !singleCandidateNeedsExactDuration &&
      (!performerUnknown || best.evidence.includes("recording-mbid")) &&
      best.score >= policy.selectableScore &&
      (!runnerUp || best.score - runnerUp.score >= policy.runnerUpMargin)
        ? "selectable"
        : "uncertain";
    if (decision === "selectable") selectedIndex = best.index;
  }
  return { decision, selectedIndex, candidates: assessed, policyVersion: policy.version };
}

function maximumWeightColumns(weights: number[][]) {
  const rowCount = weights.length;
  const columnCount = weights[0]?.length || 0;
  const rowPotential = new Array<number>(rowCount + 1).fill(0);
  const columnPotential = new Array<number>(columnCount + 1).fill(0);
  const rowForColumn = new Array<number>(columnCount + 1).fill(0);
  const previousColumn = new Array<number>(columnCount + 1).fill(0);
  for (let row = 1; row <= rowCount; row += 1) {
    rowForColumn[0] = row;
    let column = 0;
    const distance = new Array<number>(columnCount + 1).fill(Infinity);
    const visited = new Array<boolean>(columnCount + 1).fill(false);
    do {
      visited[column] = true;
      const currentRow = rowForColumn[column] ?? 0;
      const currentWeights = weights[currentRow - 1] ?? [];
      let nextColumn = 0;
      let smallest = Infinity;
      for (let candidate = 1; candidate <= columnCount; candidate += 1) {
        if (visited[candidate]) continue;
        const reducedCost =
          -(currentWeights[candidate - 1] ?? 0) -
          (rowPotential[currentRow] ?? 0) -
          (columnPotential[candidate] ?? 0);
        const known = distance[candidate] ?? Infinity;
        if (reducedCost < known) {
          distance[candidate] = reducedCost;
          previousColumn[candidate] = column;
        }
        const reached = Math.min(known, reducedCost);
        if (reached < smallest) {
          smallest = reached;
          nextColumn = candidate;
        }
      }
      for (let candidate = 0; candidate <= columnCount; candidate += 1) {
        if (visited[candidate]) {
          const visitedRow = rowForColumn[candidate] ?? 0;
          rowPotential[visitedRow] = (rowPotential[visitedRow] ?? 0) + smallest;
          columnPotential[candidate] = (columnPotential[candidate] ?? 0) - smallest;
        } else {
          distance[candidate] = (distance[candidate] ?? Infinity) - smallest;
        }
      }
      column = nextColumn;
    } while (rowForColumn[column] !== 0);
    do {
      const nextColumn = previousColumn[column] ?? 0;
      rowForColumn[column] = rowForColumn[nextColumn] ?? 0;
      column = nextColumn;
    } while (column !== 0);
  }
  const columns = new Array<number>(rowCount).fill(-1);
  for (let column = 1; column <= columnCount; column += 1) {
    const row = rowForColumn[column];
    if (row) columns[row - 1] = column - 1;
  }
  return columns;
}

const positiveNumber = (value: unknown) =>
  Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;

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
  if (discAgrees && (fileTrack === trackNumber || fileTrack === runningNumber)) return "same";
  if (
    discAgrees &&
    trackDisc &&
    fileTrack > 100 &&
    Math.floor(fileTrack / 100) === trackDisc &&
    fileTrack % 100 === trackNumber
  )
    return "same";
  return "different";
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
    for (const edge of trackEdges) row[edge.fileIndex] = cardinalityBonus + edge.score;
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
  if (!(expected > 0 && actual > 0 && expected !== actual) || Number(actualDiscNumber) > 1)
    return false;
  const siblingTitle = request.albumTrackTitles?.[actual - 1];
  return Boolean(siblingTitle) && titleMatchText(siblingTitle) !== titleMatchText(request.title);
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

export function verifyDownloadedRecording(
  request: RecordingRequest,
  observed: RecordingCandidate & { album?: string | null },
  policy: MatchPolicy = MATCH_POLICY,
  folder: {
    isrcRecordingMbids?: ReadonlyArray<unknown> | null;
    isrc?: string | null;
    // The pinned release's recording IDs when a single track downloads without
    // an album import, which is the only other way to count a recording.
    releaseRecordingIds?: ReadonlyArray<ReadonlyArray<unknown>> | null;
  } = {},
) {
  const prepared = prepareRecordingRequest(request);
  const result = compareRecording(request, observed, policy, prepared);
  const sameAlbum = isSameAlbumTitle(request.albumName, observed.album);
  const requestIds = [request.recordingMbid, ...asNames(request.recordingMbidAliases)];
  // Only a pinned release and its folder can tell whether the ISRC is
  // unambiguous; without them the file is judged as before.
  const releaseRecordingIds =
    folder.releaseRecordingIds ??
    (request.releaseTracks ?? []).map((track) => [
      track.recordingMbid,
      ...asNames(track.recordingMbidAliases),
    ]);
  const unambiguous =
    folder.isrcRecordingMbids != null &&
    isIsrcUnambiguous(
      isrcRecordingCounts(releaseRecordingIds, folder.isrcRecordingMbids),
      observed.isrcRecordingMbid,
      requestIds,
    );
  // A recording that repeats on the release, or a folder without its counts,
  // cannot lean on the ISRC alone: the title, artist and length decide as
  // before.
  if (!unambiguous) result.evidence = result.evidence.filter((entry) => entry !== "isrc");
  if (
    sameAlbum &&
    !unambiguous &&
    isSiblingTrackPosition(request, observed.trackNumber, observed.discNumber)
  ) {
    result.contradictions.push("sibling-track-index");
  }
  // An unambiguous ISRC is not vetoed by the credited artist either.
  if (unambiguous) result.contradictions = result.contradictions.filter((c) => c !== "artist");
  if (
    observed.fileNameTitle &&
    !result.evidence.includes("isrc") &&
    (nonLatinTitleContradiction(request.title, observed.fileNameTitle) ||
      (result.titleSimilarity >= policy.minTitleSimilarity &&
        titleMatchText(observed.fileNameTitle) &&
        titleSimilarity(request.title, observed.fileNameTitle) < policy.minTitleSimilarity))
  ) {
    result.contradictions.push("filename-title");
  }
  // Another song by the same artist with a similar length is not a near
  // match: without its title or recording ID, a file is a different song. A
  // resolved ISRC is its recording ID.
  if (
    !result.evidence.includes("recording-mbid") &&
    !result.evidence.includes("isrc") &&
    !result.evidence.includes("title") &&
    !result.contradictions.includes("title")
  ) {
    result.contradictions.push("title");
  }
  let decision = "ambiguous";
  if (result.contradictions.length) decision = "no_match";
  else if (result.evidence.includes("recording-mbid") || result.evidence.includes("isrc"))
    decision = "matched";
  else if (
    result.evidence.includes("title") &&
    result.evidence.includes("artist") &&
    (result.durationGapMs != null
      ? result.durationGapMs <= policy.selectedDurationGapMs
      : prepared.durations.length === 0 &&
        sameAlbum &&
        isRequestedTrackPosition(request, observed.trackNumber, observed.discNumber))
  )
    decision = "matched";
  logger.info("downloads", "Recording verification verdict", {
    requested: {
      trackNumber: request.trackNumber ?? null,
      discNumber: request.discNumber ?? null,
      title: request.title ?? null,
      recordingMbid: requestIds.map(readRecordingMbid).find(Boolean) ?? null,
    },
    file: {
      name: observed.filename ?? observed.path ?? null,
      trackNumber: observed.trackNumber ?? null,
      discNumber: observed.discNumber ?? null,
      title: observed.title ?? null,
      artists: observed.artists ?? null,
      isrc: folder.isrc ?? null,
      isrcRecordingMbid: readRecordingMbid(observed.isrcRecordingMbid),
      recordingMbid: readRecordingMbid(observed.recordingMbid),
    },
    result: decision === "matched" ? "accepted" : "rejected",
    decision,
    contradictions: result.contradictions,
    isrcUnambiguous: unambiguous,
  });
  return { decision, ...result, policyVersion: policy.version, isrcUnambiguous: unambiguous };
}

// The comparable core of a title, without versions, guests, and promotion.
export function titleKey(title: string | null | undefined) {
  return titleMatchText(coreMatchTitle(title));
}

export function titleSimilarity(
  requested: string | null | undefined,
  offered: string | null | undefined,
) {
  return keySimilarity(titleKey(requested), titleKey(offered));
}

const spelledOut = (title: string | null | undefined) =>
  String(title || "").replace(/&/gu, " and ");

const songWords = (title: string | null | undefined) =>
  normalizeMatchText(
    spelledOut(title)
      .replace(/\s*[([][^)\]]*[)\]]/gu, " ")
      .split(/\s(?:-|–|—)\s|\s(?:feat\.?|ft\.?|featuring)\s/iu)[0],
  )
    .split(" ")
    .filter(Boolean);

const holdsWords = (outer: string[], inner: string[]) =>
  inner.length * 2 >= outer.length &&
  outer.some((_, start) => inner.every((word, offset) => outer[start + offset] === word));

const withoutGuests = (title: string | null | undefined) =>
  String(title || "")
    .replace(/\s*[([]\s*(?:feat\.?|ft\.?|featuring|with)\s[^)\]]*[)\]]/giu, " ")
    .replace(/\s(?:feat\.?|ft\.?|featuring)\s[^([\-–—]*/giu, " ");

// A guest's name, such as "feat. Live", says nothing about the version.
const isOtherVersion = (
  leftTitle: string | null | undefined,
  rightTitle: string | null | undefined,
) => {
  const [left, right] = [leftTitle, rightTitle].map(withoutGuests);
  const version = (title: string | null | undefined) =>
    variants(title)
      .filter((variant) => variant !== "cover")
      .join("|");
  const contradicts = (expected: string | null | undefined, actual: string | null | undefined) =>
    compareVariantProfiles(extractVariants(expected), extractVariants(actual)).contradictions.some(
      (variant) => variant !== "cover" && !RELEASE_MIX_VARIANTS.has(variant),
    );
  return version(left) !== version(right) || contradicts(left, right) || contradicts(right, left);
};

// At one place on an album, two titles name the same song when they differ
// only in spelling, such as "&" for "and" or a space between words, in a note
// in brackets or after a dash, or in words one adds, and neither is a live, sped-up, edited, or other version the other is
// not. A note that the artist covers the song changes nothing on their own
// album.
export function isSameSongAtPlace(
  left: string | null | undefined,
  right: string | null | undefined,
) {
  if (isOtherVersion(left, right)) return false;
  const [a, b] = [songWords(left), songWords(right)];
  if (!a.length || !b.length) return false;
  const allWords = (title: string | null | undefined) =>
    normalizeMatchText(spelledOut(title)).split(" ");
  const allA = allWords(left);
  const allB = allWords(right);
  return (
    a.join("") === b.join("") ||
    holdsWords(allB, a) ||
    holdsWords(allA, b) ||
    similarity(a.join(" "), b.join(" ")) >= 0.8
  );
}
