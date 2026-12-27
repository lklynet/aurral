export interface ActiveDownloadTrack {
  id?: string | number | null;
  mbid?: string | null;
  trackMbid?: string | null;
  recordingId?: string | null;
  foreignRecordingId?: string | null;
  artistName?: string | null;
  artistMbid?: string | null;
  releaseMbid?: string | null;
  durationMs?: number | null;
  artist?: string | null;
  albumMbid?: string | null;
  albumName?: string | null;
  album?: string | null;
  trackName?: string | null;
  title?: string | null;
}

type InFlight = ActiveDownloadTrack & { status?: "pending" | "downloading" };
type Issue = ActiveDownloadTrack & { status: "failed" | "blocked"; jobId: string | null };
export type DownloadStatus = "pending" | "downloading" | Issue["status"] | "submitting";

export interface ActiveDownloads {
  albums: string[];
  artists: string[];
  tracks: InFlight[];
  issues?: Issue[];
}

export const EMPTY_ACTIVE_DOWNLOADS: ActiveDownloads = { albums: [], artists: [], tracks: [] };

export const normalizeDownloadKey = (value: string | null | undefined) =>
  String(value || "")
    .trim()
    .toLocaleLowerCase();

const trackNameKey = (
  artistName: string | null | undefined,
  trackName: string | null | undefined,
) => {
  const artist = normalizeDownloadKey(artistName);
  const track = normalizeDownloadKey(trackName);
  return artist && track ? `${artist}\u0000${track}` : "";
};

export const normalizeActiveDownloads = (
  data: Partial<ActiveDownloads> | null | undefined,
): ActiveDownloads => ({
  albums: Array.isArray(data?.albums) ? data.albums : [],
  artists: Array.isArray(data?.artists) ? data.artists : [],
  tracks: Array.isArray(data?.tracks) ? data.tracks : [],
  issues: data?.issues,
});

const MBID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const trackRecordingId = (track: ActiveDownloadTrack) =>
  normalizeDownloadKey(
    track.trackMbid ||
      track.mbid ||
      track.recordingId ||
      track.foreignRecordingId ||
      (typeof track.id === "string" && MBID_PATTERN.test(track.id) ? track.id : null),
  );

const titleKey = (track: ActiveDownloadTrack) =>
  trackNameKey(track.artistName ?? track.artist, track.trackName ?? track.title);

function sameAlbum(left: ActiveDownloadTrack, right: ActiveDownloadTrack) {
  if (left.albumMbid && right.albumMbid)
    return normalizeDownloadKey(left.albumMbid) === normalizeDownloadKey(right.albumMbid);
  const a = normalizeDownloadKey(left.albumName ?? left.album);
  const b = normalizeDownloadKey(right.albumName ?? right.album);
  return !a || !b || a === b;
}

type Job = Issue | (InFlight & { status: "pending" | "downloading" });

function indexJob(map: Map<string, Job[]>, key: string, job: Job) {
  if (!key) return;
  const entries = map.get(key);
  if (entries) entries.push(job);
  else map.set(key, [job]);
}

export const indexActiveDownloads = (
  data: Partial<ActiveDownloads> | null | undefined = EMPTY_ACTIVE_DOWNLOADS,
) => {
  const active = normalizeActiveDownloads(data);
  const trackMbids = new Map<string, Job[]>();
  const trackNames = new Map<string, Job[]>();
  const add = (job: Job) => {
    indexJob(trackMbids, trackRecordingId(job), job);
    indexJob(trackNames, titleKey(job), job);
  };
  for (const track of active.tracks) add({ ...track, status: track.status ?? "pending" });
  active.issues?.forEach(add);
  return {
    albums: new Set(active.albums.map(String)),
    artists: new Set(active.artists.map(String)),
    trackMbids,
    trackNames,
  };
};

type ActiveDownloadIndex = ReturnType<typeof indexActiveDownloads>;

export const isAlbumDownloading = (
  index: ActiveDownloadIndex,
  albumMbid: string | null | undefined,
) => Boolean(albumMbid) && index.albums.has(String(albumMbid));

export const isArtistDownloading = (
  index: ActiveDownloadIndex,
  artistMbid: string | null | undefined,
) => Boolean(artistMbid) && index.artists.has(String(artistMbid));

export function trackDownload(
  index: ActiveDownloadIndex,
  track: ActiveDownloadTrack | null | undefined,
) {
  if (!track) return;
  const id = trackRecordingId(track);
  const exact = id && index.trackMbids.get(id)?.find((job) => sameAlbum(track, job));
  if (exact && !("jobId" in exact)) return exact;
  const named = index.trackNames
    .get(titleKey(track))
    ?.find((job) => (!id || !trackRecordingId(job)) && sameAlbum(track, job));
  return named && !("jobId" in named) ? named : exact || named;
}

export const isTrackDownloading = (
  index: ActiveDownloadIndex,
  track: ActiveDownloadTrack | null | undefined,
) => {
  const status = trackDownload(index, track)?.status;
  return status === "pending" || status === "downloading";
};

export const hasActiveDownloads = (data: Partial<ActiveDownloads> | null | undefined) => {
  const active = normalizeActiveDownloads(data);
  return active.albums.length > 0 || active.artists.length > 0 || active.tracks.length > 0;
};

export const ACTIVE_DOWNLOAD_POLL_MS = 5_000;

// While the socket is connected the server says when the active list changed,
// so polling it again would repeat the work the signal just saved. Without the
// socket, the poll is the only way to see a download start or finish.
export const activeDownloadsPollInterval = (socketConnected: boolean, active: boolean) =>
  socketConnected || !active ? false : ACTIVE_DOWNLOAD_POLL_MS;

// A polled query pauses while the tab is hidden, so a pushed change must not
// refetch there either. The query stays stale and the focus refetch catches up.
export const shouldRefetchActiveDownloads = (visibilityState: string) =>
  visibilityState !== "hidden";

export const addActiveDownload = (
  data: Partial<ActiveDownloads> | null | undefined,
  {
    albumMbid,
    artistMbid,
    track,
  }: { albumMbid?: string | null; artistMbid?: string | null; track?: ActiveDownloadTrack } = {},
) => {
  const active = normalizeActiveDownloads(data);
  return {
    albums: albumMbid ? [...new Set([...active.albums, albumMbid])] : active.albums,
    artists: artistMbid ? [...new Set([...active.artists, artistMbid])] : active.artists,
    tracks: track ? [track, ...active.tracks] : active.tracks,
    issues: active.issues,
  };
};

export interface ScopedDownloadTargets {
  albums: string[];
  artists: string[];
  trackMbids: string[];
  trackNames: string[];
}

const MAX_RETAINED_ENTRIES = 200;

export function buildScopedDownloadBatches(
  targets: ScopedDownloadTargets,
  maxTargets: number,
): ScopedDownloadTargets[] {
  const maxLength = Math.max(
    targets.albums.length,
    targets.artists.length,
    targets.trackMbids.length,
    targets.trackNames.length,
  );
  if (maxLength <= maxTargets) return [targets];
  const batches: ScopedDownloadTargets[] = [];
  for (let offset = 0; offset < maxLength; offset += maxTargets) {
    batches.push({
      albums: targets.albums.slice(offset, offset + maxTargets),
      artists: targets.artists.slice(offset, offset + maxTargets),
      trackMbids: targets.trackMbids.slice(offset, offset + maxTargets),
      trackNames: targets.trackNames.slice(offset, offset + maxTargets),
    });
  }
  return batches;
}

const dedupeKeyForTrack = (track: InFlight | Issue) =>
  [
    "jobId" in track ? (track.jobId ?? "") : "",
    track.status ?? "",
    trackRecordingId(track),
    normalizeDownloadKey(track.artistName ?? track.artist),
    normalizeDownloadKey(track.trackName ?? track.title),
    normalizeDownloadKey(track.albumMbid),
    normalizeDownloadKey(track.albumName ?? track.album),
  ].join("\u0000");

function dedupeTrackEntries<Entry extends InFlight | Issue>(entries: readonly Entry[]): Entry[] {
  const seen = new Set<string>();
  const result: Entry[] = [];
  for (const entry of entries) {
    const key = dedupeKeyForTrack(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(entry);
  }
  return result;
}

export function combineScopedDownloads(responses: readonly ActiveDownloads[]): ActiveDownloads {
  if (responses.length === 1 && responses[0]) return responses[0];
  const albums = new Set<string>();
  const artists = new Set<string>();
  const tracks: InFlight[] = [];
  const issues: Issue[] = [];
  for (const response of responses) {
    for (const album of response.albums) albums.add(album);
    for (const artist of response.artists) artists.add(artist);
    tracks.push(...response.tracks);
    if (response.issues) issues.push(...response.issues);
  }
  return {
    albums: [...albums],
    artists: [...artists],
    tracks: dedupeTrackEntries(tracks),
    issues: dedupeTrackEntries(issues),
  };
}

function entryMatchesQueriedTracks(
  entry: ActiveDownloadTrack,
  trackMbids: ReadonlySet<string>,
  trackNames: ReadonlySet<string>,
) {
  const mbid = trackRecordingId(entry);
  const name = normalizeDownloadKey(entry.trackName ?? entry.title);
  return Boolean((mbid && trackMbids.has(mbid)) || (name && trackNames.has(name)));
}

/**
 * Merges a scoped response into previously retained download state so
 * navigating away and back (e.g. Album -> Artist -> Album) keeps known active
 * indicators without a flash while the background POST revalidates.
 */
export function mergeScopedDownloads(
  previous: Partial<ActiveDownloads> | null | undefined,
  fetched: ActiveDownloads,
  queried: ScopedDownloadTargets,
  pruneUnwatched: boolean,
): ActiveDownloads {
  if (pruneUnwatched || !previous) return fetched;
  const prev = normalizeActiveDownloads(previous);
  const albumSet = new Set(queried.albums);
  const artistSet = new Set(queried.artists);
  const trackMbidSet = new Set(queried.trackMbids);
  const trackNameSet = new Set(queried.trackNames);

  const keptAlbums = prev.albums
    .filter((id) => !albumSet.has(normalizeDownloadKey(id)))
    .slice(0, MAX_RETAINED_ENTRIES);
  const keptArtists = prev.artists
    .filter((id) => !artistSet.has(normalizeDownloadKey(id)))
    .slice(0, MAX_RETAINED_ENTRIES);
  const keptTracks = prev.tracks
    .filter((track) => !entryMatchesQueriedTracks(track, trackMbidSet, trackNameSet))
    .slice(0, MAX_RETAINED_ENTRIES);
  const keptIssues = (prev.issues ?? [])
    .filter((issue) => !entryMatchesQueriedTracks(issue, trackMbidSet, trackNameSet))
    .slice(0, MAX_RETAINED_ENTRIES);

  return {
    albums: [...new Set([...fetched.albums, ...keptAlbums])],
    artists: [...new Set([...fetched.artists, ...keptArtists])],
    tracks: dedupeTrackEntries([...fetched.tracks, ...keptTracks]),
    issues: dedupeTrackEntries([...(fetched.issues ?? []), ...keptIssues]),
  };
}
