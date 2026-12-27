import { MAX_DURATION_GAP_MS } from "../../../lib/trackMatching.ts";
import { searchKey } from "../../../lib/searchText.ts";
import {
  exactTitleText,
  keySimilarity,
  normalizeMatchText,
  titleVersions,
  withoutGuests,
} from "./nativeMatcher.ts";
import { compareVariantProfiles, extractVariants, RELEASE_MIX_VARIANTS } from "./semanticPolicy.ts";
import { inOtherScript, withoutRemasterLabel } from "./titleText.ts";

type Title = string | null | undefined;

export type Song = {
  title: Title;
  durationMs?: number | null;
  isrc?: string | null;
};

const TRAILING_WITH_CREDIT = /\s*[[(]\s*(?:feat\.?|ft\.?|featuring|with)\s+[^)\]]+[)\]]\s*$/iu;
const TRAILING_FROM_SOUNDTRACK = /\s*[[(]\s*from\s+["'“”]?.+?["'“”]?\s+soundtrack\s*[)\]]\s*$/iu;
const TRAILING_ORIGINAL_LABEL =
  /(?:\s*[[(]\s*(?:original|album|main)\s+(?:mix|version)\s*[)\]]|\s+[-–—]\s+(?:original|album|main)\s+(?:mix|version))\s*$/iu;
const BRACKETED_FEATURED_CREDIT = /\s*[[(]\s*(?:feat\.?|ft\.?|featuring)\s+[^)\]]+[)\]]/giu;
const UNBRACKETED_FEATURED_CREDIT = /\s+(?:feat\.?|ft\.?|featuring)\s+/iu;
const TRAILING_BRACKETED_LABELS = /(?:\s*[[(][^)\]]+[)\]])+\s*$/u;

// Remove only the credit, not a version label that follows it: "(feat. X) (Live)"
// still names the live recording after the credit is gone.
const withoutFeaturedCredit = (title: string) => {
  const withoutBracketedCredits = title.replace(BRACKETED_FEATURED_CREDIT, "");
  const creditMatch = UNBRACKETED_FEATURED_CREDIT.exec(withoutBracketedCredits);
  if (!creditMatch) return withoutBracketedCredits.trim();
  const afterCredit = withoutBracketedCredits.slice(creditMatch.index + creditMatch[0].length);
  const keptLabels = TRAILING_BRACKETED_LABELS.exec(afterCredit)?.[0] ?? "";
  return `${withoutBracketedCredits.slice(0, creditMatch.index)}${keptLabels}`.trim();
};

const withoutOriginalLabels = (title: string) => {
  let current = title.trim();
  for (;;) {
    const next = withoutRemasterLabel(withoutFeaturedCredit(current))
      .replace(TRAILING_WITH_CREDIT, "")
      .replace(TRAILING_FROM_SOUNDTRACK, "")
      .replace(TRAILING_ORIGINAL_LABEL, "")
      .trim();
    if (next === current) return current;
    current = next;
  }
};

// The keys a song is looked up by: its name as spelled, and its name without
// guests and labels that only say it is the original recording.
export const songTitleKeys = (title: Title) => {
  const name = String(title || "");
  const exact = searchKey(name);
  const core = searchKey(withoutOriginalLabels(name));
  return { exact, core, keys: [...new Set([exact, core].filter(Boolean))] };
};

const songWords = (title: Title) =>
  normalizeMatchText(
    String(title || "")
      .replace(/&/gu, " and ")
      .replace(/\s*[([][^)\]]*[)\]]/gu, " ")
      .split(/\s(?:-|–|—)\s|\s(?:feat\.?|ft\.?|featuring)\s/iu)[0],
  )
    .split(" ")
    .filter(Boolean);

const allWords = (title: Title) =>
  normalizeMatchText(String(title || "").replace(/&/gu, " and ")).split(" ");

const holdsWords = (outer: string[], inner: string[]) =>
  inner.length * 2 >= outer.length &&
  outer.some((_, start) => inner.every((word, offset) => outer[start + offset] === word));

const GUEST_CREDIT =
  /(?:[([]\s*(?:feat\.?|ft\.?|featuring|with)\s+([^)\]]+)[)\]]|\s(?:feat\.?|ft\.?|featuring)\s+([^([]+?)(?=\s+[-–—]\s|[([]|$))/giu;

const guestNames = (title: Title) =>
  [...String(title || "").matchAll(GUEST_CREDIT)]
    .flatMap((match) => (match[1] ?? match[2] ?? "").split(/\s*[,;&]\s*|\s+(?:and|x|×)\s+/iu))
    .filter((name) => searchKey(name));

const sameGuest = (left: string, right: string) => {
  const [a, b] = [searchKey(left), searchKey(right)];
  return a.includes(b) || b.includes(a) || inOtherScript(left, right);
};

const guestsWithin = (inner: string[], outer: string[]) =>
  inner.every((name) => outer.some((other) => sameGuest(name, other)));

const ROMAN_NUMERALS = ["i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x"];

// The numbers that tell parts of a work apart, without the year of a label.
const songNumbers = (title: Title) => {
  const text = normalizeMatchText(withoutOriginalLabels(withoutGuests(title)));
  return (text.match(/\b(?:\d+|i|ii|iii|iv|v|vi|vii|viii|ix|x)\b/gu) || [])
    .filter((number) => !/^(?:19|20)\d\d$/u.test(number))
    .map((number) =>
      /^\d/u.test(number) ? String(Number(number)) : String(ROMAN_NUMERALS.indexOf(number) + 1),
    );
};

const holdsAll = (outer: string[], inner: string[]) =>
  inner.every((entry) => outer.includes(entry));

const numbersConflict = (left: Title, right: Title) => {
  const [a, b] = [songNumbers(left), songNumbers(right)];
  return !holdsAll(a, b) && !holdsAll(b, a);
};

const guestsConflict = (left: Title, right: Title) => {
  const [a, b] = [guestNames(left), guestNames(right)];
  return !guestsWithin(a, b) && !guestsWithin(b, a);
};

// A guest's name, such as "feat. Live", says nothing about the version, and a
// note that the artist covers the song changes nothing on their own album.
const versionsConflict = (leftTitle: Title, rightTitle: Title) => {
  const [left, right] = [leftTitle, rightTitle].map(withoutGuests);
  const version = (title: Title) => {
    const { mixVariant, monoStereo } = extractVariants(title);
    const alternate = mixVariant === "alternate_mix" && !monoStereo ? ["alternate"] : [];
    return [...titleVersions(title).filter((variant) => variant !== "cover"), ...alternate].join(
      "|",
    );
  };
  const contradicts = (expected: Title, actual: Title) =>
    compareVariantProfiles(extractVariants(expected), extractVariants(actual)).contradictions.some(
      (variant) => variant !== "cover" && !RELEASE_MIX_VARIANTS.has(variant),
    );
  return version(left) !== version(right) || contradicts(left, right) || contradicts(right, left);
};

const namesAreClose = (left: Title, right: Title) => {
  const [a, b] = [songWords(left), songWords(right)];
  if (!a.length || !b.length) return false;
  return (
    a.join("") === b.join("") ||
    holdsWords(allWords(right), a) ||
    holdsWords(allWords(left), b) ||
    keySimilarity(a.join(" "), b.join(" ")) >= 0.8
  );
};

// "Song (Remastered 2012)" is "Song" spelled another way. Only punctuation is
// left to compare in titles such as "...".
const spellingKey = (title: Title) =>
  searchKey(withoutRemasterLabel(title)) || exactTitleText(title);

function compareTitles(left: Title, right: Title) {
  if (spellingKey(left) === spellingKey(right)) return "spelling";
  if (
    versionsConflict(left, right) ||
    guestsConflict(left, right) ||
    numbersConflict(left, right)
  ) {
    return "other";
  }
  const core = songTitleKeys(left).core;
  if (core && core === songTitleKeys(right).core) return "label";
  return namesAreClose(left, right) ? "close" : "other";
}

const isLength = (length: number | null | undefined): length is number =>
  length != null && Number.isFinite(length) && length > 0;

const lengthGap = (left: Song, right: Song) =>
  isLength(left.durationMs) && isLength(right.durationMs)
    ? Math.abs(left.durationMs - right.durationMs)
    : null;

const isrcsConflict = (left: Song, right: Song) =>
  Boolean(left.isrc && right.isrc && left.isrc !== right.isrc);

// Whether two songs by one artist are the same recording, for callers that
// share no recording ID. See docs/architecture/0019-song-identity.md.
export function compareSongs(left: Song, right: Song): "same" | "different" | "unsure" {
  if (!left.title || !right.title) return "unsure";
  const titles = compareTitles(left.title, right.title);
  const gap = lengthGap(left, right);
  if (titles === "other" || isrcsConflict(left, right) || (gap ?? 0) > MAX_DURATION_GAP_MS) {
    return "different";
  }
  return titles === "spelling" || (titles === "label" && gap !== null) ? "same" : "unsure";
}

// One place on one album holds one song, so the place settles an unsure pair.
export const isSameSongAtPlace = (left: Song, right: Song) =>
  Boolean(left.title && right.title) && compareSongs(left, right) !== "different";
