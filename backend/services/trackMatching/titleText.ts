const EDITION_WORDS =
  /\b(?:deluxe|edition|remaster(?:ed)?|expanded|anniversary|bonus|special|collector'?s|version|explicit|clean|reissue|mono|stereo)\b/iu;
const SOUNDTRACK_WORDS =
  /\b(?:soundtrack|ost|score|cast recording|music from (?:and inspired by )?the (?:motion picture|film|series|movie))\b/iu;

function plainWords(value: string | null | undefined) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const ANY_LETTER = /\p{L}/u;
const LATIN_LETTER = /\p{Script=Latin}/u;
const NON_LATIN_LETTER = /(?!\p{Script=Latin})\p{L}/u;
const DUAL_SCRIPT_SEPARATOR = /(?:\s+[/:|]\s+|\s{2,})/u;
const PAREN_RENDITION = /^(.+?)\s*\(([^()[\]]+)\)$/u;
const SQUARE_RENDITION = /^(.+?)\s*\[([^()[\]]+)\]$/u;
const STRUCTURAL_QUALIFIER =
  /^(?:part|pt\.?|vol\.?|volume|no\.?|op\.?|act|chapter|disc|cd|side|track)\b/iu;

export function hasNonLatinLetter(value: string | null | undefined) {
  return NON_LATIN_LETTER.test(String(value || ""));
}

// Names in different scripts, such as "Кино" and "Kino", cannot be compared,
// so neither contradicts the other.
export function inOtherScript(left: string | null | undefined, right: string | null | undefined) {
  const a = String(left || "");
  const b = String(right || "");
  if (!ANY_LETTER.test(a) || !ANY_LETTER.test(b)) return false;
  return hasNonLatinLetter(a) !== hasNonLatinLetter(b);
}

export function isMixedScript(value: string | null | undefined) {
  const text = String(value || "");
  return LATIN_LETTER.test(text) && NON_LATIN_LETTER.test(text);
}

function pureScript(value: string) {
  const latin = LATIN_LETTER.test(value);
  const nonLatin = NON_LATIN_LETTER.test(value);
  if (latin === nonLatin) return null;
  return latin ? "latin" : "non-latin";
}

function isOppositePureScripts(left: string, right: string) {
  const a = pureScript(left);
  const b = pureScript(right);
  return a !== null && b !== null && a !== b;
}

export function dualScriptRenditions(value: string | null | undefined): string[] {
  const text = String(value || "").trim();
  const bracket = PAREN_RENDITION.exec(text) ?? SQUARE_RENDITION.exec(text);
  if (bracket) {
    const [, rawOuter = "", rawInner = ""] = bracket;
    const outer = rawOuter.trim();
    const inner = rawInner.trim();
    if (!STRUCTURAL_QUALIFIER.test(inner) && isOppositePureScripts(outer, inner)) {
      return [outer, inner];
    }
  }
  const parts = text
    .split(DUAL_SCRIPT_SEPARATOR)
    .map((part) => part.trim())
    .filter(Boolean);
  const [first = "", second = ""] = parts;
  if (parts.length === 2 && isOppositePureScripts(first, second)) {
    return [first, second];
  }
  return [];
}

// MusicBrainz titles the gap and pregap tracks of a release "[silence]".
export const isSilenceTrack = (title: unknown) => /^\s*\[silence\]\s*$/iu.test(String(title ?? ""));

// MusicBrainz titles a track nobody has named yet "[unknown]", which no
// download source can search for.
export { isUnknownTitle } from "../../../lib/trackMatching.ts";

const FEATURED_ARTISTS = /\s(?:feat\.?|ft\.?|featuring)\s[\s\S]+/iu;

export function withoutFeaturedArtists(value: string | null | undefined) {
  return String(value || "")
    .replace(FEATURED_ARTISTS, "")
    .trim();
}

const ROMAN_NUMERALS = ["ii", "iii", "iv", "v", "vi", "vii", "viii", "ix"];

// MusicBrainz lists "Frozen II" where stores sell "Frozen 2". A numeral that
// opens a title is as often a name, so only a later one counts.
export const withArabicNumerals = (title: string) =>
  title.replace(/(?<=[\p{L}\p{N}]\s+)(?:iii?|iv|vi{0,3}|ix)(?![\p{L}\p{N}])/giu, (numeral) =>
    String(ROMAN_NUMERALS.indexOf(numeral.toLowerCase()) + 2),
  );

// The title that release names keep: "Album (Deluxe Edition)", "Album -
// Single", and "Film: Awesome Mix, Vol. 1: Original Motion Picture
// Soundtrack" lose the edition and soundtrack wording; "Album (Part 2)" does
// not.
export function coreAlbumTitle(value: string | null | undefined) {
  let text = String(value || "").trim();
  while (text) {
    const next = text
      .replace(/\s*[[(]([^\])]*)[\])]/gu, (segment: string, inner: string) =>
        EDITION_WORDS.test(inner) || SOUNDTRACK_WORDS.test(inner) ? " " : segment,
      )
      .replace(/\s+(?:-|–|—)\s+(?:single|ep|album)\s*$/iu, "")
      .replace(/\s+[[(](?:single|ep|album)[)\]]\s*$/iu, "")
      .replace(/(?:\s*:\s+|\s+(?:-|–|—)\s+)([^:–—-]+)$/u, (segment: string, tail: string) =>
        EDITION_WORDS.test(tail) || SOUNDTRACK_WORDS.test(tail) ? "" : segment,
      )
      .replace(/\s+/g, " ")
      .trim();
    if (next === text) break;
    text = next;
  }
  const segments = text.split(/\s*:\s+|\s+(?:-|–|—)\s+/u);
  const kept = segments.filter(
    (segment, index) =>
      index === 0 || !(EDITION_WORDS.test(segment) || SOUNDTRACK_WORDS.test(segment)),
  );
  const core = kept.join(" ").replace(/\s+/g, " ").trim();
  return core || String(value || "").trim();
}

export function normalizeAlbumKey(value: unknown) {
  const raw = String(value || "").trim();
  return raw
    ? coreAlbumTitle(raw)
        .toLowerCase()
        .replace(/&/g, " and ")
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .replace(/\s+/g, " ")
        .trim()
    : "";
}

const REMASTER_WORD = /^re-?master(?:ed)?$/u;
const REMASTER_LABEL_WORD =
  /^(?:re-?master(?:ed)?|digital(?:ly)?|version|edition|deluxe|anniversary|\d{4}|\d+(?:st|nd|rd|th))$/u;

// "Song (Remastered 2012)" and "Song - 2011 Remaster" are the song itself; a
// live, demo, or remixed version is not.
export function withoutRemasterLabel(value: string | null | undefined) {
  const title = String(value || "").trim();
  const match =
    title.match(/^(.+?)\s*[([]([^)\]]*)[)\]]$/u) || title.match(/^(.+)\s(?:-|–|—)\s+(.+)$/u);
  if (!match) return title;
  const words = (match[2] ?? "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}-]+/u)
    .filter(Boolean);
  return words.some((word) => REMASTER_WORD.test(word)) &&
    words.every((word) => REMASTER_LABEL_WORD.test(word))
    ? (match[1] ?? "").trim()
    : title;
}

const NUMBER_WORDS = [
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
];
const DISC_FOLDER = new RegExp(
  `^[([]?\\s*(?:cd|disc|disk|lp)\\s*[-_.#]?\\s*(\\d{1,2}|${NUMBER_WORDS.join("|")})(?:\\s*of\\s*\\d+)?(?![\\p{L}\\p{N}])`,
  "iu",
);

const words = (value: string | null | undefined) => plainWords(value).split(" ").filter(Boolean);

// Where a run of words spells the name, spaced or not: "LP 4" spells "LP4".
// Returns the index after the run, or -1.
function spelledAt(labelWords: string[], nameWords: string[], start: number) {
  const name = nameWords.join("");
  let spelled = "";
  for (let end = start; end < labelWords.length && spelled.length < name.length; end += 1) {
    spelled += labelWords[end];
    if (spelled === name) return end + 1;
  }
  return -1;
}

// True when the label holds the name as whole words, spaced or not.
export function labelSpells(label: string | null | undefined, name: string | null | undefined) {
  const nameWords = words(name);
  const labelWords = words(label);
  return (
    nameWords.length > 0 &&
    labelWords.some((_, start) => spelledAt(labelWords, nameWords, start) >= 0)
  );
}

// "LP4 (2010) [Japan]", "LP 4", and "LP1 - Deluxe Edition" name the albums
// LP4 and LP1: the title, then only notes in brackets, years, or formats.
function namesAlbum(folder: string, album: string) {
  const title = words(coreAlbumTitle(album));
  const name = words(coreAlbumTitle(String(folder).replace(/[[({][^\])}]*[\])}]/gu, " ")));
  const end = title.length ? spelledAt(name, title, 0) : -1;
  return end >= 0 && name.slice(end).every(isReleaseNoiseWord);
}

// "CD2", "Disc Two", "LP 2", "CD1 [FLAC]", and "Disc 1 - Dawn to Dusk" hold
// one disc of the release folder above them, unless the folder is named for
// the album, as Ratatat's "LP4" is.
export function discFolderNumber(
  name: string | null | undefined,
  { album = null }: { album?: string | null } = {},
) {
  const text = String(name || "").trim();
  const match = DISC_FOLDER.exec(text);
  if (!match || (album && namesAlbum(text, album))) return null;
  const label = (match[1] ?? "").toLowerCase();
  const disc = NUMBER_WORDS.includes(label) ? NUMBER_WORDS.indexOf(label) + 1 : Number(label);
  return disc > 0 ? disc : null;
}

const RELEASE_NOISE_WORD = new RegExp(
  `^(?:\\d+|\\d+(?:bit|khz|kbps|cd)|cd\\d*|disc\\d*|disk\\d*|lp|ep|${NUMBER_WORDS.join("|")}|flac|mp3|aac|alac|wav|ogg|opus|m4a|ape|wma|vbr|cbr|v0|v2|web|webrip|cdrip|vinyl|lossless|hi|res|hires|va)$`,
  "u",
);

// Years, disc labels, and formats around a release name: "2009 Live",
// "CD 2 - Live", "Live [FLAC]".
export function isReleaseNoiseWord(word: string) {
  return RELEASE_NOISE_WORD.test(word);
}

const OTHER_PRODUCTS = ["discography", ["box set", "boxset"], "bootleg", "tribute"];
const OTHER_ALBUMS = [
  "anthology",
  "greatest hits",
  "best of",
  "complete albums",
  "complete studio albums",
  "complete recordings",
  "complete works",
];

// A release named a discography, box set, bootleg, or tribute, or for an
// album a hits or complete-works collection, is a different product from the
// one requested, unless the request names it too. A version, such as a live
// or karaoke release, is the variant policy's to judge.
export function otherProductMarker(
  name: string | null | undefined,
  requested: (string | null | undefined)[],
  { album = false }: { album?: boolean } = {},
) {
  const label = ` ${plainWords(name)} `;
  const wanted = ` ${requested.map(plainWords).join(" ")} `;
  const named = (text: string, marker: string) => text.includes(` ${marker} `);
  for (const entry of [...OTHER_PRODUCTS, ...(album ? OTHER_ALBUMS : [])]) {
    const family = [entry].flat();
    const marker = family.find((word) => named(label, word));
    if (marker && !family.some((word) => named(wanted, word))) return marker;
  }
  return null;
}

export function isDifferentSeriesInstallment(
  left: string | null | undefined,
  right: string | null | undefined,
) {
  const leftWords = plainWords(coreAlbumTitle(left));
  const rightWords = plainWords(coreAlbumTitle(right));
  if (!leftWords || !rightWords || leftWords === rightWords) return false;
  const leftNumbers = leftWords.match(/\d+/g);
  const rightNumbers = rightWords.match(/\d+/g);
  if (!leftNumbers || !rightNumbers) return false;
  const stripZeros = (num: string) => num.replace(/^0+(?=\d)/, "");
  return (
    leftWords.replace(/\d+/g, "#") === rightWords.replace(/\d+/g, "#") &&
    leftNumbers.map(stripZeros).join(",") !== rightNumbers.map(stripZeros).join(",")
  );
}
