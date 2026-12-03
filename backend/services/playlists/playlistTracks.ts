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
}

type PlaylistJob = PlaylistTrackInput & { id: string; createdAt?: unknown };

const positiveInteger = (value: unknown) =>
  Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;

export const normalizePlaylistTrack = (track: PlaylistTrackInput | null | undefined) => {
  if (!track || typeof track !== "object" || Array.isArray(track)) return null;
  const artistName = String(track.artistName ?? track.artist ?? track.artist_name ?? "").trim();
  const trackName = String(
    track.trackName ?? track.title ?? track.name ?? track.track ?? "",
  ).trim();
  if (!artistName || !trackName) return null;
  const albumName = String(track.albumName ?? track.album ?? "").trim();
  const artistMbid = String(track.artistMbid ?? track.artistId ?? "").trim();
  const albumMbid = String(track.albumMbid ?? track.releaseGroupMbid ?? track.albumId ?? "").trim();
  const trackMbid = String(
    track.trackMbid ?? track.recordingMbid ?? track.recordingId ?? track.mbid ?? "",
  ).trim();
  const releaseMbid = String(track.releaseMbid ?? "").trim();
  const releaseYear = String(track.releaseYear ?? track.year ?? "").trim();
  const durationMs =
    track.durationMs != null && Number.isFinite(Number(track.durationMs))
      ? Math.max(0, Math.round(Number(track.durationMs)))
      : null;
  const trackNumber = positiveInteger(track.trackNumber);
  const discNumber = positiveInteger(track.discNumber);
  const artistAliases = Array.isArray(track.artistAliases)
    ? track.artistAliases.map((entry) => String(entry || "").trim()).filter(Boolean)
    : [];
  const reason = String(track.reason ?? "").trim();
  const canonicalJobId = String(track.canonicalJobId ?? track.libraryJobId ?? "").trim();
  const libraryTrackId = positiveInteger(track.libraryTrackId);
  const libraryAlbumId = positiveInteger(track.libraryAlbumId);
  const membershipId = String(track.membershipId || "").trim();
  const addedByUserId = positiveInteger(track.addedByUserId);
  return {
    artistName,
    trackName,
    albumName: albumName || null,
    artistMbid: artistMbid || null,
    albumMbid: albumMbid || null,
    trackMbid: trackMbid || null,
    releaseYear: releaseYear || null,
    durationMs,
    artistAliases,
    reason: reason || null,
    ...(UUID_REGEX.test(releaseMbid) && { releaseMbid }),
    ...(trackNumber && { trackNumber }),
    ...(discNumber && { discNumber }),
    ...(canonicalJobId && { canonicalJobId }),
    ...(libraryTrackId && { libraryTrackId }),
    ...(libraryAlbumId && { libraryAlbumId }),
    ...(membershipId && { membershipId }),
    ...(addedByUserId && { addedByUserId }),
  };
};

export const buildPlaylistTrackIdentity = (track: PlaylistTrackInput | null | undefined) =>
  [
    String(track?.artistName || "")
      .trim()
      .toLowerCase(),
    String(track?.trackName || "")
      .trim()
      .toLowerCase(),
    String(track?.albumName || "")
      .trim()
      .toLowerCase(),
    String(track?.artistMbid || "").trim(),
    String(track?.albumMbid || "").trim(),
    String(track?.trackMbid || "").trim(),
    String(track?.releaseYear || "").trim(),
  ].join("\u0001");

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
  if (buildPlaylistTrackIdentity(left) === buildPlaylistTrackIdentity(right)) {
    return true;
  }
  const leftCore = buildCoreTrackIdentity(left);
  const rightCore = buildCoreTrackIdentity(right);
  return Boolean(leftCore) && leftCore === rightCore;
};

const sortJobsByCreatedAt = <T extends PlaylistJob>(jobs: T[] | null | undefined): T[] =>
  [...(Array.isArray(jobs) ? jobs : [])].sort((left, right) => {
    const leftCreated = Number(left?.createdAt || 0);
    const rightCreated = Number(right?.createdAt || 0);
    if (leftCreated !== rightCreated) return leftCreated - rightCreated;
    return String(left?.id || "").localeCompare(String(right?.id || ""));
  });

export const pairJobsWithPlaylistTracks = <T extends PlaylistJob>(
  jobs: T[] | null | undefined,
  tracks: PlaylistTrackInput[] | null | undefined,
) => {
  const unmatchedJobs = new Map(sortJobsByCreatedAt(jobs).map((job) => [job.id, job]));
  const trackList = Array.isArray(tracks) ? tracks : [];
  const pairedJobs = trackList.map((track) => {
    const key = String(track?.canonicalJobId || track?.membershipId || "");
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
