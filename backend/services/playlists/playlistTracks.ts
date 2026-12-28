import { UUID_REGEX } from "../../../lib/uuid.ts";

export interface PlaylistTrackInput {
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
  releaseMbid?: unknown;
  releaseYear?: unknown;
  year?: unknown;
  durationMs?: unknown;
  trackNumber?: unknown;
  discNumber?: unknown;
  artistAliases?: unknown;
  reason?: unknown;
  canonicalJobId?: unknown;
  libraryJobId?: unknown;
  libraryTrackId?: unknown;
  libraryAlbumId?: unknown;
  membershipId?: unknown;
  addedByUserId?: unknown;
  addedAt?: unknown;
  sourceAddedAt?: unknown;
  sourceVideoId?: unknown;
  sourceMetadata?: unknown;
}

/** Date an import source reports for a track, or "unknown" when the source knows none. */
export type SourceAddedAt = number | "unknown";

type PlaylistJob = PlaylistTrackInput & { id: string; createdAt?: unknown };

const positiveInteger = (value: unknown) =>
  Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;

/** Reads a source date in Unix ms; a missing, unreadable or epoch (1970-01-01) date is unknown. */
export const toSourceAddedAt = (date: number): SourceAddedAt => positiveInteger(date) ?? "unknown";

const firstText = (...values: unknown[]) => {
  for (const value of values) {
    if (value != null) return String(value).trim();
  }
  return "";
};

const normalizeDurationMs = (value: unknown) => {
  if (value == null) return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.max(0, Math.round(numeric)) : null;
};

const normalizeAddedDates = (track: PlaylistTrackInput) => {
  const addedAt = positiveInteger(track.addedAt);
  const sourceAddedAt: SourceAddedAt | null =
    track.sourceAddedAt === "unknown" ? "unknown" : positiveInteger(track.sourceAddedAt);
  return { ...(addedAt && { addedAt }), ...(sourceAddedAt && { sourceAddedAt }) };
};

const normalizeOptionalTrackExtras = (track: PlaylistTrackInput) => {
  const releaseMbid = firstText(track.releaseMbid);
  const trackNumber = positiveInteger(track.trackNumber);
  const discNumber = positiveInteger(track.discNumber);
  const canonicalJobId = firstText(track.canonicalJobId, track.libraryJobId);
  const libraryTrackId = positiveInteger(track.libraryTrackId);
  const libraryAlbumId = positiveInteger(track.libraryAlbumId);
  const membershipId = String(track.membershipId || "").trim();
  const addedByUserId = positiveInteger(track.addedByUserId);
  const sourceVideoId = normalizedSourceVideoId(track.sourceVideoId);
  const sourceMetadata = normalizeSourceMetadata(track.sourceMetadata);
  return {
    ...(UUID_REGEX.test(releaseMbid) && { releaseMbid }),
    ...(trackNumber && { trackNumber }),
    ...(discNumber && { discNumber }),
    ...(canonicalJobId && { canonicalJobId }),
    ...(libraryTrackId && { libraryTrackId }),
    ...(libraryAlbumId && { libraryAlbumId }),
    ...(membershipId && { membershipId }),
    ...(addedByUserId && { addedByUserId }),
    ...(sourceVideoId && { sourceVideoId }),
    ...(sourceMetadata && { sourceMetadata }),
    ...normalizeAddedDates(track),
  };
};

const normalizeArtistAliases = (value: unknown) =>
  Array.isArray(value) ? value.map((entry) => String(entry || "").trim()).filter(Boolean) : [];

const YOUTUBE_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

export type PlaylistTrackSourceMetadata = {
  title?: string | null;
  channel?: string | null;
  albumName?: string | null;
  durationMs?: number | null;
  thumbnailUrl?: string | null;
};

const isMetadataRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export const normalizeSourceMetadata = (value: unknown): PlaylistTrackSourceMetadata | null => {
  let raw = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isMetadataRecord(raw)) return null;
  const record = raw;
  const text = (key: string) => {
    const entry = record[key];
    return typeof entry === "string" && entry.trim() ? entry.trim().slice(0, 300) : null;
  };
  const title = text("title");
  const channel = text("channel");
  const albumName = text("albumName");
  const thumbnailUrl = text("thumbnailUrl");
  const duration = Number(record.durationMs);
  return {
    ...(title && { title }),
    ...(channel && { channel }),
    ...(albumName && { albumName }),
    ...(Number.isFinite(duration) && duration > 0 && { durationMs: Math.round(duration) }),
    ...(thumbnailUrl && { thumbnailUrl }),
  };
};

export const normalizedSourceVideoId = (value: unknown) => {
  const text = firstText(value);
  return YOUTUBE_VIDEO_ID.test(text) ? text : null;
};

export const normalizePlaylistTrack = (track: PlaylistTrackInput | null | undefined) => {
  if (!track || typeof track !== "object" || Array.isArray(track)) return null;
  const artistName = firstText(track.artistName, track.artist, track.artist_name);
  const trackName = firstText(track.trackName, track.title, track.name, track.track);
  if (!artistName || !trackName) return null;
  return {
    artistName,
    trackName,
    albumName: firstText(track.albumName, track.album) || null,
    artistMbid: firstText(track.artistMbid, track.artistId) || null,
    albumMbid: firstText(track.albumMbid, track.releaseGroupMbid, track.albumId) || null,
    trackMbid:
      firstText(track.trackMbid, track.recordingMbid, track.recordingId, track.mbid) || null,
    releaseYear: firstText(track.releaseYear, track.year) || null,
    durationMs: normalizeDurationMs(track.durationMs),
    artistAliases: normalizeArtistAliases(track.artistAliases),
    reason: firstText(track.reason) || null,
    ...normalizeOptionalTrackExtras(track),
  };
};

const normalizedField = (value: unknown, lowercase = false) => {
  const trimmed = String(value || "").trim();
  return lowercase ? trimmed.toLowerCase() : trimmed;
};

export const buildPlaylistTrackIdentity = (track: PlaylistTrackInput | null | undefined) => {
  if (!track) return "\u0001\u0001\u0001\u0001\u0001\u0001";
  const sourceVideoId = normalizedSourceVideoId(track.sourceVideoId);
  if (sourceVideoId) return `source:youtube:${sourceVideoId}`;
  return [
    normalizedField(track.artistName, true),
    normalizedField(track.trackName, true),
    normalizedField(track.albumName, true),
    normalizedField(track.artistMbid),
    normalizedField(track.albumMbid),
    normalizedField(track.trackMbid),
    normalizedField(track.releaseYear),
  ].join("\u0001");
};

export const buildImportTrackIdentity = (track: PlaylistTrackInput | null | undefined) =>
  [track?.artistName, track?.trackName, track?.albumName]
    .map((value) =>
      String(value || "")
        .trim()
        .toLowerCase(),
    )
    .join("\u0001");

export const buildCoreTrackIdentity = (track: PlaylistTrackInput | null | undefined) => {
  const artistName = String(track?.artistName || "")
    .trim()
    .toLowerCase();
  const trackName = String(track?.trackName || "")
    .trim()
    .toLowerCase();
  if (!artistName || !trackName) return "";
  return `${artistName}\u0001${trackName}`;
};

export function recordingsConflict(
  left: PlaylistTrackInput | null | undefined,
  right: PlaylistTrackInput | null | undefined,
) {
  const leftMbid = typeof left?.trackMbid === "string" ? left.trackMbid.trim().toLowerCase() : "";
  const rightMbid =
    typeof right?.trackMbid === "string" ? right.trackMbid.trim().toLowerCase() : "";
  return Boolean(leftMbid && rightMbid && leftMbid !== rightMbid);
}

export const tracksShareMembership = (
  left: PlaylistTrackInput | null | undefined,
  right: PlaylistTrackInput | null | undefined,
) => {
  if (recordingsConflict(left, right)) return false;
  const leftVideoId = normalizedSourceVideoId(left?.sourceVideoId);
  const rightVideoId = normalizedSourceVideoId(right?.sourceVideoId);
  if (leftVideoId || rightVideoId) return Boolean(leftVideoId && leftVideoId === rightVideoId);
  if (buildPlaylistTrackIdentity(left) === buildPlaylistTrackIdentity(right)) {
    return true;
  }
  const leftCore = buildCoreTrackIdentity(left);
  const rightCore = buildCoreTrackIdentity(right);
  return Boolean(leftCore) && leftCore === rightCore;
};

const sortJobsByCreatedAt = <T extends PlaylistJob>(jobs: T[] | null | undefined): T[] =>
  [...(Array.isArray(jobs) ? jobs : [])].sort((left, right) => {
    const leftCreated = Number(left.createdAt || 0);
    const rightCreated = Number(right.createdAt || 0);
    if (leftCreated !== rightCreated) return leftCreated - rightCreated;
    return String(left.id || "").localeCompare(String(right.id || ""));
  });

export const pairJobsWithPlaylistTracks = <T extends PlaylistJob>(
  jobs: T[] | null | undefined,
  tracks: PlaylistTrackInput[] | null | undefined,
) => {
  const unmatchedJobs = new Map(sortJobsByCreatedAt(jobs).map((job) => [job.id, job]));
  const trackList = Array.isArray(tracks) ? tracks : [];
  const pairedJobs = trackList.map((track) => {
    const key = String(track.canonicalJobId || track.membershipId || "");
    const job = unmatchedJobs.get(key);
    if (!job || recordingsConflict(job, track)) return null;
    unmatchedJobs.delete(job.id);
    return job;
  });

  if (unmatchedJobs.size && pairedJobs.includes(null)) {
    const byIdentity = new Map<string, Set<T>>();
    const byCore = new Map<string, Set<T>>();
    const index = (map: Map<string, Set<T>>, key: string, job: T) => {
      const entries = map.get(key);
      if (entries) entries.add(job);
      else map.set(key, new Set([job]));
    };
    for (const job of unmatchedJobs.values()) {
      index(byIdentity, buildPlaylistTrackIdentity(job), job);
      index(byCore, buildCoreTrackIdentity(job), job);
    }
    trackList.forEach((track, trackIndex) => {
      if (pairedJobs[trackIndex]) return;
      const exact = byIdentity.get(buildPlaylistTrackIdentity(track))?.values().next().value;
      let matched = exact;
      if (!matched) {
        for (const job of byCore.get(buildCoreTrackIdentity(track)) ?? []) {
          if (!tracksShareMembership(job, track)) continue;
          matched = job;
          break;
        }
      }
      if (!matched) return;
      pairedJobs[trackIndex] = matched;
      unmatchedJobs.delete(matched.id);
      byIdentity.get(buildPlaylistTrackIdentity(matched))?.delete(matched);
      byCore.get(buildCoreTrackIdentity(matched))?.delete(matched);
    });
  }
  return [
    ...pairedJobs.flatMap((job, trackIndex) => (job ? [{ job, trackIndex }] : [])),
    ...Array.from(unmatchedJobs.values(), (job) => ({ job, trackIndex: -1 })),
  ];
};

export const orderJobsByPlaylistTracks = <T extends PlaylistJob>(
  jobs: T[] | null | undefined,
  tracks: PlaylistTrackInput[] | null | undefined,
) => pairJobsWithPlaylistTracks(jobs, tracks).map(({ job }) => job);

export const dedupePlaylistTracks = (tracks: PlaylistTrackInput[] | null | undefined) => {
  const seen = new Set();
  const uniqueTracks = [];
  for (const track of Array.isArray(tracks) ? tracks : []) {
    const normalizedTrack = normalizePlaylistTrack(track);
    if (!normalizedTrack) continue;
    const identity = `${buildPlaylistTrackIdentity(normalizedTrack)}\u0001${normalizedTrack.membershipId || ""}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    uniqueTracks.push(normalizedTrack);
  }
  return uniqueTracks;
};

export const filterMissingPlaylistTracks = (
  existingTracks: PlaylistTrackInput[] | null | undefined,
  incomingTracks: PlaylistTrackInput[] | null | undefined,
) => {
  const seen = new Set(
    dedupePlaylistTracks(existingTracks).map((track) => buildPlaylistTrackIdentity(track)),
  );
  const missingTracks = [];
  for (const track of Array.isArray(incomingTracks) ? incomingTracks : []) {
    const normalizedTrack = normalizePlaylistTrack(track);
    if (!normalizedTrack) continue;
    const identity = buildPlaylistTrackIdentity(normalizedTrack);
    if (seen.has(identity)) continue;
    seen.add(identity);
    missingTracks.push(normalizedTrack);
  }
  return missingTracks;
};

export type PlaylistTrack = NonNullable<ReturnType<typeof normalizePlaylistTrack>>;

export const excludedPlaylistEntry = (
  position: number,
  stat: "unavailable" | "podcast" | "incomplete",
  trackName?: string | null,
) => ({
  kind: "excluded" as const,
  stat,
  entry:
    trackName !== undefined
      ? { position, reason: stat, trackName: trackName || null }
      : { position, reason: stat },
});
