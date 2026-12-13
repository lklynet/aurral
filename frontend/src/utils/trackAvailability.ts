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
  isPreview?: boolean;
}

export const canPlayTrack = (track: PlaylistTrack) =>
  (track.status === "done" || track.status === "saved") && Boolean(track.streamUrl);

export const isPlaylistPreview = (track: { status?: PlaylistTrackStatus; isPreview?: boolean }) =>
  track.status === "saved" || track.isPreview === true;

export function playlistQueue<T extends PlaylistTrack>(tracks: readonly T[], previews = false) {
  return tracks.filter((track) => canPlayTrack(track) && isPlaylistPreview(track) === previews);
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

export function getTrackSearchAction(
  track: PlaylistTrack,
  source: "playlist" | "flow" = "playlist",
) {
  if (track.status === "failed" || track.status === "saved") return "research";
  if (source === "playlist" && track.status === "cancelled") return "research";
  if (track.status !== "done" || track.isPreview) return null;
  if (source === "playlist" && !track.streamUrl) return "research";
  return track.qualityOwned === true && track.qualityState !== "preferred" ? "upgrade" : null;
}

export function shouldShowAddToLibrary(
  track: PlaylistTrack | null | undefined,
  onAddToLibrary: unknown,
) {
  return typeof onAddToLibrary === "function" && track?.libraryOwned !== true;
}
