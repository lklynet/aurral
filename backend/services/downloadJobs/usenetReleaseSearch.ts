// Usenet release-candidate scoring.
//
// Usenet results are releases, not individual tracks, so pre-download
// ranking stays release-oriented (title identity gate plus format/size/noise
// tie-breakers). Post-download identity is validated by the shared
// trackMatching engine: downloaded files are assigned to expected tracks
// with native one-to-one assignment and validated per file.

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
  getCoreTitle,
  labelContradictions,
  prepareVariantRequest,
  type ReleaseTrack,
} from "../trackMatching/semanticPolicy.ts";
import { splitGluedSourceCodec } from "../qualityProfileModel.ts";
import { stripSearchApostrophes } from "../usenetClientCommon.ts";
import { isSoulseekAudioFile, pickDiverse, stripReleaseTypeSuffix } from "./trackSearchQueries.ts";

const AUDIO_CATEGORY_MIN = 3000;
const AUDIO_CATEGORY_MAX = 3999;
const AUDIO_VIDEO_CATEGORY = 3020;
const DEFAULT_MAX_RELEASE_SIZE_MB = 2500;
// An archive can hide some overhead, so stay below the 128 kbps audio floor.
const MIN_PLAUSIBLE_MP3_KBPS = 112;
const AUDIO_FORMAT_MARKER = /\b(?:flac|mp3|aac|m4a|ogg|wav|opus|alac|ape|wma|lossless)\b/u;
const VIDEO_RESOLUTION_MARKER = /\b(?:720|1080|2160)p\b/u;
const VIDEO_CODEC_OR_SOURCE_MARKER =
  /\b(?:av1|vp9|x264|x265|h264|h265|hevc|hdtv|web dl|webdl|webrip)\b/u;

export interface UsenetRelease {
  guid?: string | null;
  title?: string;
  size?: number;
  files?: number | null;
  downloadUrl?: string;
  indexerId?: number | null;
  indexer?: string | null;
  protocol?: string;
  categories?: number[];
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

// Raw posts list every file of a release on its own. A checksum, repair,
// picture, or single archive part never completes as music. An indexer that
// groups the files can name the whole release after one of them.
const LONE_HELPER_FILE =
  /(?:\.(?:sfv|nfo|par2|jpe?g|png|m3u8?|part\d+\.rar)|\.vol\d+\+\d+)(?:["'_\s]|yenc|[([]\d+[/_]\d+[)\]])*$/iu;

const isLoneHelperFile = (release: UsenetRelease, title: string) =>
  (release.files ?? 1) <= 1 && LONE_HELPER_FILE.test(title);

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
    .filter(Boolean)
    .map((word) => (word === "volume" ? "vol" : word));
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

// In "Sabrina Starke - Lean On Me The Songs Of Bill Withers", the name after
// "songs of" is the songwriter. The prefix still names the actual performer.
function containsPerformer(words: string[], name: string) {
  return phraseSpans(words, name).some(([start]) => {
    const creditStart = words[start - 1] === "the" ? start - 1 : start;
    return words[creditStart - 2] !== "songs" || words[creditStart - 1] !== "of";
  });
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

function withoutEpSuffix(title: string) {
  return title.replace(/\s+e\.?p\.?$/iu, "").trim();
}

function readReleaseRequest(context: UsenetSearchContext, normalize = (value: string) => value) {
  const compilation = context.compilation === true || isVariousArtistsCredit(context.artistName);
  const artists = (
    compilation
      ? creditedArtists(context)
      : [
          context.artistName,
          withoutFeaturedArtists(context.artistName),
          ...(context.artistAliases || []),
        ]
  )
    .map((name) => normalize(String(name || "").trim()))
    .filter(Boolean)
    .flatMap((name) => [name, name.replace(/^the\s+/iu, "")]);
  const albumName = normalize(stripReleaseTypeSuffix(context.albumName));
  const coreAlbum = coreAlbumTitle(albumName);
  const trackName = normalize(String(context.trackName || "").trim());
  // Dutch scene posts can spell an artist's ampersand as "en".
  const albumArtistAliases = artists
    .filter((name) => /\s+&\s+/u.test(name))
    .map((name) => name.replace(/\s+&\s+/gu, " en "));
  const versionRequest = { albumName, artists, secondaryTypes: context.secondaryTypes };
  return {
    albumVersions: prepareVariantRequest({
      ...versionRequest,
      releaseTracks: context.releaseTracks,
    }),
    trackVersions: prepareVariantRequest({ ...versionRequest, trackName }),
    compilation,
    artists,
    albumArtistAliases,
    albumName,
    albums: [albumName, coreAlbum, withoutEpSuffix(coreAlbum)].filter(Boolean),
    trackName,
    tracks: [trackName, withoutCredits(trackName)].filter(Boolean),
  };
}

function matchReleaseTitle(title: string, request: ReturnType<typeof readReleaseRequest>) {
  const words = titleWords(title.replace(SCENE_GROUP_AFTER_YEAR, "$1"));

  // Identity gate: the artist (any artist for a compilation) and the album
  // or track title appear in the release title.
  const albumArtists = [...request.artists, ...request.albumArtistAliases];
  const hasAlbum = request.albums.some((album) =>
    containsAlbumApartFromArtist(words, album, request.compilation ? [] : albumArtists),
  );
  const hasArtist =
    (request.compilation && hasAlbum) ||
    (hasAlbum ? albumArtists : request.artists).some((name) => containsPerformer(words, name));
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

type TitleMatch = ReturnType<typeof matchReleaseTitle>;

// Matches release titles against one request. A title that does not name the
// requested album is also read with German umlauts and contractions written
// the way the request writes them.
function titleMatcher(context: UsenetSearchContext) {
  const request = readReleaseRequest(context);
  const names = [...request.artists, request.albumName, request.trackName].join(" ");
  const unspell = matchSpelledOutUmlauts(names);
  const unspelledRequest = unspell ? readReleaseRequest(context, unspell) : request;
  const contractionsIn = (text: string) => foldDiacritics(text).toLowerCase().match(CONTRACTION);
  const requested = contractionsIn(names) ?? [];
  const comparisons = new Map<string, (title: string) => TitleMatch>();

  const matchWithContractions = (title: string) => {
    const contractions =
      title.match(CONTRACTION)?.map((word) => foldDiacritics(word).toLowerCase()) ?? [];
    if (contractions.length + requested.length === 0) return null;
    const key = contractions.join(" ");
    let compare = comparisons.get(key);
    if (!compare) {
      const normalize = matchContractions([...requested, ...contractions]);
      const normalized = readReleaseRequest(context, (value) =>
        normalize(unspell?.(value) ?? value),
      );
      compare = (value) => matchReleaseTitle(normalize(value), normalized);
      comparisons.set(key, compare);
    }
    return compare(title);
  };

  const match = (title: string) => {
    const unspelled = unspell?.(title) ?? title;
    const readings = [
      () => (unspelled === title ? null : matchReleaseTitle(unspelled, unspelledRequest)),
      () => matchWithContractions(unspelled),
    ];
    let matched = matchReleaseTitle(title, request);
    for (const read of readings) {
      if (matched.admissible && matched.hasAlbum) break;
      const alternative = read();
      if (alternative?.admissible) matched = alternative;
    }
    return matched;
  };
  return { request, match };
}

function scoreRelease<Release extends UsenetRelease>(
  release: Release,
  title: string,
  matched: TitleMatch,
  context: UsenetSearchContext,
  options: UsenetRankOptions,
) {
  const expectedYear = getYear(context.releaseYear);
  const admissible =
    hasAudioCategory(release) &&
    !hasVideoOnlyTitle(title) &&
    !isLoneHelperFile(release, title) &&
    matched.admissible;
  const scores = {
    artist: matched.hasArtist ? 100 : 0,
    track: matched.hasTrack ? 100 : 0,
    album: matched.hasAlbum ? 100 : 0,
    year: 0,
    format: 0,
    size: 0,
  };
  if (admissible) {
    scores.year = expectedYear && normalizeText(title).includes(expectedYear) ? 5 : 0;
    scores.format = scoreFormat(title);
    scores.size = scoreReleaseSize(release, context, options);
  }
  const penalty = scoreNoise(title) - (hasConflictingYear(title, expectedYear) ? 50 : 0);
  const score = admissible ? scores.year + scores.format + scores.size + penalty : 0;
  return { admissible, score, scores };
}

export function rankUsenetReleases<Release extends UsenetRelease>(
  releases: Release[],
  context: UsenetSearchContext,
  options: UsenetRankOptions = {},
) {
  const { request, match } = titleMatcher(context);
  const protocol = options.protocol ?? "usenet";
  const seen = new Set<string>();
  const ranked = [];
  for (const release of releases) {
    const { title, downloadUrl, indexerId, indexer, guid } = release;
    if (!downloadUrl || !title) continue;
    if (String(release.protocol || "").toLowerCase() !== protocol) continue;
    const key = releaseKey(release);
    if (seen.has(key)) continue;
    seen.add(key);
    const matched = match(title);
    const { admissible, score, scores } = scoreRelease(release, title, matched, context, options);
    const size = Number(release.size || 0);
    ranked.push({
      raw: { release, file: title, size, downloadUrl, indexerId, indexer, guid },
      score,
      resolvedAlbumName: admissible && matched.hasAlbum ? request.albumName : null,
      releaseAdmissible: admissible,
      scores,
    });
  }
  // The requested album holds the track at its place on the release, so it
  // comes before a single or another release with the track.
  return ranked.sort(
    (left, right) =>
      Number(right.releaseAdmissible) - Number(left.releaseAdmissible) ||
      Number(Boolean(right.resolvedAlbumName)) - Number(Boolean(left.resolvedAlbumName)) ||
      right.score - left.score ||
      left.raw.file.localeCompare(right.raw.file),
  );
}

export function selectRankedUsenetCandidates(
  ranked: ReturnType<typeof rankUsenetReleases>,
  limit = 5,
) {
  const keyOf = ({ raw }: (typeof ranked)[number]) => releaseKey(raw.release);
  return pickDiverse(ranked, limit, keyOf, (candidate) =>
    candidate.releaseAdmissible ? String(candidate.raw.indexerId || keyOf(candidate)) : null,
  );
}

export function isPlausibleUsenetCandidate(
  candidate: ReturnType<typeof rankUsenetReleases>[number],
  albumDurationMs: number,
) {
  const { size, title } = candidate.raw.release;
  if (!size) return true;
  if (size > DEFAULT_MAX_RELEASE_SIZE_MB * 1024 ** 2) return false;
  const isAlbumMp3 =
    candidate.resolvedAlbumName && !candidate.scores.track && /\bmp3\b/iu.test(title || "");
  return !isAlbumMp3 || !albumDurationMs || (8 * size) / albumDurationMs >= MIN_PLAUSIBLE_MP3_KBPS;
}

export function selectUsenetAlbumCandidates(
  ranked: ReturnType<typeof rankUsenetReleases>,
  limit: number,
  albumDurationMs: number,
) {
  const plausible: typeof ranked = [];
  const deferred: typeof ranked = [];
  for (const candidate of ranked) {
    (isPlausibleUsenetCandidate(candidate, albumDurationMs) ? plausible : deferred).push(candidate);
  }
  const selected = selectRankedUsenetCandidates(plausible, limit);
  if (selected.length >= limit) return selected;
  return selected.concat(selectRankedUsenetCandidates(deferred, limit - selected.length));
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

const NUMBERED_VOLUME =
  /\bvolume(?= (?:\d|[ivx]+\b|(?:one|two|three|four|five|six|seven|eight|nine|ten)\b))/giu;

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
  const queries = [...searchQueries(context, options), ...searchQueries(spelledOut, options)];
  // Tidal's search finds nothing for "Volume 2" when an album is listed as "Vol. 2".
  return [...new Set(queries.flatMap((query) => [query, query.replace(NUMBERED_VOLUME, "Vol")]))];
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

export function buildUsenetCoreTrackQuery(context: UsenetSearchContext) {
  const { trackArtist, track } = resolveUsenetQueryTerms(context, false);
  const core = newznabQueryText(getCoreTitle(context.trackName));
  if (!trackArtist || !core || core === track) return null;
  return `${trackArtist} ${core}`;
}

export function buildUsenetAliasQueries(context: UsenetSearchContext, albumGrab: boolean) {
  const { compilation, artist, track } = resolveUsenetQueryTerms(context, albumGrab);
  const album = coreAlbumTitle(context.albumName);
  const shortAlbum = withoutEpSuffix(album);
  const lead = newznabQueryText(withoutFeaturedArtists(context.artistName));
  const queries: string[] = [];
  if (shortAlbum && shortAlbum !== album && artist) {
    queries.push(`${artist} ${newznabQueryText(shortAlbum)}`);
  }
  if (track && artist && lead && lead !== artist && !compilation) {
    queries.push(`${lead} ${track}`);
  }
  return queries;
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

export const isAudioFile = isSoulseekAudioFile;
