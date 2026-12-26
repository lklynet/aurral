import { useState } from "react";
import { useToast } from "../contexts/ToastContext";
import { useTrackSaveActions } from "../hooks/useTrackSaveActions";
import type { QueueTrackInput } from "../utils/audioQueue";
import { queueSaveTrack } from "../utils/queueSaveTrack.ts";
import { reserveUniquePlaylistName } from "../utils/staticPlaylists";
import { TrackPlaylistPickerContent } from "./TrackPlaylistMenu";

export default function CollectionPlaylistPicker({
  name,
  load,
  closeMenu,
}: {
  name: string;
  load: () => Promise<QueueTrackInput[]>;
  closeMenu: () => void;
}) {
  const { showError } = useToast();
  const { playlists, playlistsLoading, playlistMenuError, onBulkAddToPlaylist } =
    useTrackSaveActions();
  const [saving, setSaving] = useState(false);
  return (
    <TrackPlaylistPickerContent
      playlists={playlists}
      loading={playlistsLoading}
      saving={saving}
      error={playlistMenuError}
      defaultNewPlaylistName={reserveUniquePlaylistName(playlists, name)}
      onSelect={async (target) => {
        if (saving || !onBulkAddToPlaylist) return;
        setSaving(true);
        try {
          const tracks = await load();
          await onBulkAddToPlaylist(tracks.map(queueSaveTrack), target);
          closeMenu();
        } catch {
          showError("Couldn’t load tracks. Try again.");
        } finally {
          setSaving(false);
        }
      }}
    />
  );
}
