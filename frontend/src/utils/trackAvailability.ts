import { deezerPreviewSearchPath } from "../../../lib/deezerPreview.ts";

export type PlaylistTrackStatus =
  | "pending"
  | "downloading"
  | "cancel_requested"
  | "cancelled"
  | "done"
  | "failed"
  | "blocked"
  | "saved";

export interface PlaylistTrack {
  id: string;
  trackName?: string | null;
  status: PlaylistTrackStatus;
  streamUrl?: string | null;
  qualityOwned?: boolean;
  qualityState?: string | null;
  libraryOwned?: boolean;
  libraryTrackId?: number | string | null;
  libraryAlbumId?: number | string | null;
  isPreview?: boolean;
}

export const isPlaylistPreview = (track: { status?: PlaylistTrackStatus; isPreview?: boolean }) =>
  track.status === "saved" || track.isPreview === true;

export const canPlayTrack = (track: PlaylistTrack) =>
  (track.status === "done" || isPlaylistPreview(track)) && Boolean(track.streamUrl);

export function withSyncedPreviews<
  T extends PlaylistTrack & {
    artistName: string;
    durationMs?: number | null;
  },
>(tracks: readonly T[], resolve: (path: string) => string) {
  return tracks.map((track): T & { isPreview?: boolean; streamUrl?: string | null } => {
    const { status, artistName, trackName, durationMs } = track;
    if (!artistName || !trackName || !["pending", "downloading", "failed"].includes(status))
      return track;
    return {
      ...track,
      isPreview: true,
      streamUrl: resolve(deezerPreviewSearchPath(artistName, trackName, durationMs)),
    };
  });
}

export function playlistQueue<T extends PlaylistTrack>(
  tracks: readonly T[],
  filter?: "owned" | "previews",
) {
  return tracks.filter(
    (track) =>
      canPlayTrack(track) && (!filter || isPlaylistPreview(track) === (filter === "previews")),
  );
}

export const formatTrackTotal = (count: number) => `${count} ${count === 1 ? "track" : "tracks"}`;

export function flowPlaybackCounts({
  total,
  done,
  saved = 0,
}: {
  total: number;
  done: number;
  saved?: number;
}) {
  return { full: done, previews: saved, unavailable: total - done - saved };
}

export function playlistPlaybackCounts(tracks: readonly PlaylistTrack[]) {
  let full = 0;
  let previews = 0;
  for (const track of tracks) {
    if (!canPlayTrack(track)) continue;
    if (isPlaylistPreview(track)) previews++;
    else full++;
  }
  return { full, previews, unavailable: tracks.length - full - previews };
}

export function getTrackAvailability(track: PlaylistTrack) {
  if (track.isPreview && !track.streamUrl) return { status: "failed", label: "No preview" };
  if (track.status === "done" && track.streamUrl) return { status: "done", label: "Available" };
  if (track.status === "pending") return { status: "pending", label: "Queued" };
  if (track.status === "downloading") return { status: "downloading", label: "Downloading" };
  if (track.status === "blocked") return { status: "blocked", label: "Needs review" };
  if (track.status === "saved") return { status: "pending", label: "Not downloaded" };
  return { status: "failed", label: "Missing" };
}

// A flow row that plays one of the Library's own files is that Library song,
// so it is re-searched and replaced through the Library, never the flow.
export function flowLibraryFile(track: PlaylistTrack, source: "playlist" | "flow") {
  if (source !== "flow" || track.status !== "done" || track.qualityOwned !== true) return null;
  if (track.libraryTrackId == null || track.libraryAlbumId == null) return null;
  return { trackId: track.libraryTrackId, albumId: track.libraryAlbumId };
}

export function getTrackSearchAction(
  track: PlaylistTrack,
  source: "playlist" | "flow" = "playlist",
) {
  if (track.status === "failed" || track.status === "saved") return "research";
  if (source === "playlist" && track.status === "cancelled") return "research";
  if (track.status !== "done" || track.isPreview) return null;
  if (source === "playlist" && !track.streamUrl) return "research";
  return offersUpgrade(track, source) ? "upgrade" : null;
}

const offersUpgrade = (track: PlaylistTrack, source: "playlist" | "flow") =>
  track.qualityOwned === true &&
  track.qualityState !== "preferred" &&
  !flowLibraryFile(track, source);

export function shouldShowAddToLibrary(
  track: PlaylistTrack | null | undefined,
  onAddToLibrary: unknown,
) {
  return typeof onAddToLibrary === "function" && track?.libraryOwned !== true;
}
