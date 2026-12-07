import { UUID_REGEX } from "./uuid.ts";
import { isRecord } from "./isRecord.ts";

export const MAX_SHARE_TRACKS = 2000;
export const MAX_SHARE_BYTES = 768 * 1024;
export const SHARE_PATH_PATTERN = /^tracks\/[1-9]\d*\/[1-9]\d*$/;
export const SHARE_CODE_PATTERN = /^s[A-Za-z0-9_-]{15}$/;

export const getShareCode = (token: string) => `s${token.slice(0, 15)}`;

const text = (value: unknown) =>
  typeof value === "string"
    ? value
        .replace(/\p{Cc}/gu, " ")
        .trim()
        .slice(0, 300)
    : "";
const mbid = (value: unknown) =>
  typeof value === "string" && UUID_REGEX.test(value) ? value : null;
const positive = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;

export function parseShareTrack(value: unknown) {
  const track = isRecord(value) ? value : {};
  const title = text(track.title);
  const artistName = text(track.artistName);
  if (!title || !artistName) return null;
  return {
    title,
    artistName,
    albumTitle: text(track.albumTitle) || null,
    albumArtistName: text(track.albumArtistName) || artistName,
    trackMbid: mbid(track.trackMbid),
    albumMbid: mbid(track.albumMbid),
    artistMbid: mbid(track.artistMbid),
    releaseMbid: mbid(track.releaseMbid),
    durationMs: positive(track.durationMs),
    discNumber: positive(track.discNumber) || 1,
    trackNumber: positive(track.trackNumber),
    path: typeof track.path === "string" && SHARE_PATH_PATTERN.test(track.path) ? track.path : null,
    size: positive(track.size),
    format: text(track.format).toLowerCase() || null,
  };
}

const SHARE_KINDS = ["track", "album", "artist", "playlist"] as const;
type ShareKind = (typeof SHARE_KINDS)[number];
const isShareKind = (value: unknown): value is ShareKind =>
  SHARE_KINDS.some((kind) => kind === value);

function parseShareTrackList(rawTracks: unknown) {
  if (rawTracks === undefined) return [];
  if (!Array.isArray(rawTracks) || rawTracks.length > MAX_SHARE_TRACKS) return null;
  const parsed: NonNullable<ReturnType<typeof parseShareTrack>>[] = [];
  for (const entry of rawTracks) {
    const track = parseShareTrack(entry);
    if (!track) return null;
    parsed.push(track);
  }
  return parsed;
}

export function parseShareManifest(value: unknown) {
  const item = isRecord(value) ? value : {};
  const { kind } = item;
  if (!isShareKind(kind)) return null;
  const title = text(item.title) || (kind === "artist" ? text(item.artistName) : "");
  const artistName = text(item.artistName);
  if (!title || (kind !== "playlist" && !artistName)) return null;
  const tracks = parseShareTrackList(item.tracks);
  if (!tracks) return null;
  return {
    version: 1,
    kind,
    title,
    artistName,
    albumTitle: text(item.albumTitle) || null,
    trackMbid: mbid(item.trackMbid),
    albumMbid: mbid(item.albumMbid),
    artistMbid: mbid(item.artistMbid),
    tracks,
  } satisfies { kind: typeof kind } & Record<string, unknown>;
}

export type ShareManifest = NonNullable<ReturnType<typeof parseShareManifest>>;

export const withoutShareFiles = (manifest: ShareManifest): ShareManifest => ({
  ...manifest,
  tracks: manifest.tracks.map((track) => ({ ...track, path: null, size: null, format: null })),
});
export type SharedTrack = ShareManifest["tracks"][number];

type ShareTrackIdentity = Pick<
  SharedTrack,
  "title" | "artistName" | "trackMbid" | "albumMbid" | "releaseMbid" | "albumTitle"
>;

function matchesSharedAlbum(track: ShareTrackIdentity, requested: ShareTrackIdentity) {
  if (requested.releaseMbid) return requested.releaseMbid === track.releaseMbid;
  if (requested.albumMbid) return requested.albumMbid === track.albumMbid;
  return (
    !requested.albumTitle || requested.albumTitle.toLowerCase() === track.albumTitle?.toLowerCase()
  );
}

export function findSharedTrack<T extends ShareTrackIdentity>(
  tracks: T[],
  requested: ShareTrackIdentity,
) {
  return tracks.find((track) => {
    const sameTrack = requested.trackMbid
      ? requested.trackMbid === track.trackMbid
      : requested.title.toLowerCase() === track.title.toLowerCase() &&
        requested.artistName.toLowerCase() === track.artistName.toLowerCase();
    return sameTrack && matchesSharedAlbum(track, requested);
  });
}
