import { useMemo, useState } from "react";
import { parseResponse, type InferResponseType } from "hono/client";
import ArtworkImage from "../../components/ArtworkImage";
import { friendLibrariesQueryKeys } from "../../hooks/useFriendLibraries.ts";
import { useWebSocketChannel } from "../../hooks/useWebSocket";
import { queryClient, queryKeys } from "../../queryClient.ts";
import { libraryClient } from "../../utils/api/clients/library.ts";
import { clearLibraryPageCache } from "../../utils/api/endpoints/library.ts";
import { EMPTY_LIBRARY } from "../../utils/libraryPageData.ts";
import { libraryPreviewData, libraryPreviewFavorites } from "../../utils/libraryPreviewData";
import type { LibraryViewData } from "../../utils/libraryViewQuery.ts";
import type { WebSocketChannelMessage } from "../../../../backend/services/websocketService.ts";
import type { LibraryAlbum, LibraryArtist, LibraryTrack } from "../../utils/libraryPageData.ts";

export type LibraryPageTrack = LibraryTrack & {
  durationMs?: number | null;
  albumName?: string | null;
};

export type LibraryEntityByKind = {
  artist: LibraryArtist;
  album: LibraryAlbum;
  track: LibraryPageTrack;
};

export type LibraryTarget = {
  [Kind in keyof LibraryEntityByKind]: { kind: Kind; entity: LibraryEntityByKind[Kind] };
}[keyof LibraryEntityByKind];

export type LibraryRemoval = LibraryTarget;

export type TrackDownloadState = { jobId: string | null; status: string };

export const text = (value: unknown) => String(value || "").trim();

export const isAlbumArtistCredit = (
  track: LibraryTrack,
  artist: LibraryArtist | null | undefined,
) =>
  !text(track.artistName) ||
  text(track.artistName).toLowerCase() === text(artist?.name).toLowerCase();

export const trackDurationMs = (track: LibraryPageTrack) => {
  const fileDurationMs = track.files.find((file) => Number(file.durationMs) > 0)?.durationMs;
  if (fileDurationMs != null) return fileDurationMs;
  if (Number(track.durationMs) > 0) return track.durationMs;
  const metadataDurationMs = Number(track.metadata?.durationMs);
  if (metadataDurationMs > 0) return metadataDurationMs;
  const metadataDurationSeconds = Number(track.metadata?.duration);
  return metadataDurationSeconds > 0 ? Math.round(metadataDurationSeconds * 1000) : null;
};

export const formatDuration = (durationMs: number | null | undefined) => {
  const seconds = Math.max(0, Math.floor(Number(durationMs || 0) / 1000));
  if (!seconds) return "";
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
};

export const formatAlbumDuration = (durationMs: number) => {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return "";
  const totalSeconds = Math.floor(durationMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  if (hours > 0) return `${hours} hr ${minutes} min`;
  return `${minutes} min`;
};

export const TRACK_DOWNLOAD_ACTIVE_STATUSES = new Set([
  "submitting",
  "pending",
  "processing",
  "searching",
  "downloading",
  "moving",
  "blocked",
  "completed",
]);

const DIRECT_ACTIVITY_STATUS: Partial<Record<string, string>> = {
  failed: "failed",
  cancelled: "cancelled",
  completed: "completed",
  unchanged: "completed",
  blocked: "blocked",
};

export const activityDownloadStatus = (
  request: { status?: string; statusLabel?: unknown } | null | undefined,
) => {
  const direct = request?.status ? DIRECT_ACTIVITY_STATUS[request.status] : undefined;
  if (direct) return direct;
  const label = text(request?.statusLabel).toLocaleLowerCase();
  if (label.includes("download")) return "downloading";
  if (label.includes("moving")) return "moving";
  return request?.status === "pending" ? "pending" : "searching";
};

export const trackDownloadIdentity = (track: LibraryPageTrack, fallbackTitle = "") =>
  String(track.id || track.mbid || track.title || fallbackTitle);

export const sameTrackText = (left: unknown, right: unknown) => {
  const first = text(left).toLocaleLowerCase();
  const second = text(right).toLocaleLowerCase();
  return Boolean(first) && Boolean(second) && first === second;
};

export const hasMbid = (
  artist: LibraryArtist | null | undefined,
): artist is LibraryArtist & { mbid: string } => Boolean(artist?.mbid);

const COVER_DEFAULTS = {
  round: false,
  compact: false,
  thumbnail: true,
  loading: "lazy" as "eager" | "lazy",
};

export function Cover(rawProps: {
  src?: string | null;
  label?: string | null;
  round?: boolean;
  compact?: boolean;
  thumbnail?: boolean;
  loading?: "eager" | "lazy";
  onError?: () => void;
  onOpen?: () => void;
}) {
  const { src, label, round, compact, thumbnail, loading, onError, onOpen } = {
    ...COVER_DEFAULTS,
    ...rawProps,
  };
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (src && src !== failedSrc) {
    const image = (
      <ArtworkImage
        src={src}
        thumbnail={thumbnail}
        alt=""
        loading={loading}
        fetchPriority={loading === "eager" ? "high" : undefined}
        decoding="async"
        onError={() => {
          setFailedSrc(src);
          onError?.();
        }}
      />
    );
    if (!onOpen) return image;
    return (
      <button
        type="button"
        className="native-library-cover-button"
        onClick={onOpen}
        aria-label={`View ${label || "album"} artwork larger`}
      >
        {image}
      </button>
    );
  }

  return (
    <span
      className={
        "native-library-cover-fallback" +
        (round ? " is-round" : "") +
        (compact ? " is-compact" : "")
      }
      role="img"
      aria-label={label || "Unknown artwork"}
    >
      {text(label).slice(0, 1).toUpperCase() || "—"}
    </span>
  );
}

export function EmptyState({ title, message }: { title: string; message: string }) {
  return (
    <div className="native-library-state">
      <strong>{title}</strong>
      <span>{message}</span>
    </div>
  );
}

export const invalidateLibraryViews = () => {
  clearLibraryPageCache();
  void queryClient.invalidateQueries({
    queryKey: queryKeys.libraryAlbumTracksPrefix,
    refetchType: "none",
  });
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.libraryPagePrefix }),
    queryClient.invalidateQueries({ queryKey: queryKeys.libraryViewPrefix }),
  ]);
};

const wait = (durationMs: number) => new Promise((resolve) => setTimeout(resolve, durationMs));

const ACTIVE_SCAN: (string | undefined)[] = ["queued", "running"];

// A request made while a scan runs is scanned by the scan that follows it.
export type LibraryScanStatus = InferResponseType<
  (typeof libraryClient.refresh)[":jobId"]["$get"],
  200
>;

export async function waitForLibraryScan(
  jobId: number,
  isCurrent = () => true,
  onStatus: (status: LibraryScanStatus) => void = () => {},
) {
  let current = jobId;
  for (;;) {
    const status = await parseResponse(
      libraryClient.refresh[":jobId"].$get({ param: { jobId: encodeURIComponent(current) } }),
    );
    if (!isCurrent()) return false;
    onStatus(status);
    if (status.status === "failed") throw new Error(status.error || "Library refresh failed");
    if (status.status === "completed") {
      const next = await parseResponse(libraryClient.refresh.$get());
      if (!isCurrent()) return false;
      if (!next.jobId || !ACTIVE_SCAN.includes(next.status?.status)) {
        void invalidateLibraryViews();
        return true;
      }
      current = next.jobId;
      continue;
    }
    await wait(750);
  }
}

const handleLibraryScanMessage = (message: WebSocketChannelMessage) => {
  if (message.type === "library_scan_completed") {
    void invalidateLibraryViews();
  } else if (message.type === "friend_libraries_updated") {
    void invalidateLibraryViews();
    void queryClient.invalidateQueries({ queryKey: friendLibrariesQueryKeys.all });
  }
};

export const useLibraryScanRefresh = () => useWebSocketChannel("library", handleLibraryScanMessage);

export function useLibraryViewData(data: LibraryViewData | undefined, forcePreview: boolean) {
  const isPreviewLibrary = forcePreview || data?.isPreview === true;
  const library = data?.library || (forcePreview ? libraryPreviewData : EMPTY_LIBRARY);
  const favoriteIds = useMemo(
    () =>
      data?.favoriteIds ||
      (isPreviewLibrary ? new Set(libraryPreviewFavorites) : new Set<string>()),
    [isPreviewLibrary, data?.favoriteIds],
  );
  return { isPreviewLibrary, library, favoriteIds };
}
