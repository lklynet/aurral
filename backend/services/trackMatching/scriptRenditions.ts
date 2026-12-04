import { hasNonLatinLetter } from "./titleText.ts";

const OTHER_SCRIPT_RUNS =
  /[[\p{L}\p{M}]--[\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]]+/gv;
const LATIN_RUNS = /\p{Script=Latin}+/gu;

function tidyRendition(value: string) {
  return value
    .replace(/[([{]\s*[)\]}]/gu, " ")
    .replace(/\s+/gu, " ")
    .replace(/^[\s,;:|/\-–—·•.]+|[\s,;:|/\-–—·•]+$/gu, "");
}

// Numbers and punctuation belong to the word they follow ("Geet 1 गीत 1" is
// "Geet 1" and "गीत 1"), so a word with no letters goes with the one before it.
function splitScripts(part: string) {
  const latin: string[] = [];
  const other: string[] = [];
  let last: string[] | null = null;
  let pending: string[] = [];
  for (const word of part.split(/\s+/u).filter(Boolean)) {
    const latinWord = word.replace(OTHER_SCRIPT_RUNS, " ");
    const otherWord = word.replace(LATIN_RUNS, " ");
    const hasLatin = /\p{Script=Latin}/u.test(latinWord);
    const hasOther = hasNonLatinLetter(otherWord);
    if (!hasLatin && !hasOther) {
      (last ?? pending).push(word);
      continue;
    }
    if (hasLatin) latin.push(...pending.splice(0), latinWord);
    if (hasOther) other.push(...pending.splice(0), otherWord);
    last = hasLatin && !hasOther ? latin : hasOther && !hasLatin ? other : null;
    if (last === null) pending = [];
  }
  return { latin: tidyRendition(latin.join(" ")), other: tidyRendition(other.join(" ")) };
}

// "Manoj Bub : मनोज बुब : KrishnYog" credits one performer in two scripts, and
// "Geet Govind - Mangal Geet गीत गोविन्द - मंगल गीत" names one song. A file is
// tagged in only one of them, so a mixed text also stands for its Latin parts
// and for its other-script parts. Text in one script is its only rendition.
// Pass a title or credit already stripped of guests and version tags, so those
// never become a rendition of their own.
export function scriptRenditions(value: string | null | undefined) {
  const text = String(value || "").trim();
  if (!text) return [];
  if (!/\p{Script=Latin}/u.test(text) || !hasNonLatinLetter(text)) return [text];
  const parts = text.split(/\s+[:|–—-]\s+/u).map(splitScripts);
  const latin = parts.map((part) => part.latin).filter((part) => /\p{Script=Latin}/u.test(part));
  const other = parts.map((part) => part.other).filter(hasNonLatinLetter);
  return [...new Set([text, latin.join(" - "), ...latin, other.join(" - "), ...other])].filter(
    Boolean,
  );
}
