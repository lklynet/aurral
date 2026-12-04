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

// "Manoj Bub : मनोज बुब : KrishnYog" credits one performer in two scripts, and
// "Geet Govind - Mangal Geet गीत गोविन्द - मंगल गीत" names one song. A file is
// tagged in only one of them, so a mixed text also stands for its Latin parts
// and for its other-script parts. Text in one script is its only rendition.
export function scriptRenditions(value: string | null | undefined) {
  const text = String(value || "").trim();
  if (!text) return [];
  if (!/\p{Script=Latin}/u.test(text) || !hasNonLatinLetter(text)) return [text];
  const parts = text.split(/\s+[:|–—-]\s+/u);
  const latin = parts
    .map((part) => tidyRendition(part.replace(OTHER_SCRIPT_RUNS, " ")))
    .filter((part) => /\p{Script=Latin}/u.test(part));
  const other = parts
    .map((part) => tidyRendition(part.replace(LATIN_RUNS, " ")))
    .filter(hasNonLatinLetter);
  return [...new Set([text, latin.join(" - "), ...latin, other.join(" - "), ...other])].filter(
    Boolean,
  );
}
