import type {
  LibraryDownloadRef,
  LibraryDownloadsChange,
} from "../../../backend/services/downloadJobs/libraryDownloadEvents.ts";
import type { InferResponseType } from "hono/client";
import type { libraryDownloadsClient } from "./api/clients/libraryDownloads.ts";

export interface ActiveDownloadTrack {
  id?: string | number | null;
  mbid?: string | null;
  trackMbid?: string | null;
  recordingId?: string | null;
  foreignRecordingId?: string | null;
  artistName?: string | null;
  artist?: string | null;
  trackName?: string | null;
  title?: string | null;
}

export interface ActiveJob {
  mbid: string | null;
  artistName: string | null;
  trackName: string | null;
  albumMbid: string | null;
  artistMbid: string | null;
  grouped: boolean;
}

type ActiveDownloadsList = InferResponseType<
  typeof libraryDownloadsClient.downloads.active.$get,
  200
>;

export interface ActiveDownloads {
  jobs: Map<string, ActiveJob>;
  version: number;
}

// `jobs` is mutated in place, so `version` is the only change replaceEqualDeep sees.
const next = (state: ActiveDownloads): ActiveDownloads => ({
  jobs: state.jobs,
  version: state.version + 1,
});

const OPTIMISTIC_PREFIX = "optimistic:";

export const createActiveDownloads = (): ActiveDownloads => ({ jobs: new Map(), version: 0 });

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

const toJob = (ref: LibraryDownloadRef): ActiveJob => ({
  mbid: ref.mbid ?? null,
  artistName: ref.artistName ?? null,
  trackName: ref.trackName ?? null,
  albumMbid: ref.albumMbid ?? null,
  artistMbid: ref.artistMbid ?? null,
  grouped: Boolean(ref.requestGroupId),
});

const sameJob = (left: ActiveJob, right: ActiveJob) =>
  left.mbid === right.mbid &&
  left.artistName === right.artistName &&
  left.trackName === right.trackName &&
  left.albumMbid === right.albumMbid &&
  left.artistMbid === right.artistMbid &&
  left.grouped === right.grouped;

const keepOptimistic = (jobs: Map<string, ActiveJob>, previous: ActiveDownloads | undefined) => {
  for (const [id, job] of previous?.jobs ?? []) {
    if (id.startsWith(OPTIMISTIC_PREFIX)) jobs.set(id, job);
  }
  return { jobs, version: 0 };
};

export const activeDownloadsFromRefs = (
  refs: Iterable<LibraryDownloadRef>,
  previous?: ActiveDownloads,
) => keepOptimistic(new Map([...refs].map((ref) => [ref.id, toJob(ref)] as const)), previous);

export const activeDownloadsFromList = (
  { albums, artists, tracks }: ActiveDownloadsList,
  previous?: ActiveDownloads,
) => {
  const jobs = new Map<string, ActiveJob>();
  const blank = { mbid: null, artistName: null, trackName: null };
  for (const albumMbid of albums) {
    jobs.set(`album:${albumMbid}`, { ...blank, albumMbid, artistMbid: null, grouped: true });
  }
  for (const artistMbid of artists) {
    jobs.set(`artist:${artistMbid}`, { ...blank, albumMbid: null, artistMbid, grouped: true });
  }
  for (const [index, track] of tracks.entries()) {
    jobs.set(`track:${index}`, { ...track, albumMbid: null, artistMbid: null, grouped: false });
  }
  return keepOptimistic(jobs, previous);
};

export const applyActiveDownloadsChange = (
  state: ActiveDownloads,
  change: Partial<LibraryDownloadsChange>,
): ActiveDownloads => {
  let changed = false;
  for (const id of change.finished ?? []) changed = state.jobs.delete(id) || changed;
  for (const ref of change.started ?? []) {
    const job = toJob(ref);
    const held = state.jobs.get(ref.id);
    if (held && sameJob(held, job)) continue;
    state.jobs.set(ref.id, job);
    changed = true;
  }
  return changed ? next(state) : state;
};

export const addOptimisticDownload = (
  state: ActiveDownloads,
  id: string,
  {
    albumMbid,
    artistMbid,
    track,
  }: { albumMbid?: string | null; artistMbid?: string | null; track?: ActiveDownloadTrack } = {},
): ActiveDownloads => {
  state.jobs.set(id, {
    mbid: track?.mbid ?? null,
    artistName: track?.artistName ?? null,
    trackName: track?.trackName ?? null,
    albumMbid: albumMbid ?? null,
    artistMbid: artistMbid ?? null,
    grouped: Boolean(albumMbid || artistMbid),
  });
  return next(state);
};

export const removeActiveDownload = (state: ActiveDownloads, id: string): ActiveDownloads =>
  state.jobs.delete(id) ? next(state) : state;

const indexes = new WeakMap<ActiveDownloads, ReturnType<typeof buildIndex>>();

const buildIndex = (state: ActiveDownloads) => {
  const albums = new Set<string>();
  const artists = new Set<string>();
  const trackMbids = new Set<string>();
  const trackNames = new Set<string>();
  for (const job of state.jobs.values()) {
    if (job.grouped && job.albumMbid) albums.add(job.albumMbid);
    if (job.grouped && job.artistMbid) artists.add(job.artistMbid);
    if (job.mbid) trackMbids.add(job.mbid);
    const key = trackNameKey(job.artistName, job.trackName);
    if (key) trackNames.add(key);
  }
  return { albums, artists, trackMbids, trackNames };
};

const indexOf = (state: ActiveDownloads) => {
  let index = indexes.get(state);
  if (!index) {
    index = buildIndex(state);
    indexes.set(state, index);
  }
  return index;
};

export const isAlbumDownloading = (state: ActiveDownloads, albumMbid: string | null | undefined) =>
  Boolean(albumMbid) && indexOf(state).albums.has(String(albumMbid));

export const isArtistDownloading = (
  state: ActiveDownloads,
  artistMbid: string | null | undefined,
) => Boolean(artistMbid) && indexOf(state).artists.has(String(artistMbid));

const MBID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isTrackDownloading = (
  state: ActiveDownloads,
  track: ActiveDownloadTrack | null | undefined,
) => {
  if (!track) return false;
  const { trackMbids, trackNames } = indexOf(state);
  const mbids: (string | number | null | undefined)[] = [
    track.trackMbid,
    track.mbid,
    track.recordingId,
    track.foreignRecordingId,
  ];
  if (MBID_PATTERN.test(String(track.id || ""))) mbids.push(track.id);
  return (
    mbids.some((mbid) => mbid && trackMbids.has(String(mbid))) ||
    trackNames.has(trackNameKey(track.artistName ?? track.artist, track.trackName ?? track.title))
  );
};

export const hasActiveDownloads = (state: ActiveDownloads | null | undefined) =>
  Boolean(state && state.jobs.size > 0);
