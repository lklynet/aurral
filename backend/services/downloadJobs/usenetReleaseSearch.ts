// Usenet release-candidate scoring.
//
// Usenet results are releases, not individual tracks, so pre-download
// ranking stays release-oriented (title identity gate plus format/size/noise
// tie-breakers). Post-download identity is validated by the shared
// trackMatching engine: downloaded files are assigned to expected tracks
// with native one-to-one assignment and validated per file.

import path from "path";
import {
  foldDiacritics,
  normalizeReleaseText as normalizeText,
  normalizeTitle,
  getYear,
} from "../providers/metadataRanking.ts";
import {
  coreAlbumTitle,
  otherProductMarker,
  withoutFeaturedArtists,
} from "../trackMatching/titleText.ts";
import { isVariousArtistsCredit } from "../../../lib/artistCredit.ts";
import {
  checkVariantCompatibility,
  labelContradictions,
  prepareVariantRequest,
  type ReleaseTrack,
} from "../trackMatching/semanticPolicy.ts";
import { splitGluedSourceCodec } from "../qualityProfileModel.ts";
import { stripSearchApostrophes } from "../usenetClientCommon.ts";

const AUDIO_CATEGORY_MIN = 3000;
const AUDIO_CATEGORY_MAX = 3999;
const AUDIO_VIDEO_CATEGORY = 3020;
const DEFAULT_MAX_RELEASE_SIZE_MB = 2500;
const AUDIO_FORMAT_MARKER = /\b(?:flac|mp3|aac|m4a|ogg|wav|opus|alac|ape|wma|lossless)\b/u;
const VIDEO_RESOLUTION_MARKER = /\b(?:720|1080|2160)p\b/u;
const VIDEO_CODEC_OR_SOURCE_MARKER =
  /\b(?:av1|vp9|x264|x265|h264|h265|hevc|hdtv|web dl|webdl|webrip)\b/u;

export interface UsenetRelease {
  guid?: string | null;
  title?: string;
  size?: number;
  downloadUrl?: string;
  indexerId?: number | null;
  indexer?: string | null;
  protocol?: string;
  categories?: number[];
  tracks?: number | null;
}

export interface UsenetSearchContext {
  artistName?: string | null;
  artistAliases?: string[];
  albumName?: string | null;
  trackName?: string | null;
  releaseYear?: string | number | null;
  albumTrackCount?: number | null;
  compilation?: boolean;
  secondaryTypes?: string[];
  releaseTracks?: ReleaseTrack[];
}

interface UsenetRankOptions {
  maxReleaseSizeMb?: number;
  protocol?: "usenet" | "torrent";
}

type PhraseSpan = [start: number, end: number];

function hasAudioCategory(release: UsenetRelease) {
  const categories = Array.isArray(release.categories) ? release.categories : [];
  if (categories.length === 0) return true;
  return categories.some((category) => {
    const id = Number(category);
    return (
      Number.isFinite(id) &&
      id >= AUDIO_CATEGORY_MIN &&
      id <= AUDIO_CATEGORY_MAX &&
      id !== AUDIO_VIDEO_CATEGORY
    );
  });
}

// Resolution alone can be a title word, and a codec alone can be a scene
// group name. Together they describe a video release unless an audio format
// is named too.
function hasVideoOnlyTitle(title: string) {
  const text = splitGluedSourceCodec(titleWords(title).join(" "));
  return (
    !AUDIO_FORMAT_MARKER.test(text) &&
    VIDEO_RESOLUTION_MARKER.test(text) &&
    VIDEO_CODEC_OR_SOURCE_MARKER.test(text)
  );
}

function hasConflictingYear(title: string, expectedYear: string | null) {
  const expected = getYear(expectedYear);
  if (!expected) return false;
  const years = [...String(title || "").matchAll(/\b(19\d{2}|20\d{2})\b/g)].map(
    (match) => match[1],
  );
  return years.length > 0 && !years.includes(expected);
}

function scoreFormat(title: string) {
  const text = splitGluedSourceCodec(normalizeText(title));
  if (/\bflac\b|\blossless\b|\b24bit\b|\b24 bit\b/.test(text)) {
    return 12;
  }
  if (/\bmp3\b|\b320\b|\bscene\b/.test(text)) return 7;
  return 0;
}

function scoreNoise(title: string) {
  const text = normalizeText(title);
  let penalty = 0;
  if (/\bdiscography\b|\bcomplete\b|\bcollection\b|\bbox set\b/.test(text)) {
    penalty -= 30;
  }
  if (/\bvideo\b|\bdvd\b|\bbluray\b|\bblu ray\b/.test(text)) {
    penalty -= 35;
  }
  if (/\bkaraoke\b|\binstrumental\b/.test(text)) {
    penalty -= 25;
  }
  return penalty;
}

function scoreSingleTrackReleaseSize(sizeMb: number) {
  if (sizeMb >= 3 && sizeMb <= 250) return 8;
  if (sizeMb > 250 && sizeMb <= 700) return -8;
  return -18;
}

function scoreReleaseSize(
  release: UsenetRelease,
  context: UsenetSearchContext,
  options: UsenetRankOptions,
) {
  const size = Number(release.size || 0);
  if (!size) return 0;
  const sizeMb = size / (1024 * 1024);
  const maxReleaseSizeMb = Math.max(
    50,
    Number(options.maxReleaseSizeMb || DEFAULT_MAX_RELEASE_SIZE_MB),
  );
  if (sizeMb > maxReleaseSizeMb) return -80;
  if (context.albumTrackCount && context.albumTrackCount > 1) {
    return sizeMb >= 40 ? 8 : -8;
  }
  return scoreSingleTrackReleaseSize(sizeMb);
}

function readComparableAlbumName(context: UsenetSearchContext) {
  return String(context.albumName || "")
    .replace(/\s+(?:-|–|—)\s+(?:single|ep|album)\s*$/i, "")
    .replace(/\s+[[(](?:single|ep|album)[)\]]\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function releaseKey(release: UsenetRelease) {
  return [release.guid, release.downloadUrl, release.indexerId, normalizeTitle(release.title)]
    .map((entry) =>
      String(entry || "")
        .trim()
        .toLowerCase(),
    )
    .join("\0");
}

const SCENE_GROUP_AFTER_YEAR = /(-(?:19|20)\d{2})-[^\s-]+$/u;

const CONTRACTION = /[\p{L}\p{M}\p{N}]+(?:['`´‘’][\p{L}\p{M}\p{N}]+)+/gu;
const RELEASE_WORD = /[\p{L}\p{M}\p{N}]+(?:['`´‘’][\p{L}\p{M}\p{N}]+)*/gu;
const NO_REQUESTED_VARIANTS = prepareVariantRequest(null);

// Expand "isnt" to "isn t" only when one side actually spells it "isn't".
// Keep edition labels whole: an artist called A'Coustic cannot hide "(Acoustic)".
function matchContractions(contractions: string[]) {
  const spellings = new Map<string, string>();
  for (const word of contractions) {
    const parts = word.split(/[^\p{L}\p{M}\p{N}]+/u);
    const joined = parts.join("");
    const edition =
      labelContradictions(joined, NO_REQUESTED_VARIANTS).length > 0 ||
      otherProductMarker(joined, [], { album: true });
    spellings.set(joined, edition ? joined : parts.join(" "));
  }
  return (text: string) =>
    text.replace(RELEASE_WORD, (word) => {
      const key = stripSearchApostrophes(foldDiacritics(word).toLowerCase());
      return spellings.get(key) ?? word;
    });
}

const GERMAN_UMLAUTS: Record<string, string> = {
  ä: "ae",
  ö: "oe",
  ü: "ue",
  Ä: "Ae",
  Ö: "Oe",
  Ü: "Ue",
};

// Only German writes "ü" as "ue", so this is a second spelling to try, never a fold.
function spellOutUmlauts(value: string) {
  return value.normalize("NFC").replace(/[äöüÄÖÜ]/gu, (letter) => GERMAN_UMLAUTS[letter] ?? letter);
}

function matchSpelledOutUmlauts(names: string) {
  const spellingKey = (word: string) => stripSearchApostrophes(foldDiacritics(word).toLowerCase());
  const requested = new Map<string, string>();
  for (const word of names.normalize("NFC").match(RELEASE_WORD) ?? []) {
    for (const part of [word, ...word.split(/['`´‘’]/u)]) {
      const spelled = spellOutUmlauts(part);
      if (spelled !== part) requested.set(spellingKey(spelled), part);
    }
  }
  if (requested.size === 0) return null;
  return (title: string) =>
    title.replace(RELEASE_WORD, (word) => requested.get(spellingKey(word)) ?? word);
}

function titleWords(value: string) {
  return foldDiacritics(String(value || ""))
    .toLowerCase()
    .replace(/&/gu, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

// True when the phrase's words appear in a row in the release title. A
// release title adds the year, format, and group around the artist and
// album, so the whole-title similarity used before rejected short albums:
// "Lemonade" in "Beyonce feat. Kendrick Lamar - Lemonade (2016) MP3".
function phraseSpans(words: string[], phrase: string) {
  const target = titleWords(phrase);
  const spans: PhraseSpan[] = [];
  if (target.length === 0) return spans;
  for (let start = 0; start + target.length <= words.length; start += 1) {
    if (target.every((word, offset) => words[start + offset] === word)) {
      spans.push([start, start + target.length]);
    }
  }
  return spans;
}

function containsPhrase(words: string[], phrase: string) {
  return phraseSpans(words, phrase).length > 0;
}

// A self-titled album only counts when its title appears apart from the
// artist's name: "A New Found Glory - From The Screen To Your Stereo" names
// the artist once and is a different album. "Queen II" still names both.
function containsAlbumApartFromArtist(words: string[], album: string, artists: string[]) {
  const artistSpans = artists.flatMap((name) => phraseSpans(words, name));
  const apart = ([start, end]: PhraseSpan, [artistStart, artistEnd]: PhraseSpan) =>
    artistEnd <= start || end <= artistStart;
  const inside = ([start, end]: PhraseSpan, [artistStart, artistEnd]: PhraseSpan) =>
    start <= artistStart && artistEnd <= end && artistEnd - artistStart < end - start;
  return phraseSpans(words, album).some(
    (span) =>
      artistSpans.some((artistSpan) => apart(span, artistSpan)) ||
      artistSpans.every((artistSpan) => apart(span, artistSpan) || inside(span, artistSpan)),
  );
}

function withoutCredits(title: string) {
  return withoutFeaturedArtists(String(title || "").replace(/\s*[[(][^\])]*[\])]/gu, " "));
}

function readReleaseRequest(context: UsenetSearchContext, normalize = (value: string) => value) {
  const compilation = context.compilation === true || isVariousArtistsCredit(context.artistName);
  const artists = (
    compilation ? creditedArtists(context) : [context.artistName, ...(context.artistAliases || [])]
  )
    .map((name) => normalize(String(name || "").trim()))
    .filter(Boolean)
    .flatMap((name) => [name, name.replace(/^the\s+/iu, "")]);
  const albumName = normalize(readComparableAlbumName(context));
  const trackName = normalize(String(context.trackName || "").trim());
  const versionRequest = { albumName, artists, secondaryTypes: context.secondaryTypes };
  return {
    albumVersions: prepareVariantRequest({
      ...versionRequest,
      releaseTracks: context.releaseTracks,
    }),
    trackVersions: prepareVariantRequest({ ...versionRequest, trackName }),
    compilation,
    artists,
    albumName,
    albums: [albumName, coreAlbumTitle(albumName)].filter(Boolean),
    trackName,
    tracks: [trackName, withoutCredits(trackName)].filter(Boolean),
  };
}

function matchReleaseTitle(title: string, request: ReturnType<typeof readReleaseRequest>) {
  const words = titleWords(title.replace(SCENE_GROUP_AFTER_YEAR, "$1"));

  // Identity gate: the artist (any artist for a compilation) and the album
  // or track title appear in the release title.
  const hasAlbum = request.albums.some((album) =>
    containsAlbumApartFromArtist(words, album, request.compilation ? [] : request.artists),
  );
  const hasArtist =
    (request.compilation && hasAlbum) ||
    request.artists.some((name) => containsPhrase(words, name));
  const hasTrack = request.tracks.some((track) => containsPhrase(words, track));
  // A release must be the requested version: a remix or radio edit of the
  // track is not downloaded for the original, nor an acoustic album for the
  // album. Every version word in the title counts, however it is noted,
  // unless the request names it; an album is not asked for its tracks'.
  const otherVersion =
    labelContradictions(title, hasAlbum ? request.albumVersions : request.trackVersions).length >
      0 ||
    (hasTrack && !checkVariantCompatibility(null, { title }, request.trackVersions).compatible);
  const otherProduct = otherProductMarker(
    title,
    [request.albumName, request.trackName, ...request.artists],
    { album: hasAlbum },
  );
  const admissible = hasArtist && (hasAlbum || hasTrack) && !otherVersion && !otherProduct;
  return { hasAlbum, hasArtist, hasTrack, admissible };
}

type ReleaseRequestShape = ReturnType<typeof readReleaseRequest>;

function matchReleaseWithContractions(params: {
  unspelled: string;
  context: UsenetSearchContext;
  requestContractions: string[];
  unspell: ReturnType<typeof matchSpelledOutUmlauts>;
  comparisons: Map<string, (title: string) => ReturnType<typeof matchReleaseTitle>>;
}) {
  const { unspelled, context, requestContractions, unspell, comparisons } = params;
  const contractions =
    unspelled.match(CONTRACTION)?.map((word) => foldDiacritics(word).toLowerCase()) ?? [];
  if (!contractions.length && !requestContractions.length) return null;
  const key = contractions.join(" ");
  let comparison = comparisons.get(key);
  if (!comparison) {
    const normalize = matchContractions([...requestContractions, ...contractions]);
    const normalizedRequest = readReleaseRequest(
      context,
      unspell ? (value) => normalize(unspell(value)) : normalize,
    );
    comparison = (value) => matchReleaseTitle(normalize(value), normalizedRequest);
    comparisons.set(key, comparison);
  }
  const alternative = comparison(unspelled);
  return alternative.admissible ? alternative : null;
}

function matchUsenetTitleAgainstRequest(params: {
  title: string;
  context: UsenetSearchContext;
  request: ReleaseRequestShape;
  unspelledRequest: ReleaseRequestShape;
  unspell: ReturnType<typeof matchSpelledOutUmlauts>;
  requestContractions: string[];
  comparisons: Map<string, (title: string) => ReturnType<typeof matchReleaseTitle>>;
}) {
  const { title, context, request, unspelledRequest, unspell, requestContractions, comparisons } =
    params;
  const unspelled = unspell?.(title) ?? title;
  let matched = matchReleaseTitle(title, request);
  if (unspelled !== title && (!matched.admissible || !matched.hasAlbum)) {
    const alternative = matchReleaseTitle(unspelled, unspelledRequest);
    if (alternative.admissible) matched = alternative;
  }
  if (!matched.admissible || !matched.hasAlbum) {
    const alternative = matchReleaseWithContractions({
      unspelled,
      context,
      requestContractions,
      unspell,
      comparisons,
    });
    if (alternative) matched = alternative;
  }
  return matched;
}

function buildInadmissibleUsenetCandidate<Release extends UsenetRelease>(
  raw: {
    release: Release;
    file: string;
    size: number;
    downloadUrl: string | undefined;
    indexerId: number | string | null | undefined;
    indexer: string | null | undefined;
    guid: string | null | undefined;
  },
  matched: ReturnType<typeof matchReleaseTitle>,
) {
  return {
    raw,
    score: 0,
    resolvedAlbumName: null as string | null,
    releaseAdmissible: false,
    scores: {
      artist: matched.hasArtist ? 100 : 0,
      track: matched.hasTrack ? 100 : 0,
      album: matched.hasAlbum ? 100 : 0,
      year: 0,
      format: 0,
      size: 0,
    },
  };
}

function scoreUsenetCandidate<Release extends UsenetRelease>(params: {
  release: Release;
  title: string;
  matched: ReturnType<typeof matchReleaseTitle>;
  request: ReleaseRequestShape;
  context: UsenetSearchContext;
  options: UsenetRankOptions;
  expectedYear: string | null;
}) {
  const { release, title, matched, request, context, options, expectedYear } = params;
  const raw = {
    release,
    file: title,
    size: Number(release.size || 0),
    downloadUrl: release.downloadUrl,
    indexerId: release.indexerId,
    indexer: release.indexer,
    guid: release.guid,
  };
  const admissible = hasAudioCategory(release) && !hasVideoOnlyTitle(title) && matched.admissible;
  if (!admissible) return buildInadmissibleUsenetCandidate(raw, matched);
  const yearScore = expectedYear && normalizeText(title).includes(expectedYear) ? 5 : 0;
  const formatScore = scoreFormat(title);
  const sizeScore = scoreReleaseSize(release, context, options);
  const noiseScore = scoreNoise(title);
  const yearPenalty = hasConflictingYear(title, expectedYear) ? -50 : 0;
  return {
    raw,
    score: yearScore + formatScore + sizeScore + noiseScore + yearPenalty,
    resolvedAlbumName: matched.hasAlbum ? request.albumName : null,
    releaseAdmissible: true,
    scores: {
      artist: 100,
      track: matched.hasTrack ? 100 : 0,
      album: matched.hasAlbum ? 100 : 0,
      year: yearScore,
      format: formatScore,
      size: sizeScore,
    },
  };
}

export function rankUsenetReleases<Release extends UsenetRelease>(
  releases: Release[],
  context: UsenetSearchContext,
  options: UsenetRankOptions = {},
) {
  const request = readReleaseRequest(context);
  const names = [...request.artists, request.albumName, request.trackName].join(" ");
  const requestContractions = foldDiacritics(names).toLowerCase().match(CONTRACTION) ?? [];
  const comparisons = new Map<string, (title: string) => ReturnType<typeof matchReleaseTitle>>();
  const unspell = matchSpelledOutUmlauts(names);
  const unspelledRequest = unspell ? readReleaseRequest(context, unspell) : request;
  const expectedYear = getYear(context.releaseYear);
  const protocol = options.protocol ?? "usenet";
  const seen = new Set<string>();
  const ranked = [];
  for (const release of Array.isArray(releases) ? releases : []) {
    if (!release.downloadUrl || !release.title) continue;
    if (String(release.protocol || "").toLowerCase() !== protocol) continue;
    const key = releaseKey(release);
    if (seen.has(key)) continue;
    seen.add(key);
    const title = release.title;
    const matched = matchUsenetTitleAgainstRequest({
      title,
      context,
      request,
      unspelledRequest,
      unspell,
      requestContractions,
      comparisons,
    });
    ranked.push(
      scoreUsenetCandidate({ release, title, matched, request, context, options, expectedYear }),
    );
  }
  return ranked.sort((left, right) => {
    if (left.releaseAdmissible !== right.releaseAdmissible) {
      return left.releaseAdmissible ? -1 : 1;
    }
    // The requested album holds the track at its place on the release, so
    // it comes before a single or another release with the track.
    if (Boolean(left.resolvedAlbumName) !== Boolean(right.resolvedAlbumName)) {
      return left.resolvedAlbumName ? -1 : 1;
    }
    if (right.score !== left.score) return right.score - left.score;
    return String(left.raw.file).localeCompare(String(right.raw.file));
  });
}

function appendUniqueIndexerUsenetCandidates(
  list: ReturnType<typeof rankUsenetReleases>,
  max: number,
  selected: ReturnType<typeof rankUsenetReleases>,
  seenKeys: Set<string>,
) {
  const seenIndexers = new Set<string>();
  for (const candidate of list) {
    if (selected.length >= max) break;
    if (!candidate.releaseAdmissible) continue;
    const key = releaseKey(candidate.raw.release);
    const indexerId = String(candidate.raw.indexerId || "");
    if (seenKeys.has(key) || (indexerId && seenIndexers.has(indexerId))) continue;
    seenKeys.add(key);
    if (indexerId) seenIndexers.add(indexerId);
    selected.push(candidate);
  }
}

export function selectRankedUsenetCandidates(
  ranked: ReturnType<typeof rankUsenetReleases>,
  limit = 5,
) {
  const list = Array.isArray(ranked) ? ranked : [];
  const max = Math.max(1, Math.floor(Number(limit) || 5));
  const selected: ReturnType<typeof rankUsenetReleases> = [];
  const seenKeys = new Set<string>();
  appendUniqueIndexerUsenetCandidates(list, max, selected, seenKeys);
  for (const candidate of list) {
    if (selected.length >= max) break;
    const key = releaseKey(candidate.raw.release);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    selected.push(candidate);
  }
  return selected;
}

const PROWLARR_MUSIC_QUERY = /^\{artist:/iu;

// Lidarr's query title: no leading "The", no accents, and each run of
// characters other than letters, digits, marks, and apostrophes becomes a
// space. "AC/DC Back in Black" found 2 releases on a test indexer set; "AC DC
// Back in Black" found 75. Marks stay because they are part of a word: the
// vowel signs of Devanagari turned "हनुमान" into "हन म न" and found nothing.
export function newznabQueryText(value: string | null | undefined) {
  const text = foldDiacritics(String(value || ""))
    .replace(/[\u0060\u00B4\u2018\u2019]/gu, "'")
    .replace(/[^\p{L}\p{N}\p{M}']+/gu, " ")
    .replace(/^the\s+/iu, "")
    .replace(/\s+/g, " ")
    .trim();
  return text || String(value || "").trim();
}

// Lidarr's plan: a Newznab music search when an indexer supports it, then
// one "Artist Album" text search. A track also tries "Artist Title" for a
// single. A compilation is listed as "VA" or by its title alone.
// A compilation track's job names the track's own artist as an alias.
function creditedArtists(context: UsenetSearchContext) {
  return (context.artistAliases || [])
    .map((name) => String(name || "").trim())
    .filter((name) => name && !isVariousArtistsCredit(name));
}

type UsenetQueryOptions = { musicSearch?: boolean; albumGrab?: boolean };

export function buildUsenetSearchQueries(
  context: UsenetSearchContext,
  options: UsenetQueryOptions = {},
) {
  const spelledOut = {
    ...context,
    artistName: spellOutUmlauts(String(context.artistName || "")),
    artistAliases: (context.artistAliases || []).map((name) => spellOutUmlauts(String(name || ""))),
    albumName: spellOutUmlauts(String(context.albumName || "")),
    trackName: spellOutUmlauts(String(context.trackName || "")),
  };
  return [...new Set([...searchQueries(context, options), ...searchQueries(spelledOut, options)])];
}

function resolveUsenetQueryTerms(context: UsenetSearchContext, albumGrab: boolean) {
  const compilation = context.compilation === true || isVariousArtistsCredit(context.artistName);
  const artist = compilation ? "VA" : newznabQueryText(context.artistName);
  const trackArtist = compilation ? newznabQueryText(creditedArtists(context)[0]) : artist;
  const album = context.albumName ? newznabQueryText(coreAlbumTitle(context.albumName)) : "";
  const track = albumGrab ? "" : newznabQueryText(context.trackName);
  const year =
    album && artist.toLowerCase() === album.toLowerCase() ? getYear(context.releaseYear) : null;
  return { compilation, artist, trackArtist, album, track, year };
}

function formatProwlarrMusicQuery(artist: string, album: string, year: string | null) {
  return `{artist:${artist}}{album:${album}}${year ? `{year:${year}}` : ""}`;
}

function searchQueries(
  context: UsenetSearchContext,
  { musicSearch = false, albumGrab = false }: UsenetQueryOptions,
) {
  const { compilation, artist, trackArtist, album, track, year } = resolveUsenetQueryTerms(
    context,
    albumGrab,
  );
  const join = (...parts: (string | null)[]) => parts.filter(Boolean).join(" ");
  const queries: string[] = [];
  if (artist && album) {
    if (musicSearch && !compilation) queries.push(formatProwlarrMusicQuery(artist, album, year));
    queries.push(join(artist, album, year));
  }
  if (compilation && album) queries.push(album);
  if (trackArtist && track) queries.push(join(trackArtist, track));
  return queries;
}

export function isProwlarrMusicQuery(query: string) {
  return PROWLARR_MUSIC_QUERY.test(String(query || ""));
}

export function isAudioFile(filePath: string) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  return [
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
  ].includes(ext);
}
