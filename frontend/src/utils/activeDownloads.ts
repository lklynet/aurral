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

const EMPTY_ACTIVE_DOWNLOADS: ActiveDownloads = { albums: [], artists: [], tracks: [] };

const normalizeName = (value: string | null | undefined) =>
  String(value || "")
    .trim()
    .toLocaleLowerCase();
const trackNameKey = (
  artistName: string | null | undefined,
  trackName: string | null | undefined,
) => {
  const artist = normalizeName(artistName);
  const track = normalizeName(trackName);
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

const recordingId = (track: ActiveDownloadTrack) =>
  normalizeName(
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
    return normalizeName(left.albumMbid) === normalizeName(right.albumMbid);
  const a = normalizeName(left.albumName ?? left.album);
  const b = normalizeName(right.albumName ?? right.album);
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
    indexJob(trackMbids, recordingId(job), job);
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
  const id = recordingId(track);
  const exact = id && index.trackMbids.get(id)?.find((job) => sameAlbum(track, job));
  if (exact && !("jobId" in exact)) return exact;
  const named = index.trackNames
    .get(titleKey(track))
    ?.find((job) => (!id || !recordingId(job)) && sameAlbum(track, job));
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
