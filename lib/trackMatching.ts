import { foldDiacritics } from "./searchText.ts";

export const MAX_DURATION_GAP_MS = 10000;

export const isUnknownTitle = (title: unknown) => /^\s*\[unknown\]\s*$/iu.test(String(title ?? ""));

const EDITION_GROUP =
  /[([](?:deluxe|remaster|anniversary|expanded|bonus|edition|live|mono|stereo|\d{4})/;
const EDITION_SUFFIX =
  /\s-\s+(?:deluxe|remaster|anniversary|expanded|bonus|edition|live|mono|stereo|\d{4})[\s\S]*/;

function withoutEditionGroups(title: string) {
  const start = title.search(EDITION_GROUP);
  const end = Math.max(title.lastIndexOf(")"), title.lastIndexOf("]"));
  return start >= 0 && end > start ? title.slice(0, start).trimEnd() + title.slice(end + 1) : title;
}

export function normalizeTitle(title: unknown) {
  return withoutEditionGroups(foldDiacritics(title).toLowerCase())
    .replace(EDITION_SUFFIX, "")
    .replace(/[’']/g, "")
    .replace(/&/g, "and")
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, " ")
    .replace(/\b(the|a|an)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
