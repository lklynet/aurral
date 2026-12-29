import { useEffect, useState, useCallback, useMemo } from "react";
import {
  sanitizePlaylistStats,
  EMPTY_PLAYLIST_STATS,
  getPlaylistStateFromStats,
} from "../../utils/playlistStats";
import { usePlaylistStatusQuery } from "../../hooks/usePlaylistStatusQuery";

export function usePlaylistStatus() {
  const [countdownNow, setCountdownNow] = useState(() => Date.now());
  const { data: status, dataUpdatedAt, error, fetchStatus } = usePlaylistStatusQuery();
  // The copy saved from the last visit can't prove that a playlist is gone.
  const confirmedStatus = dataUpdatedAt > 0 ? status : undefined;
  const loading = !confirmedStatus && !error;

  useEffect(() => {
    const interval = setInterval(() => setCountdownNow(Date.now()), 30000);
    return () => clearInterval(interval);
  }, []);

  const getPlaylistStats = useCallback(
    (playlistId: string) =>
      sanitizePlaylistStats(
        status?.flowStats[playlistId] ||
          status?.staticPlaylistStats[playlistId] ||
          EMPTY_PLAYLIST_STATS,
      ),
    [status?.flowStats, status?.staticPlaylistStats],
  );

  const getPlaylistState = useCallback(
    (playlistId: string) => getPlaylistStateFromStats(getPlaylistStats(playlistId)),
    [getPlaylistStats],
  );

  const staticPlaylists = useMemo(() => status?.staticPlaylists || [], [status?.staticPlaylists]);
  const flows = useMemo(() => status?.flows || [], [status?.flows]);

  return {
    status,
    confirmedStatus,
    loading,
    error,
    fetchStatus,
    countdownNow,
    getPlaylistStats,
    getPlaylistState,
    staticPlaylists,
    flows,
  };
}
