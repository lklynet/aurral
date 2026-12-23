import { GUEST } from "./server.ts";

interface ImportedTrack {
  artworkUrl?: unknown;
  artistName?: unknown;
  artist?: unknown;
  artist_name?: unknown;
  trackName?: unknown;
  title?: unknown;
  name?: unknown;
  track?: unknown;
  albumName?: unknown;
  album?: unknown;
  artistMbid?: unknown;
  artistId?: unknown;
  albumMbid?: unknown;
  releaseGroupMbid?: unknown;
  albumId?: unknown;
  trackMbid?: unknown;
  recordingMbid?: unknown;
  recordingId?: unknown;
  mbid?: unknown;
  releaseYear?: unknown;
  libraryTrackId?: unknown;
  libraryAlbumId?: unknown;
  year?: unknown;
  durationMs?: unknown;
  artistAliases?: unknown;
  reason?: unknown;
  releaseMbid?: unknown;
  trackNumber?: unknown;
  discNumber?: unknown;
}

type ImportedValue = ImportedTrack | string | number | boolean | unknown[] | null | undefined;

export const normalizeNameKey = (value: string | null | undefined) =>
  String(value || "")
    .trim()
    .toLowerCase();

export const reserveUniqueName = (
  reservedNames: Set<string>,
  baseName: string | null | undefined,
) => {
  const normalizedBase = String(baseName || "").trim() || "Flow";
  const baseKey = normalizeNameKey(normalizedBase);
  if (!reservedNames.has(baseKey)) {
    reservedNames.add(baseKey);
    return normalizedBase;
  }
  let index = 2;
  while (index < 10000) {
    const candidate = `${normalizedBase} ${index}`;
    const key = normalizeNameKey(candidate);
    if (!reservedNames.has(key)) {
      reservedNames.add(key);
      return candidate;
    }
    index += 1;
  }
  const fallback = `${normalizedBase} ${Date.now()}`;
  reservedNames.add(normalizeNameKey(fallback));
  return fallback;
};

export const reserveUniquePlaylistName = (
  playlists: readonly { name?: string | null }[] | null | undefined,
  baseName = "Playlist",
) =>
  reserveUniqueName(
    new Set((playlists ?? []).map((playlist) => normalizeNameKey(playlist.name)).filter(Boolean)),
    String(baseName || "").trim() || "Playlist",
  );

const normalizeDurationMs = (value: unknown) => {
  const numeric = Number(value);
  return value != null && Number.isFinite(numeric) ? Math.max(0, Math.round(numeric)) : null;
};

const normalizeArtistAliases = (aliases: unknown) =>
  Array.isArray(aliases) ? aliases.map((entry) => String(entry || "").trim()).filter(Boolean) : [];

const positiveInteger = (value: unknown) =>
  Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;

const albumPlacement = (track: ImportedTrack | null | undefined) => ({
  releaseMbid: String(track?.releaseMbid || "").trim() || null,
  trackNumber: positiveInteger(track?.trackNumber),
  discNumber: positiveInteger(track?.discNumber),
});

const firstNonEmpty = (...values: unknown[]) => {
  for (const value of values) {
    if (value != null) {
      const trimmed = String(value).trim();
      if (trimmed) return trimmed;
    }
  }
  return "";
};

const guestArtwork = (url: unknown) =>
  GUEST && typeof url === "string" ? { artworkUrl: url } : {};

export const normalizePlaylistTrackEntry = (track: ImportedValue) => {
  if (!track || typeof track !== "object" || Array.isArray(track)) return null;
  const artistName = firstNonEmpty(track.artistName, track.artist, track.artist_name);
  const trackName = firstNonEmpty(track.trackName, track.title, track.name, track.track);
  if (!artistName || !trackName) return null;
  return {
    artistName,
    trackName,
    ...guestArtwork(track.artworkUrl),
    albumName: firstNonEmpty(track.albumName, track.album) || null,
    artistMbid: firstNonEmpty(track.artistMbid, track.artistId) || null,
    albumMbid: firstNonEmpty(track.albumMbid, track.releaseGroupMbid, track.albumId) || null,
    trackMbid:
      firstNonEmpty(track.trackMbid, track.recordingMbid, track.recordingId, track.mbid) || null,
    releaseYear: firstNonEmpty(track.releaseYear, track.year) || null,
    durationMs: normalizeDurationMs(track.durationMs),
    artistAliases: normalizeArtistAliases(track.artistAliases),
    reason: track.reason ? String(track.reason).trim() : null,
    libraryTrackId: positiveInteger(track.libraryTrackId),
    libraryAlbumId: positiveInteger(track.libraryAlbumId),
    ...albumPlacement(track),
  };
};

const normalizeTrackDurationMs = (value: unknown) =>
  value != null && Number.isFinite(Number(value)) ? Number(value) : null;

interface StaticPlaylistTrackInput {
  artistName?: string;
  trackName?: string;
  albumName?: string;
  artistMbid?: string;
  albumMbid?: string;
  releaseMbid?: string | null;
  trackMbid?: string;
  releaseYear?: string | null;
  durationMs?: number | null;
  trackNumber?: number | null;
  discNumber?: number | null;
  reason?: string | null;
  libraryTrackId?: string | number | null;
  libraryAlbumId?: string | number | null;
}

const STATIC_TRACK_DEFAULTS = {
  artistName: "",
  trackName: "",
  albumName: "",
  artistMbid: "",
  albumMbid: "",
  releaseMbid: null,
  trackMbid: "",
  releaseYear: null,
  durationMs: null,
  trackNumber: null,
  discNumber: null,
  reason: null,
  libraryTrackId: null,
  libraryAlbumId: null,
  artistAliases: [] as string[],
};

export const buildStaticPlaylistTrackPayload = (input: StaticPlaylistTrackInput = {}) => ({
  ...STATIC_TRACK_DEFAULTS,
  ...input,
  releaseMbid: input.releaseMbid || null,
  releaseYear: input.releaseYear || null,
  durationMs: normalizeTrackDurationMs(input.durationMs),
  trackNumber: input.trackNumber || null,
  discNumber: input.discNumber || null,
});
