import { useEffect, useRef, useState } from "react";
import { parseResponse } from "hono/client";
import { Eye, EyeOff } from "./icons";

import { useToast } from "../contexts/ToastContext";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import { queryClient, queryKeys } from "../queryClient.ts";
import { libraryAlbumsClient } from "../utils/api/clients/libraryAlbums.ts";
import { setAlbumMonitoring, type MonitoringResult } from "../utils/api/endpoints/library.ts";
import {
  describeAlbumMonitoringResult,
  getAlbumMonitoredState,
  getMonitoringMenuAction,
  shouldConfirmUnmonitor,
  type AlbumMonitoredRef,
} from "../utils/monitoring.ts";
import { ConfirmModal } from "./ConfirmModal.tsx";

type AlbumId = string | number;

export interface LibraryAlbumRef extends AlbumMonitoredRef {
  id: AlbumId;
  title?: string;
}

interface AlbumListMonitoringOptions {
  enabled: boolean;
  canChange: boolean;
  scopedAlbumId?: AlbumId | null;
  onChanged?: (albumId: AlbumId, result: MonitoringResult) => void;
}

interface AlbumMonitoringOptions extends Omit<AlbumListMonitoringOptions, "scopedAlbumId"> {
  album: LibraryAlbumRef | null;
  hasMissingTracks: boolean;
}

export function useAlbumListMonitoring({
  enabled,
  canChange,
  scopedAlbumId,
  onChanged,
}: AlbumListMonitoringOptions) {
  const { showSuccess, showError } = useToast();
  const [pending, setPending] = useState<{ albumId: AlbumId; monitored: boolean } | null>(null);
  const [checking, setChecking] = useState(false);
  const [confirming, setConfirming] = useState<LibraryAlbumRef | null>(null);
  const scopedAlbumIdRef = useRef(scopedAlbumId);
  useEffect(() => {
    scopedAlbumIdRef.current = scopedAlbumId;
  }, [scopedAlbumId]);
  const activeConfirming =
    confirming !== null &&
    (scopedAlbumId === undefined || String(confirming.id) === String(scopedAlbumId))
      ? confirming
      : null;

  const getMonitored = (album: LibraryAlbumRef | null) => {
    const saved = enabled ? getAlbumMonitoredState(album) : null;
    if (saved === null) return null;
    return pending && String(pending.albumId) === String(album?.id) ? pending.monitored : saved;
  };

  const apply = async (target: LibraryAlbumRef, nextMonitored: boolean) => {
    if (pending) return;
    setPending({ albumId: target.id, monitored: nextMonitored });
    setConfirming(null);
    try {
      const result = await setAlbumMonitoring(target.id, nextMonitored);
      const { message, warning } = describeAlbumMonitoringResult(result);
      (warning ? showError : showSuccess)(message);
      onChanged?.(target.id, result);
      await queryClient.invalidateQueries({ queryKey: queryKeys.albumStatus(target.id) });
    } catch (error) {
      showError(
        `Could not ${nextMonitored ? "monitor" : "stop monitoring"} ${target.title || "this album"}. Nothing changed. ${getApiErrorMessage(error, "Try again.")}`,
      );
    } finally {
      setPending(null);
    }
  };

  const toggle = async (target: LibraryAlbumRef, monitored: boolean) => {
    if (pending || checking || activeConfirming) return;
    if (!monitored) return apply(target, true);
    setChecking(true);
    try {
      const status = await queryClient
        .fetchQuery({
          queryKey: queryKeys.albumStatus(target.id),
          queryFn: ({ signal }) =>
            parseResponse(
              libraryAlbumsClient.albums[":albumId"].status.$get(
                { param: { albumId: encodeURIComponent(target.id) } },
                { init: { signal } },
              ),
            ),
        })
        .catch(() => null);
      if (
        scopedAlbumIdRef.current !== undefined &&
        String(target.id) !== String(scopedAlbumIdRef.current)
      ) {
        return;
      }
      if (shouldConfirmUnmonitor(status?.status)) setConfirming(target);
      else await apply(target, false);
    } finally {
      setChecking(false);
    }
  };

  const getMenuItem = (
    album: LibraryAlbumRef | null,
    { hasMissingTracks = false }: { hasMissingTracks?: boolean } = {},
  ) => {
    if (!canChange || !album) return null;
    const monitored = getMonitored(album);
    if (monitored === null) return null;
    const action = getMonitoringMenuAction({ monitored, hasMissing: hasMissingTracks });
    if (!action) return null;
    return {
      id: "monitoring",
      label: monitored ? "Stop monitoring album" : "Monitor album",
      icon: monitored ? EyeOff : Eye,
      separatorBefore: true,
      disabled: pending !== null || checking || activeConfirming !== null,
      closeBeforeSelect: true,
      onSelect: () => toggle(album, monitored),
    };
  };

  return {
    getMonitored,
    getMenuItem,
    dialog: (
      <ConfirmModal
        open={activeConfirming !== null}
        title={
          activeConfirming?.title
            ? `Stop monitoring ${activeConfirming.title}?`
            : "Stop monitoring this album?"
        }
        body="Stops searches and upgrades for this album, skips it in artist downloads, and cancels unfinished downloads. Library tracks stay."
        confirmLabel="Stop monitoring"
        busyLabel="Stopping"
        busy={pending !== null}
        onCancel={() => setConfirming(null)}
        onConfirm={() => activeConfirming && apply(activeConfirming, false)}
      />
    ),
  };
}

export function useAlbumMonitoring({
  album,
  enabled,
  canChange,
  hasMissingTracks,
  onChanged,
}: AlbumMonitoringOptions) {
  const list = useAlbumListMonitoring({
    enabled,
    canChange,
    scopedAlbumId: album?.id ?? null,
    onChanged,
  });
  const monitored = list.getMonitored(album);
  if (monitored === null) return { monitored: null, menuItem: null, dialog: null };
  if (!canChange) return { monitored, menuItem: null, dialog: null };
  return {
    monitored,
    menuItem: list.getMenuItem(album, { hasMissingTracks }),
    dialog: list.dialog,
  };
}
