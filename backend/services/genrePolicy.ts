import { VARIOUS_ARTISTS_MBID, isVariousArtistsCredit } from "../../lib/artistCredit.ts";
import { genreKey } from "../../lib/genreKey.ts";
import { isRecord } from "../../lib/isRecord.ts";
import {
  canonicalMbGenres,
  flattenGenreStrings,
  formatCatalogGenres,
  formatGenreName,
} from "../../lib/catalogGenres.ts";
export { formatCatalogGenres, formatGenreName };

export const MAX_LIBRARY_GENRES = 3;
export const CATALOG_GENRE_POLICY_VERSION = 1;

export const PLACEHOLDER_ARTIST_MBIDS = new Set<string>([
  VARIOUS_ARTISTS_MBID,
  "125ec42a-7229-4250-afc5-e057484327fe",
  "f731ccc4-e22a-43af-a747-64213329e088",
  "eec63d3c-3b81-4ad4-b1e4-7c147d4d2b61",
  "9be7f096-97ec-4615-8957-8d40b5dcbc41",
]);

const RAW_JUNK_GENRES = new Set([
  "album",
  "audio",
  "cd",
  "digital",
  "download",
  "ep",
  "flac",
  "general",
  "genre",
  "lossless",
  "misc",
  "miscellaneous",
  "mp3",
  "music",
  "n/a",
  "na",
  "none",
  "null",
  "other",
  "podcast",
  "single",
  "unclassifiable",
  "unknown",
  "various",
  "vinyl",
  "web",
]);

const RAW_GENRE_ALIASES: Record<string, readonly string[]> = {
  "alt rock": ["Alternative Rock"],
  "alt. rock": ["Alternative Rock"],
  "alt/indie": ["Alternative Rock", "Indie Rock"],
  "alt & indie": ["Alternative Rock", "Indie Rock"],
  "alternatif et indé": ["Alternative Rock", "Indie Rock"],
  "alternatif et inde": ["Alternative Rock", "Indie Rock"],
  "alternativ und indie": ["Alternative Rock", "Indie Rock"],
  alternativa: ["Alternative Rock"],
  alternative: ["Alternative Rock"],
  "alternative & indie": ["Alternative Rock", "Indie Rock"],
  "alternative and indie": ["Alternative Rock", "Indie Rock"],
  "alternative rap": ["Alternative Hip Hop"],
  "alternative/indie": ["Alternative Rock", "Indie Rock"],
  alternativo: ["Alternative Rock"],
  "alternativo & indie": ["Alternative Rock", "Indie Rock"],
  "alternativo e indie": ["Alternative Rock", "Indie Rock"],
  alternativ: ["Alternative Rock"],
  alternrock: ["Alternative Rock"],
  bossanova: ["Bossa Nova"],
  chanson: ["Chanson Française"],
  "chanson francaise": ["Chanson Française"],
  "chill out": ["Chillout"],
  "chill-out": ["Chillout"],
  clásica: ["Classical"],
  clasica: ["Classical"],
  "country/folk": ["Country", "Folk"],
  "country & folk": ["Country", "Folk"],
  "d&b": ["Drum and Bass"],
  "dance/electronic": ["Dance", "Electronic"],
  "dance & electronic": ["Dance", "Electronic"],
  dnb: ["Drum and Bass"],
  "drum & bass": ["Drum and Bass"],
  "drum 'n' bass": ["Drum and Bass"],
  "drum'n'bass": ["Drum and Bass"],
  "electronic/dance": ["Electronic", "Dance"],
  "electronic & dance": ["Electronic", "Dance"],
  electronica: ["Electronic"],
  electronique: ["Electronic"],
  électronique: ["Electronic"],
  elektronika: ["Electronic"],
  elektronisch: ["Electronic"],
  "folk/rock": ["Folk Rock"],
  "folk & rock": ["Folk Rock"],
  hardcore: ["Hardcore Punk"],
  "hip hop/rap": ["Hip Hop"],
  "hip-hop/rap": ["Hip Hop"],
  "hip hop & rap": ["Hip Hop"],
  "hip-hop & rap": ["Hip Hop"],
  "hip-hop": ["Hip Hop"],
  indie: ["Indie Rock"],
  "indie/alternative": ["Indie Rock", "Alternative Rock"],
  "indie & alternative": ["Indie Rock", "Alternative Rock"],
  "jazz/blues": ["Jazz", "Blues"],
  "jazz & blues": ["Jazz", "Blues"],
  klassik: ["Classical"],
  lofi: ["Lo-Fi"],
  "metal/rock": ["Metal", "Rock"],
  "musique classique": ["Classical"],
  "lo-fi music": ["Lo-Fi"],
  "neo-psych": ["Neo-Psychedelia"],
  "political rap": ["Political Hip Hop"],
  "pop music": ["Pop"],
  "pop/rock": ["Pop Rock"],
  psych: ["Psychedelic Rock"],
  "pop & rock": ["Pop Rock"],
  "punk/rock": ["Punk Rock"],
  "r & b": ["R&B"],
  "r and b": ["R&B"],
  "r&b/soul": ["R&B", "Soul"],
  "r&b & soul": ["R&B", "Soul"],
  "r&b / soul": ["R&B", "Soul"],
  rap: ["Hip Hop"],
  "rap/hip hop": ["Hip Hop"],
  "rap/hip-hop": ["Hip Hop"],
  "rap & hip hop": ["Hip Hop"],
  "rap & hip-hop": ["Hip Hop"],
  "rhythm & blues": ["R&B"],
  "rhythm and blues": ["R&B"],
  "rhythm 'n' blues": ["R&B"],
  rnb: ["R&B"],
  "rnb/soul": ["R&B", "Soul"],
  "rnb & soul": ["R&B", "Soul"],
  "rock & pop": ["Pop Rock"],
  "rock/pop": ["Pop Rock"],
  "rock pop": ["Pop Rock"],
  "rock & roll": ["Rock and Roll"],
  "rock 'n' roll": ["Rock and Roll"],
  "rock'n'roll": ["Rock and Roll"],
  "rock n roll": ["Rock and Roll"],
  "rock n' roll": ["Rock and Roll"],
  "rock/metal": ["Rock", "Metal"],
  "rock/folk": ["Folk Rock"],
  "rock/punk": ["Punk Rock"],
  shoegazing: ["Shoegaze"],
  "singer & songwriter": ["Singer-Songwriter"],
  "singer/songwriter": ["Singer-Songwriter"],
  "singer songwriter": ["Singer-Songwriter"],
  "soul/r&b": ["Soul", "R&B"],
  "soul & r&b": ["Soul", "R&B"],
  "surf music": ["Surf Rock"],
  synthpop: ["Synth-Pop"],
  "underground rap": ["Underground Hip Hop"],
};

export function isPlaceholderArtist(name?: string | null, mbid?: string | null): boolean {
  const normalizedMbid = String(mbid || "")
    .trim()
    .toLowerCase();
  if (normalizedMbid && PLACEHOLDER_ARTIST_MBIDS.has(normalizedMbid)) return true;
  return isVariousArtistsCredit(name, mbid);
}

export function normalizeCatalogGenres(raw: unknown, limit = MAX_LIBRARY_GENRES): string[] {
  return formatCatalogGenres(raw).slice(0, Math.max(0, limit));
}

function cleanRawTagText(value: string): string {
  return value
    .normalize("NFC")
    .split("\0")
    .join(";")
    .replace(/[\u00a0\u200b-\u200d\ufeff]+/g, " ")
    .replace(/[’‘]/g, "'")
    .replace(/[∕／]/g, "/")
    .replace(/\[(?:dz|sp|ti|qo|am|yt|sc|ev)\]/gi, ";")
    .replace(/\s+~\s+/g, ";")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.:;|/\\-]+|[.:;|/\\-]+$/g, "")
    .trim();
}

function resolveRecognizedRawToken(token: string): string[] {
  const cleaned = cleanRawTagText(token);
  if (!cleaned || /^\d+$/.test(cleaned)) return [];
  const lower = cleaned.toLowerCase();
  if (RAW_JUNK_GENRES.has(lower)) return [];

  const exactMb = canonicalMbGenres.get(genreKey(cleaned));
  if (exactMb) return [exactMb];

  const aliased = RAW_GENRE_ALIASES[lower];
  return aliased ? [...aliased] : [];
}

function expandSlashSegment(segment: string): string[] {
  const direct = resolveRecognizedRawToken(segment);
  if (direct.length) return direct;
  if (!/&/.test(segment)) return [];
  return segment.split(/\s*&\s*/).flatMap(resolveRecognizedRawToken);
}

function expandOuterSegment(segment: string): string[] {
  const direct = resolveRecognizedRawToken(segment);
  if (direct.length) return direct;
  return segment.split(/\/+/).flatMap(expandSlashSegment);
}

function expandRawGenreItem(item: string): string[] {
  const cleaned = cleanRawTagText(item);
  if (!cleaned) return [];
  const whole = resolveRecognizedRawToken(cleaned);
  if (whole.length) return whole;
  return cleaned.split(/[;,|•·\\]+/).flatMap(expandOuterSegment);
}

export function normalizeRawGenres(raw: unknown, limit = MAX_LIBRARY_GENRES): string[] {
  const cap = Math.max(0, limit);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of flattenGenreStrings(raw, false)) {
    for (const match of expandRawGenreItem(item)) {
      const formatted = formatGenreName(match);
      const key = genreKey(formatted);
      if (!formatted || !key || seen.has(key)) continue;
      seen.add(key);
      out.push(formatted);
      if (out.length >= cap) return out;
    }
  }
  return out;
}

export function extractStructuredGenres(metadata: unknown, limit = MAX_LIBRARY_GENRES): string[] {
  if (!isRecord(metadata)) return [];
  return normalizeCatalogGenres([metadata.genres, metadata.genre], limit);
}

export function extractRawFileGenres(metadata: unknown, limit = MAX_LIBRARY_GENRES): string[] {
  if (!isRecord(metadata)) return [];
  const tags = isRecord(metadata.tags) ? metadata.tags : null;
  const common = isRecord(metadata.common) ? metadata.common : null;
  return normalizeRawGenres([common?.genres, common?.genre, tags?.genres, tags?.genre], limit);
}

export function extractTrackFileGenres(metadata: unknown, limit = MAX_LIBRARY_GENRES): string[] {
  if (!isRecord(metadata)) return [];
  const structured = extractStructuredGenres(metadata, limit);
  if (structured.length) return structured;
  return extractRawFileGenres(metadata, limit);
}
