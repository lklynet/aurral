import { lazy, Suspense } from "react";
import { Plus } from "../components/icons";
import type { LibraryMenuItem } from "../components/LibraryItemMenu";
import { useAudioQueueActions } from "../contexts/audioQueueContext";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { queryClient } from "../queryClient";
import { releaseTracksQueryOptions } from "../utils/api/endpoints/artists";
import type { QueueSource, QueueTrackInput, RadioSeed } from "../utils/audioQueue";
import { queueSaveTrack, type PlaylistSaveTrack } from "../utils/queueSaveTrack.ts";
import { releasePlaylistTrack } from "../utils/releasePlaylistTracks.ts";
import type { CatalogFavorite } from "./useCatalogFavorites";
import { useCollectionQueueItems } from "./useQueueTrackActions";

const CollectionPlaylistPicker = lazy(() => import("../components/CollectionPlaylistPicker"));

export type PlayableCollection = {
  source: QueueSource;
  load: (signal?: AbortSignal) => Promise<QueueTrackInput[]>;
  radio?: { seed: RadioSeed; label: string };
};

function collectionRadio(source: QueueSource, label: string) {
  if (source.type === "album") return { seed: { albumIds: [String(source.id)] }, label };
  if (source.type === "library-artist")
    return { seed: { artists: [{ mbid: String(source.id) }] }, label };
}

function addToPlaylistItem(
  name: string,
  load: () => Promise<PlaylistSaveTrack[]>,
  showError: (message: string) => void,
): LibraryMenuItem {
  return {
    id: "add-to-playlist",
    label: "Add to playlist",
    icon: Plus,
    addToPlaylist: async (target, addTracks) => {
      try {
        await addTracks?.(await load(), target);
      } catch {
        showError("Couldn’t load tracks. Try again.");
      }
    },
    submenuContent: ({ closeMenu }) => (
      <Suspense fallback={null}>
        <CollectionPlaylistPicker name={name} load={load} closeMenu={closeMenu} />
      </Suspense>
    ),
  };
}

// Tracks load only after a playlist is picked or dropped, so pages of cards make no extra calls.
export function useCatalogAlbumPlaylistItem() {
  const { hasPermission } = useAuth();
  const { showError } = useToast();
  return (
    album: Extract<CatalogFavorite, { kind: "album" }> | null,
    releaseDate?: string | null,
  ) => {
    if (!album || !hasPermission("accessPlaylists")) return null;
    const { id, name, artistName, artistId } = album;
    const release = { id, title: name, "first-release-date": releaseDate };
    return addToPlaylistItem(
      name,
      async () => {
        const tracks = await queryClient.fetchQuery(releaseTracksQueryOptions(id));
        return tracks.map((track) => {
          const saved = releasePlaylistTrack(release, track, artistName, artistId);
          return { ...saved, id: saved.trackMbid, artworkUrl: undefined };
        });
      },
      showError,
    );
  };
}

export function useCatalogCollection() {
  const { hasPermission } = useAuth();
  const { queueNext, addToQueue } = useAudioQueueActions();
  const { showSuccess, showError, showInfo } = useToast();
  const queueItems = useCollectionQueueItems();

  return ({ source, load, radio }: PlayableCollection): LibraryMenuItem[] => {
    const name = source.label || "Playlist";
    const album = source.type === "album";
    const items: LibraryMenuItem[] = queueItems(
      async (position) => {
        try {
          const tracks = await load();
          if (!tracks.length) {
            showInfo(`No playable tracks for ${name}`);
            return;
          }
          const insert = position === "next" ? queueNext : addToQueue;
          if (insert(tracks, { source }) === "queued") {
            showSuccess(position === "next" ? "Playing next" : "Added to queue");
          }
        } catch {
          showError("Couldn’t load tracks. Try again.");
        }
      },
      false,
      radio ?? collectionRadio(source, name),
    );

    if ((album || source.type === "library-artist") && hasPermission("accessPlaylists")) {
      items.push(
        addToPlaylistItem(name, async () => (await load()).map(queueSaveTrack), showError),
      );
    }

    return items;
  };
}
