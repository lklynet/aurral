import type { NormalizedRelease, NormalizedTrack } from "./metadataMappers.ts";
import { isUnknownTitle } from "../trackMatching/titleText.ts";

type Track = Partial<NormalizedTrack> & {
  discNumber?: unknown;
  recordingMbid?: unknown;
  recordingMbidAliases?: string[];
};

type Release = NormalizedRelease & { releaseMbid?: unknown };

type PressingRelease = Partial<Omit<Release, "tracks">> & { tracks?: Track[] };

type AlbumCandidate = {
  id?: string;
  title?: unknown;
  artistName?: unknown;
  artistId?: unknown;
  releaseDate?: unknown;
  type?: unknown;
  secondaryTypes?: unknown[];
  releaseStatuses?: unknown[];
  score?: unknown;
};

const UNDECOMPOSED_LETTERS = {
  ø: "o",
  Ø: "O",
  æ: "ae",
  Æ: "AE",
  œ: "oe",
  Œ: "OE",
  đ: "d",
  Đ: "D",
  ð: "d",
  Ð: "D",
  ł: "l",
  Ł: "L",
  þ: "th",
  Þ: "TH",
  ß: "ss",
  ẞ: "SS",
} satisfies Record<string, string>;

export function foldDiacritics(value: unknown) {
  return String(value || "")
    .normalize("NFD")
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
    .normalize("NFC")
    .replace(
      /[øØæÆœŒđĐðÐłŁþÞßẞ]/g,
      (letter) => UNDECOMPOSED_LETTERS[letter as keyof typeof UNDECOMPOSED_LETTERS],
    );
}

function normalizeText(value: unknown) {
  return foldDiacritics(String(value || "").normalize("NFKD"))
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function getNormalizedText(value: unknown) {
  return normalizeText(value);
}

export const TITLE_STOP_WORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "feat",
  "featuring",
  "ft",
  "with",
]);

const USENET_STRIP =
  /\b(deluxe|expanded|anniversary|remaster(?:ed)?|bonus|edition|explicit|clean)\b/g;
const MATCHER_STRIP =
  /\b(deluxe|expanded|anniversary|remaster(?:ed)?|bonus|edition|live|mono|stereo|single|ep|explicit|clean)\b/g;

export function normalizeReleaseText(
  value: unknown,
  { extended = false }: { extended?: boolean } = {},
) {
  return foldDiacritics(value)
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\(.*?\)|\[.*?\]/g, " ")
    .replace(extended ? MATCHER_STRIP : USENET_STRIP, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeTitle(value: unknown, { extended = false }: { extended?: boolean } = {}) {
  return normalizeReleaseText(value, { extended })
    .split(" ")
    .filter((word) => word && !TITLE_STOP_WORDS.has(word))
    .join(" ");
}

export function symbolText(value: unknown) {
  return String(value || "").replace(/[^\p{S}\u200D\u{E0020}-\u{E007F}]+/gu, "");
}

function symbolScore(left: unknown, right: unknown) {
  const symbols = symbolText(left);
  return symbols && symbols === symbolText(right) ? 100 : 0;
}

function scoreNormalizedText(a: string, b: string, left: unknown, right: unknown) {
  if (!a && !b) return symbolScore(left, right);
  if (!a || !b) return 0;
  if (a === b) return 100;
  const aWords = a.split(" ");
  const bWords = b.split(" ");
  if (a.includes(b) || b.includes(a)) {
    const ratio = Math.min(aWords.length, bWords.length) / Math.max(aWords.length, bWords.length);
    if (ratio >= 0.6) return 92;
    if (ratio >= 0.25) return 70;
    return 45;
  }
  const leftWords = new Set(aWords);
  const rightWords = new Set(bWords);
  let overlap = 0;
  for (const word of leftWords) {
    if (rightWords.has(word)) overlap += 1;
  }
  return Math.min(99, Math.round(((2 * overlap) / (leftWords.size + rightWords.size)) * 100));
}

export function scoreTextMatch(
  left: unknown,
  right: unknown,
  options?: { extended?: boolean } | null,
) {
  return options != null
    ? scoreNormalizedText(
        normalizeReleaseText(left, options),
        normalizeReleaseText(right, options),
        left,
        right,
      )
    : scoreNormalizedText(normalizeText(left), normalizeText(right), left, right);
}

function positiveMs(value: unknown) {
  return value != null && Number.isFinite(Number(value)) && Number(value) > 0
    ? Math.round(Number(value))
    : null;
}

export function pickResolvedDurationMs({
  playlistDurationMs = null,
  matchedTrackDurationMs = null,
}: {
  playlistDurationMs?: unknown;
  matchedTrackDurationMs?: unknown;
} = {}) {
  return positiveMs(matchedTrackDurationMs) || positiveMs(playlistDurationMs);
}

export function getYear(value: unknown) {
  return String(value || "").match(/\b(19\d{2}|20\d{2})\b/)?.[1] ?? null;
}

function typeRank(value: unknown) {
  if (value === "Album") return 0;
  if (value === "EP") return 1;
  if (value === "Single") return 2;
  return 3;
}

function bootlegPenalty(item: AlbumCandidate | null | undefined) {
  const statuses = Array.isArray(item?.releaseStatuses) ? item.releaseStatuses : [];
  return statuses.some((status) => String(status || "").toLowerCase() === "bootleg") ? 1 : 0;
}

export function artistNamesMatch(left: unknown, right: unknown) {
  const a = normalizeText(left);
  const b = normalizeText(right);
  return Boolean(a) && a === b;
}

export function rankAlbumCandidates<T extends AlbumCandidate>(
  albumTitle: unknown,
  candidates: T[] = [],
  { artistName = "", releaseYear = null }: { artistName?: unknown; releaseYear?: unknown } = {},
): T[] {
  const normalizedArtist = normalizeText(artistName);
  const targetYear = getYear(releaseYear);
  // A free-text search such as "Fleetwood Mac Rumours" names the artist and
  // the title together.
  const titleScore = (candidate: T) =>
    Math.max(
      scoreTextMatch(candidate?.title, albumTitle),
      normalizedArtist
        ? 0
        : scoreTextMatch(`${candidate?.artistName || ""} ${candidate?.title || ""}`, albumTitle),
    );
  return [...candidates].sort((left, right) => {
    const leftTitleScore = titleScore(left);
    const rightTitleScore = titleScore(right);
    if (leftTitleScore !== rightTitleScore) {
      return rightTitleScore - leftTitleScore;
    }

    const leftArtistScore = normalizedArtist ? scoreTextMatch(left?.artistName, artistName) : 0;
    const rightArtistScore = normalizedArtist ? scoreTextMatch(right?.artistName, artistName) : 0;
    if (leftArtistScore !== rightArtistScore) {
      return rightArtistScore - leftArtistScore;
    }

    const leftYear = getYear(left?.releaseDate);
    const rightYear = getYear(right?.releaseDate);
    const leftYearScore =
      targetYear && leftYear === targetYear ? 1 : targetYear && leftYear ? -1 : 0;
    const rightYearScore =
      targetYear && rightYear === targetYear ? 1 : targetYear && rightYear ? -1 : 0;
    if (leftYearScore !== rightYearScore) {
      return rightYearScore - leftYearScore;
    }

    const leftTypeRank = typeRank(left?.type);
    const rightTypeRank = typeRank(right?.type);
    if (leftTypeRank !== rightTypeRank) return leftTypeRank - rightTypeRank;

    const leftSecondary = (left?.secondaryTypes || []).length > 0 ? 1 : 0;
    const rightSecondary = (right?.secondaryTypes || []).length > 0 ? 1 : 0;
    if (leftSecondary !== rightSecondary) return leftSecondary - rightSecondary;

    const leftBootleg = bootlegPenalty(left);
    const rightBootleg = bootlegPenalty(right);
    if (leftBootleg !== rightBootleg) return leftBootleg - rightBootleg;

    const leftScore = Number(left?.score || 0);
    const rightScore = Number(right?.score || 0);
    if (leftScore !== rightScore) return rightScore - leftScore;

    return String(left?.title || "").localeCompare(String(right?.title || ""));
  });
}

export function tracksInOrder(release: { tracks?: Track[] } | null | undefined) {
  const disc = (track: Track) => Number(track?.mediumNumber ?? track?.discNumber) || 1;
  return [...(release?.tracks || [])].sort(
    (left, right) => disc(left) - disc(right) || (left.trackNumber || 0) - (right.trackNumber || 0),
  );
}

// A release can lead a download only when it lists as many tracks as it has.
export function listsEveryTrack(
  release: { tracks?: unknown[]; trackCount?: number | null } | null | undefined,
) {
  const listed = release?.tracks?.length ?? 0;
  return listed > 0 && (!release?.trackCount || release.trackCount === listed);
}

export function runningOrder(release: { tracks?: Track[] } | null | undefined) {
  return tracksInOrder(release)
    .map((track) => getNormalizedText(track.title))
    .join("\n");
}

export function editionOrder(release: { tracks?: Track[] } | null | undefined) {
  return tracksInOrder(release)
    .map((track) => {
      const recording = lowerId(track.recordingId || track.recordingMbid);
      return recording ? `rec:${recording}` : `title:${getNormalizedText(track.title)}`;
    })
    .join("\n");
}

export function median(values: number[]) {
  const sorted = values.filter((value) => Number(value) > 0).sort((left, right) => left - right);
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  return sorted.length % 2 ? upper : Math.round(((sorted[middle - 1] ?? upper) + upper) / 2);
}

const lowerId = (value: unknown) =>
  String(value || "")
    .trim()
    .toLowerCase();
const isOfficial = (release: { status?: unknown } | null | undefined) =>
  String(release?.status || "").toLowerCase() === "official";

function recordingIdSet(track: Track | null | undefined, aliases: Map<string, string[]>) {
  const ids = new Set<string>();
  const recording = lowerId(track?.recordingId || track?.recordingMbid);
  if (recording) ids.add(recording);
  for (const alias of track?.oldRecordingIds || track?.recordingMbidAliases || []) {
    const normalized = lowerId(alias);
    if (normalized) ids.add(normalized);
  }
  for (const alias of aliases.get(recording) || []) {
    const normalized = lowerId(alias);
    if (normalized) ids.add(normalized);
  }
  return ids;
}

function sharesRecording(
  recordings: Set<string>,
  track: Track | null | undefined,
  aliases: Map<string, string[]>,
) {
  if (recordings.size === 0) return false;
  const recording = lowerId(track?.recordingId || track?.recordingMbid);
  if (recording && recordings.has(recording)) return true;
  for (const alias of track?.oldRecordingIds || track?.recordingMbidAliases || []) {
    const normalized = lowerId(alias);
    if (normalized && recordings.has(normalized)) return true;
  }
  for (const alias of aliases.get(recording) || []) {
    const normalized = lowerId(alias);
    if (normalized && recordings.has(normalized)) return true;
  }
  return false;
}

// Each track's lengths, in running order, on the other pressings of a
// release: the same running order, only official ones among releases that
// have any, and the same recording at that place. A rip of an LP listed with
// its sleeve lengths may come from a CD pressing, so those lengths match too,
// but a remix or re-recording with the same titles does not. `aliases` maps
// a recording ID to the IDs merged into it.
export function pressingLengths(
  releases: PressingRelease[],
  release: PressingRelease,
  aliases: Map<string, string[]> = new Map(),
) {
  const own = lowerId(release?.id || release?.releaseMbid);
  const order = runningOrder(release);
  const officialOnly = releases.some(isOfficial);
  const pressings = releases
    .filter(
      (entry) =>
        entry !== release &&
        (!own || lowerId(entry?.id || entry?.releaseMbid) !== own) &&
        (!officialOnly || isOfficial(entry)) &&
        entry?.tracks?.length === release.tracks?.length &&
        runningOrder(entry) === order,
    )
    .map(tracksInOrder);
  return tracksInOrder(release).map((track, index) => {
    const recordings = recordingIdSet(track, aliases);
    return pressings
      .flatMap((tracks) => tracks[index] ?? [])
      .filter((entry) => sharesRecording(recordings, entry, aliases))
      .map((entry) => Number(entry.durationMs))
      .filter((length) => length > 0);
  });
}

// A release keeps the lengths it lists, and a length it lacks is the median
// of its pressings' lengths.
export function withPressingDurations(releases: Release[], release: Release) {
  const ordered = tracksInOrder(release);
  const lengths = pressingLengths(releases, release);
  return {
    ...release,
    tracks: release.tracks.map((track) => ({
      ...track,
      durationMs:
        track.durationMs != null && track.durationMs > 0
          ? track.durationMs
          : (median(lengths[ordered.indexOf(track)] ?? []) ?? track.durationMs),
    })),
  };
}

function tally<T, K>(releases: T[], key: (release: T) => K) {
  const counts = new Map<K, number>();
  for (const release of releases) counts.set(key(release), (counts.get(key(release)) || 0) + 1);
  return counts;
}

// The album is the official tracklist most of its releases share: pressings
// of the standard edition far outnumber deluxe editions and box sets, which
// can run to 90 tracks, and misprints that swap tracks. A tie goes to the
// shorter tracklist, since a deluxe edition pressed as often as the standard
// one is still the deluxe edition, and among its releases a single disc,
// numbered like CD and digital copies, comes first. The expanded edition is the longest one
// that keeps every standard track and is at most twice as long, which leaves
// out box sets.
export function selectAlbumRelease(
  album: { releases?: NormalizedRelease[] } | null | undefined,
  { edition = "standard" }: { edition?: string | null } = {},
) {
  const releases = Array.isArray(album?.releases) ? album.releases : [];
  const withTracks = releases.filter(
    (release) => Array.isArray(release?.tracks) && release.tracks.length > 0,
  );
  const whole = withTracks.filter(listsEveryTrack);
  const candidates = whole.length > 0 ? whole : withTracks;
  const official = candidates.filter(
    (release) => String(release?.status || "").toLowerCase() === "official",
  );
  const pool = official.length > 0 ? official : candidates;
  const [mostCommon] = [...tally(pool, (release) => release.tracks.length)].sort(
    ([leftCount, left], [rightCount, right]) => right - left || leftCount - rightCount,
  );
  if (!mostCommon) return releases[0] || null;
  const [trackCount] = mostCommon;
  const standard = chooseTracklist(pool, trackCount);
  if (edition !== "expanded") return standard;
  const keepsStandardTracks = (release: NormalizedRelease) => {
    const unmatched = [...release.tracks];
    return standard.tracks.every((track) => {
      const index = unmatched.findIndex((candidate) =>
        track.recordingId && candidate.recordingId
          ? candidate.recordingId === track.recordingId
          : getNormalizedText(candidate.title) === getNormalizedText(track.title),
      );
      if (index === -1) return false;
      unmatched.splice(index, 1);
      return true;
    });
  };
  const longer = pool.filter(
    (release) =>
      release.tracks.length > trackCount &&
      release.tracks.length <= trackCount * 2 &&
      keepsStandardTracks(release),
  );
  if (longer.length === 0) return standard;
  return chooseTracklist(longer, Math.max(...longer.map((release) => release.tracks.length)));
}

function unreadableTitleCount(release: NormalizedRelease) {
  return release.tracks.filter(
    (track) => isUnknownTitle(track.title) || !getNormalizedText(track.title),
  ).length;
}

function discCount(release: NormalizedRelease) {
  return new Set(release.tracks.map((track) => track.mediumNumber || 1)).size;
}

function formatRank(release: NormalizedRelease) {
  const formats = release.media.map((medium) => medium.format.trim().toLowerCase()).filter(Boolean);
  if (formats.length === 0) return 2;
  if (formats.every((format) => format === "digital media")) return 0;
  if (formats.every((format) => /\bcd\b|compact disc|sacd|hdcd|shm-cd|blu-spec cd/.test(format))) {
    return 1;
  }
  return 3;
}

export function compareReleaseQuality(left: NormalizedRelease, right: NormalizedRelease) {
  return (
    unreadableTitleCount(left) - unreadableTitleCount(right) ||
    discCount(left) - discCount(right) ||
    formatRank(left) - formatRank(right) ||
    Number(Boolean(left.disambiguation)) - Number(Boolean(right.disambiguation))
  );
}

function chooseTracklist(pool: NormalizedRelease[], trackCount: number) {
  const sameCount = pool.filter((release) => release.tracks.length === trackCount);
  const orders = new Map(sameCount.map((release) => [release, editionOrder(release)] as const));
  const orderCounts = tally(sameCount, (release) => orders.get(release));
  const chosen = sameCount.reduce((best, release) => {
    const commoner = orderCounts.get(orders.get(release))! - orderCounts.get(orders.get(best))!;
    return commoner > 0 || (commoner === 0 && compareReleaseQuality(release, best) < 0)
      ? release
      : best;
  });
  return withPressingDurations(sameCount, chosen);
}
