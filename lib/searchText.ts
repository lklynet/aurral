const UNDECOMPOSED_LETTERS: Record<string, string> = {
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
};

export function hasNonAscii(value: string) {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 127) return true;
  }
  return false;
}

export function foldDiacritics(value: unknown) {
  const str = String(value || "");
  if (!str || !hasNonAscii(str)) return str;
  return str
    .replaceAll("\u2060", "")
    .normalize("NFD")
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
    .normalize("NFC")
    .replace(/[øØæÆœŒđĐðÐłŁþÞßẞ]/g, (letter) => UNDECOMPOSED_LETTERS[letter] ?? letter);
}

export function searchWords(value: unknown) {
  const str = String(value ?? "");
  if (!str) return [];
  if (!hasNonAscii(str)) {
    return str
      .toLowerCase()
      .replace(/&/g, " and ")
      .replace(/['`]/g, "")
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
  }
  return foldDiacritics(str.normalize("NFKD"))
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’`]/g, "")
    .split(/[^\p{L}\p{N}\p{M}]+/u)
    .filter(Boolean);
}

export const searchKey = (value: unknown) => searchWords(value).join("");

export function searchDocument(...values: unknown[]) {
  const keys = values
    .flatMap((value) => String(value ?? "").split("\u001f"))
    .map(searchKey)
    .filter(Boolean);
  return [...new Set(keys)].join(" ");
}

export type SearchQuery = { key: string; bare: string; words: string[]; terms: string[] };

export function parseSearchQuery(value: unknown): SearchQuery | null {
  const words = searchWords(value);
  if (!words.length) return null;
  return { key: words.join(""), bare: withoutArticle(words), words, terms: [...new Set(words)] };
}

function withoutArticle(words: string[]) {
  return (words[0] === "the" && words.length > 1 ? words.slice(1) : words).join("");
}

export const MATCH = { none: 0, words: 1, prefix: 2, exact: 3 } as const;
export type MatchQuality = (typeof MATCH)[keyof typeof MATCH];

export function matchQuality(query: SearchQuery, text: unknown): MatchQuality {
  const words = searchWords(text);
  if (!words.length) return MATCH.none;
  const key = words.join("");
  const bare = withoutArticle(words);
  if (key === query.key || bare === query.bare || key === query.bare || bare === query.key) {
    return MATCH.exact;
  }
  if (key.startsWith(query.key) || bare.startsWith(query.key)) return MATCH.prefix;
  if (query.terms.every((term) => key.includes(term))) return MATCH.words;
  const coversQuery = key.length * 5 >= query.key.length * 2;
  if (coversQuery && words.every((word) => query.words.includes(word))) return MATCH.words;
  return MATCH.none;
}

export function bestMatch(query: SearchQuery, ...texts: unknown[]): MatchQuality {
  let best: MatchQuality = MATCH.none;
  for (const text of texts) {
    const quality = matchQuality(query, text);
    if (quality > best) best = quality;
  }
  return best;
}

export function rankByMatch<T>(
  query: SearchQuery | null,
  items: T[],
  texts: (item: T) => unknown[],
) {
  if (!query) return items;
  return items
    .map((item, index) => ({ item, index, quality: bestMatch(query, ...texts(item)) }))
    .sort((left, right) => right.quality - left.quality || left.index - right.index)
    .map(({ item }) => item);
}

export const albumSearchTexts = (album: { title?: unknown; artistName?: unknown }) => [
  album.title,
  `${album.artistName ?? ""} ${album.title ?? ""}`,
  `${album.title ?? ""} ${album.artistName ?? ""}`,
];
