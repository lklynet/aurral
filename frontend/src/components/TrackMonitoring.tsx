import { useState } from "react";
import { Eye, EyeOff } from "./icons";

import { useToast } from "../contexts/ToastContext";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import { setTrackMonitoring, type MonitoringResult } from "../utils/api/endpoints/library.ts";
import { describeTrackMonitoringResult, watchMenuAction } from "../utils/monitoring.ts";
import { ConfirmModal } from "./ConfirmModal.tsx";

type TrackId = number | string;
type AlbumId = number | string;

interface TrackRef {
  id: TrackId;
  title?: string | null;
  trackName?: string | null;
  monitored?: boolean;
  albums?: readonly { albumId: number; monitored?: boolean }[];
}

interface TrackMenuOptions {
  albumId?: AlbumId | null;
  aurral?: boolean;
  hasFile?: boolean;
  downloadPending?: boolean;
}

const trackTitle = (track: TrackRef | null | undefined) =>
  track?.title || track?.trackName || "this track";

export function isTrackMonitoredOnAlbum(
  track: TrackRef | null | undefined,
  albumId?: AlbumId | null,
) {
  if (albumId != null && track?.albums?.length) {
    const relation = track.albums.find((entry) => String(entry.albumId) === String(albumId));
    if (relation && relation.monitored !== undefined) return relation.monitored !== false;
  }
  return track?.monitored !== false;
}

interface TrackMonitoringOptions {
  canChange: boolean;
  onChanged?: (
    trackId: TrackId,
    result: MonitoringResult,
    albumId?: AlbumId | null,
  ) => void | Promise<void>;
}

export function useTrackMonitoring({ canChange, onChanged }: TrackMonitoringOptions) {
  const { showSuccess, showError } = useToast();
  const [pending, setPending] = useState<{
    id: TrackId;
    albumId: AlbumId | null;
    monitored: boolean;
  } | null>(null);
  const [confirming, setConfirming] = useState<{
    track: TrackRef;
    albumId: AlbumId | null;
  } | null>(null);

  const isMonitored = (track: TrackRef | null | undefined, albumId: AlbumId | null = null) => {
    if (
      pending &&
      String(pending.id) === String(track?.id) &&
      (pending.albumId == null || albumId == null || String(pending.albumId) === String(albumId))
    ) {
      return pending.monitored;
    }
    return isTrackMonitoredOnAlbum(track, albumId);
  };

  const apply = async (track: TrackRef, nextMonitored: boolean, albumId: AlbumId | null = null) => {
    if (pending) return;
    setPending({ id: track.id, albumId, monitored: nextMonitored });
    setConfirming(null);
    try {
      const result = await setTrackMonitoring(track.id, nextMonitored, albumId);
      const { message, warning } = describeTrackMonitoringResult(result);
      (warning ? showError : showSuccess)(message);
      await onChanged?.(track.id, result, albumId ?? result.albumId ?? null);
    } catch (error) {
      showError(
        `Could not ${nextMonitored ? "watch" : "stop watching"} ${trackTitle(track)}. Nothing changed. ${getApiErrorMessage(error, "Try again.")}`,
      );
    } finally {
      setPending(null);
    }
  };

  const getMenuItem = (
    track: TrackRef,
    {
      albumId = null,
      aurral = false,
      hasFile = false,
      downloadPending = false,
    }: TrackMenuOptions = {},
  ) => {
    if (!aurral || !canChange || !Number.isInteger(Number(track.id))) return null;
    const monitored = isMonitored(track, albumId);
    const action = watchMenuAction("track", monitored, !hasFile);
    if (!action) return null;
    return {
      id: "monitoring",
      ...action,
      icon: monitored ? EyeOff : Eye,
      separatorBefore: true,
      disabled: pending !== null,
      closeBeforeSelect: true,
      onSelect: () => {
        if (monitored && downloadPending) setConfirming({ track, albumId });
        else return apply(track, !monitored, albumId);
      },
    };
  };

  return {
    getMenuItem,
    isMonitored,
    dialog: (
      <ConfirmModal
        open={confirming !== null}
        title="Stop watching this track?"
        body="Stops searches and upgrades for this track and cancels its unfinished download. The Library file stays."
        confirmLabel="Stop watching"
        busyLabel="Stopping"
        busy={pending !== null}
        onCancel={() => setConfirming(null)}
        onConfirm={() => {
          if (confirming) void apply(confirming.track, false, confirming.albumId);
        }}
      />
    ),
  };
}
