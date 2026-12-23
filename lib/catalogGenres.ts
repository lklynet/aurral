import { genreKey } from "./genreKey.ts";
import { musicbrainzGenres } from "./musicbrainzGenres.ts";

const GENRE_ACRONYMS: Record<string, string> = {
  aor: "AOR",
  asmr: "ASMR",
  bh: "BH",
  c86: "C86",
  diy: "DIY",
  dnb: "DnB",
  eai: "EAI",
  ebm: "EBM",
  edm: "EDM",
  fm: "FM",
  idm: "IDM",
  midi: "MIDI",
  mpb: "MPB",
  nrg: "NRG",
  nwobhm: "NWOBHM",
  opm: "OPM",
  ost: "OST",
  "r&b": "R&B",
  rkt: "RKT",
  tbm: "TBM",
  uk: "UK",
  uk82: "UK82",
  ukg: "UKG",
  us: "US",
};

const GENRE_CONNECTORS = new Set([
  "'n'",
  "a",
  "à",
  "and",
  "au",
  "aux",
  "da",
  "das",
  "de",
  "del",
  "des",
  "di",
  "do",
  "dos",
  "du",
  "e",
  "el",
  "en",
  "et",
  "in",
  "la",
  "le",
  "les",
  "of",
  "on",
  "the",
  "to",
  "y",
]);

function formatGenrePart(part: string): string {
  const low = part.toLowerCase();
  const acronym = GENRE_ACRONYMS[low];
  if (acronym) return acronym;
  if (low.startsWith("d'") && low.length > 2) return `d'${formatGenrePart(low.slice(2))}`;
  if (!low) return "";
  if (part === low || part === part.toUpperCase()) {
    return `${low.charAt(0).toUpperCase()}${low.slice(1)}`;
  }
  const fixedPossessive = part.replace(
    /'([A-Z])(?=\b|$)/g,
    (_, ch: string) => `'${ch.toLowerCase()}`,
  );
  return `${fixedPossessive.charAt(0).toUpperCase()}${fixedPossessive.slice(1)}`;
}

function formatGenreWords(cleaned: string): string {
  return cleaned
    .split(" ")
    .map((word, index) => {
      const low = word.toLowerCase();
      if (index > 0 && GENRE_CONNECTORS.has(low)) return low;
      const acronym = GENRE_ACRONYMS[low];
      if (acronym) return acronym;
      return word.split("-").map(formatGenrePart).join("-");
    })
    .join(" ");
}

export const canonicalMbGenres = new Map<string, string>();
for (const raw of musicbrainzGenres) {
  const formatted = formatGenreWords(raw.normalize("NFKC").replace(/\s+/g, " ").trim());
  const key = genreKey(formatted);
  if (formatted && key && !canonicalMbGenres.has(key)) {
    canonicalMbGenres.set(key, formatted);
  }
}

export function formatGenreName(raw: string): string {
  const cleaned = raw.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  const exact = canonicalMbGenres.get(genreKey(cleaned));
  if (exact) return exact;
  return formatGenreWords(cleaned);
}

export function flattenGenreStrings(value: unknown, splitSemicolons = false): string[] {
  if (typeof value === "string") {
    return splitSemicolons ? value.split(";") : [value];
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry) => flattenGenreStrings(entry, splitSemicolons));
  }
  return [];
}

export function formatCatalogGenres(raw: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of flattenGenreStrings(raw, true)) {
    const formatted = formatGenreName(item);
    const key = genreKey(formatted);
    if (!formatted || !key || seen.has(key)) continue;
    seen.add(key);
    out.push(formatted);
  }
  return out;
}

const tagMatchBucket = (key: string, prefix: string): 0 | 1 | 2 => {
  if (key === prefix) return 0;
  if (key.startsWith(prefix)) return 1;
  return 2;
};

export const rankTagSuggestions = (names: unknown[], prefix: string) => {
  const seen = new Set();
  const groups: [string[], string[], string[]] = [[], [], []];

  for (const rawName of names) {
    const name = String(rawName ?? "").trim();
    const key = name.toLowerCase();
    if (!name || seen.has(key) || (prefix && !key.includes(prefix))) continue;
    seen.add(key);
    groups[tagMatchBucket(key, prefix)].push(name);
  }
  return groups.flat();
};
