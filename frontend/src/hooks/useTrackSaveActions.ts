import { currentTrackDownload } from "./useActiveDownloads";
import { retryTrack } from "./useTrackDownload";
import { refreshTrackAvailability } from "../utils/libraryScanRefresh";
import { useCallback, useState } from "react";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { useAddTrackToLibrary } from "./useAddTrackToLibrary";
import { useStaticPlaylists } from "./useStaticPlaylists";
import { downloadTrackToLibrary } from "../utils/api/endpoints/library.ts";
import { parseResponse } from "hono/client";
import { staticPlaylistsClient } from "../utils/api/clients/staticPlaylists.ts";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import {
  reserveUniquePlaylistName,
  normalizePlaylistTrackEntry,
} from "../utils/staticPlaylists.ts";

type SaveTrack = {
  id: string;
  artistName: string;
  trackName: string;
  artworkUrl?: string | null;
  libraryTrackId?: string | number | null;
  libraryAlbumId?: string | number | null;
};
type PlaylistSaveTarget =
  | { mode: "new"; name?: string | null }
  | { mode?: "existing"; playlistId: string };

async function saveLibraryTracks(
  tracks: NonNullable<ReturnType<typeof normalizePlaylistTrackEntry>>[],
) {
  const counts = { failed: 0, owned: 0, queued: 0, added: 0 };
  for (const track of tracks) {
    try {
      const job = currentTrackDownload(track);
      if (!job) {
        const result = await downloadTrackToLibrary(track);
        if (result.alreadyOwned) counts.owned++;
        else if (result.queued) counts.queued++;
        else counts.added++;
      } else if (job.status === "failed" && job.jobId) {
        await retryTrack(job.jobId);
        counts.queued++;
      } else if ("jobId" in job) counts.failed++;
      else counts.queued++;
    } catch {
      counts.failed++;
    }
  }
  if (counts.owned || counts.added) refreshTrackAvailability();
  return counts;
}

export function useTrackSaveActions() {
  const { hasPermission } = useAuth();
  const { showSuccess, showError } = useToast();
  const {
    canUsePlaylists,
    staticPlaylists,
    setStaticPlaylists,
    playlistsLoading,
    playlistsError,
    setPlaylistsError,
    loadStaticPlaylists,
  } = useStaticPlaylists();
  const [playlistSavingKey, setPlaylistSavingKey] = useState("");
  const addTrackToLibrary = useAddTrackToLibrary();
  const [bulkActionLoading, setBulkActionLoading] = useState(false);

  const getDefaultPlaylistName = useCallback(
    (track: Pick<SaveTrack, "artistName"> | undefined) =>
      reserveUniquePlaylistName(staticPlaylists, `${track?.artistName || "Artist"} Picks`),
    [staticPlaylists],
  );

  const saveToPlaylist = useCallback(
    async (tracks: SaveTrack[], target: PlaylistSaveTarget) => {
      const payloads = tracks
        .map(normalizePlaylistTrackEntry)
        .filter((payload) => payload !== null);
      if (payloads.length === 0) {
        showError("No valid tracks to add");
        return;
      }
      setPlaylistsError("");
      try {
        let name;
        if (target.mode === "new") {
          const requested = String(target.name || "").trim() || getDefaultPlaylistName(payloads[0]);
          await parseResponse(
            staticPlaylistsClient["static-playlists"].$post({
              json: { name: requested, tracks: payloads },
            }),
          );
          name = requested;
        } else {
          await parseResponse(
            staticPlaylistsClient["static-playlists"][":playlistId"].tracks.$post({
              param: { playlistId: encodeURIComponent(target.playlistId) },
              json: { tracks: payloads },
            }),
          );
          name =
            staticPlaylists.find((entry) => entry.id === target.playlistId)?.name || "playlist";
        }
        const [only] = payloads;
        showSuccess(
          payloads.length === 1 && only
            ? `Added ${only.trackName} to ${name}`
            : `Added ${payloads.length} tracks to ${name}`,
        );
        const nextPlaylists = await loadStaticPlaylists();
        if (nextPlaylists) setStaticPlaylists(nextPlaylists);
      } catch (error) {
        const message = getApiErrorMessage(
          error,
          "Couldn't add to the playlist. Nothing was added.",
        );
        setPlaylistsError(message);
        showError(message);
      }
    },
    [
      getDefaultPlaylistName,
      loadStaticPlaylists,
      setPlaylistsError,
      setStaticPlaylists,
      staticPlaylists,
      showError,
      showSuccess,
    ],
  );

  const handleAddTrackToPlaylist = useCallback(
    async (track: SaveTrack, target: PlaylistSaveTarget) => {
      setPlaylistSavingKey(String(track.id));
      try {
        await saveToPlaylist([track], target);
      } finally {
        setPlaylistSavingKey("");
      }
    },
    [saveToPlaylist],
  );

  const handleBulkAddToPlaylist = useCallback(
    async (tracks: SaveTrack[], target: PlaylistSaveTarget) => {
      setBulkActionLoading(true);
      try {
        await saveToPlaylist(tracks, target);
      } finally {
        setBulkActionLoading(false);
      }
    },
    [saveToPlaylist],
  );

  const handleAddTrackToLibrary = async (track: SaveTrack) => {
    const payload = normalizePlaylistTrackEntry(track);
    if (!payload) {
      showError("Track details are incomplete");
      return;
    }
    await addTrackToLibrary(payload);
  };

  const handleBulkAddToLibrary = useCallback(
    async (tracks: SaveTrack[]) => {
      const payloads = tracks
        .map(normalizePlaylistTrackEntry)
        .filter((payload) => payload !== null);
      if (payloads.length === 0) return;
      setBulkActionLoading(true);
      const { queued, owned, added, failed } = await saveLibraryTracks(payloads);
      setBulkActionLoading(false);
      const parts = [];
      if (queued)
        parts.push(`Queued ${queued} ${queued === 1 ? "track" : "tracks"} for your Library`);
      if (added) parts.push(`Added ${added} to your Library`);
      if (owned) parts.push(`${owned} already in your Library`);
      if (failed) {
        showError(
          `${failed} ${failed === 1 ? "track" : "tracks"} couldn't be added.${parts.length ? ` ${parts.join(". ")}.` : ""}`,
        );
      } else {
        showSuccess(`${parts.join(". ")}.`);
      }
    },
    [showError, showSuccess],
  );

  const canAddToLibrary = hasPermission("addAlbum");
  return {
    playlists: staticPlaylists,
    playlistsLoading,
    playlistMenuError: playlistsError,
    playlistSavingKey,
    getDefaultPlaylistName,
    onLoadPlaylists: loadStaticPlaylists,
    onAddTrackToPlaylist: canUsePlaylists ? handleAddTrackToPlaylist : undefined,
    onBulkAddToPlaylist: canUsePlaylists ? handleBulkAddToPlaylist : undefined,
    onBulkAddToLibrary: canAddToLibrary ? handleBulkAddToLibrary : undefined,
    bulkActionLoading,
    onAddTrackToLibrary: canAddToLibrary ? handleAddTrackToLibrary : undefined,
  };
}
