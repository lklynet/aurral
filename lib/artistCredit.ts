import { MBID_PATTERN } from "./mbid.ts";

export type ArtistCredit = { name: string; mbid: string | null; joinPhrase: string }[];

export const formatArtistCredit = (credit: ArtistCredit) =>
  credit
    .map(({ name, joinPhrase }) => `${name}${joinPhrase}`)
    .join("")
    .trim();

const text = (value: unknown) => String(value ?? "").trim();

// ID3v2.3 has no multi-value frames, but tag editors still separate values
// with NUL, each value starting with its own byte-order mark, which trim drops.
export const tagValues = (value: unknown) =>
  (Array.isArray(value) ? value : [value])
    .flatMap((entry) => text(entry).split("\0"))
    .map(text)
    .filter(Boolean);

export const artistNames = (value: unknown) => {
  const seen = new Set<string>();
  return tagValues(value)
    .flatMap((entry) => entry.split(";"))
    .map(text)
    .filter((name) => {
      const key = name.toLocaleLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
};

export function trackArtistCreditFromTags(artist: unknown, artists: unknown) {
  const primary = tagValues(artist).join(", ");
  const names = artistNames(artists);
  const normalizedPrimary = primary.toLocaleLowerCase();
  if (
    names.length > 1 &&
    names.some((name) => !normalizedPrimary.includes(name.toLocaleLowerCase()))
  ) {
    return names.join(", ");
  }
  return primary || names.join(", ");
}

export const VARIOUS_ARTISTS_MBID = "89ad4ac3-39f7-470e-963a-56509c546377";

const VARIOUS_ARTISTS_NAMES = new Set(["various artists", "various", "va", "v a"]);

// "Various Artists" credits a compilation, not a performer.
export function isVariousArtistsCredit(
  name: string | null | undefined,
  mbid: string | null = null,
) {
  return (
    text(mbid).toLowerCase() === VARIOUS_ARTISTS_MBID ||
    VARIOUS_ARTISTS_NAMES.has(
      text(name)
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim(),
    )
  );
}

export const artistMbidsFromTag = (value: unknown) => {
  const seen = new Set<string>();
  return tagValues(value)
    .flatMap((entry) => entry.split(/[;,/\s]+/))
    .map((entry) => entry.trim().toLowerCase())
    .filter((id) => {
      if (!MBID_PATTERN.test(id) || id === VARIOUS_ARTISTS_MBID || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
};

// Only a compilation names each track for its own artist. A featured credit,
// like "Daft Punk feat. Pharrell", keeps the album's artist.
export const albumTrackArtist = (
  albumArtist: string | null | undefined,
  albumArtistMbid: string | null | undefined,
  trackArtist: string | null | undefined,
) =>
  (isVariousArtistsCredit(albumArtist, albumArtistMbid ?? null) && text(trackArtist)) ||
  text(albumArtist) ||
  text(trackArtist);

export const COMBINED_ARTIST_CREDIT_PATTERN =
  /[;,×!&/+]|\b(?:feat\.?|ft\.?|featuring|with|vs\.?)\b/i;

const EXPLICIT_CREDIT_JOINER_SOURCE = "\\s*(?:;|\\s+(?:feat\\.?|ft\\.?|featuring|with)\\s+)\\s*";
const ALL_CREDIT_JOINER_SOURCE =
  "\\s*(?:,|;|\\s+[&/+]\\s+|\\s+and\\s+|\\s+(?:feat\\.?|ft\\.?|featuring|with|vs\\.?|x|×)\\s+)\\s*";
const EXPLICIT_CREDIT_JOINER = new RegExp(EXPLICIT_CREDIT_JOINER_SOURCE, "iu");
const ALL_CREDIT_JOINER = new RegExp(ALL_CREDIT_JOINER_SOURCE, "iu");
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const protectKnownArtistNames = (value: string, knownNames: readonly string[]) => {
  const uniqueKnown = [...new Set(knownNames.map((name) => name.trim()).filter(Boolean))].sort(
    (left, right) => right.length - left.length,
  );
  const placeholders: string[] = [];
  let masked = value;
  for (const name of uniqueKnown) {
    const pattern = new RegExp(
      `(^|${ALL_CREDIT_JOINER_SOURCE})(${escapeRegExp(name)})(?=$|${ALL_CREDIT_JOINER_SOURCE})`,
      "giu",
    );
    masked = masked.replace(pattern, (_match, prefix: string, matched: string) => {
      const token = `\uE000${placeholders.length}\uE001`;
      placeholders.push(matched);
      return `${prefix}${token}`;
    });
  }
  const restore = (segment: string) =>
    segment.replace(/\uE000(\d+)\uE001/gu, (_, index: string) => placeholders[Number(index)] ?? "");
  return { text: masked, restore };
};

export const splitCreditNameForMbidCount = (
  artistName: string | null | undefined,
  count: number,
  knownNames: readonly string[] = [],
) => {
  const value = String(artistName ?? "").trim();
  if (!value || count < 2) return [];
  const { text: masked, restore } = protectKnownArtistNames(value, knownNames);
  for (const pattern of [EXPLICIT_CREDIT_JOINER, ALL_CREDIT_JOINER]) {
    const parts = masked
      .split(pattern)
      .map((part) => restore(part).trim())
      .filter((part) => Boolean(part) && !isVariousArtistsCredit(part));
    if (parts.length === count) return parts;
  }
  return [];
};

const nonVaName = (value: string | null | undefined) => {
  const cleaned = text(value);
  return cleaned && !isVariousArtistsCredit(cleaned) ? cleaned : null;
};

const nonVaMbid = (value: string | null | undefined) => {
  const cleaned = text(value);
  return cleaned && !isVariousArtistsCredit(null, cleaned) ? cleaned : null;
};

const sameIgnoreCase = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

function extractAlbumPerformer(
  album: { artistName?: string | null; artistMbid?: string | null } | null | undefined,
) {
  if (isVariousArtistsCredit(album?.artistName, album?.artistMbid ?? null)) {
    return { albumIsVa: true, albumName: null, albumMbid: null };
  }
  return {
    albumIsVa: false,
    albumName: text(album?.artistName) || null,
    albumMbid: text(album?.artistMbid) || null,
  };
}

function canInheritAlbumArtist(
  validTrackName: string | null,
  validTrackMbid: string | null,
  album: { albumIsVa: boolean; albumName: string | null; albumMbid: string | null },
) {
  if (album.albumIsVa || (album.albumName === null && album.albumMbid === null)) return false;
  if (
    validTrackMbid !== null &&
    album.albumMbid !== null &&
    !sameIgnoreCase(validTrackMbid, album.albumMbid)
  ) {
    return false;
  }
  return (
    !validTrackName || (album.albumName !== null && sameIgnoreCase(validTrackName, album.albumName))
  );
}

export function resolveTrackPerformer(
  track: { artistName?: string | null; artistMbid?: string | null } | null | undefined,
  album: { artistName?: string | null; artistMbid?: string | null } | null | undefined,
) {
  const validTrackName = nonVaName(track?.artistName);
  const validTrackMbid = nonVaMbid(track?.artistMbid);
  const albumInfo = extractAlbumPerformer(album);
  const inheritedAlbumArtist = canInheritAlbumArtist(validTrackName, validTrackMbid, albumInfo);
  return {
    name: validTrackName ?? albumInfo.albumName,
    mbid: validTrackMbid ?? (inheritedAlbumArtist ? albumInfo.albumMbid : null),
    inheritedAlbumArtist,
  };
}
