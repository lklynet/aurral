import { expect, test, vi } from "vite-plus/test";
import { buildPlayerMenuItems } from "../../frontend/src/components/GlobalPlayerBar.tsx";
import { normalizeQueueTrack } from "../../frontend/src/utils/audioQueue.ts";
import { buildStaticPlaylistTrackPayload } from "../../frontend/src/utils/staticPlaylists.ts";

function playerMenu(libraryTrackId: number | null) {
  const id = "queue-track";
  const title = "Song";
  const artist = "Artist";
  const currentTrack = {
    ...normalizeQueueTrack({
      id,
      title,
      artist,
      libraryTrackId,
      isPreview: libraryTrackId === null,
    }),
    entryId: "queue-entry",
  };
  const playlistPayload = {
    ...buildStaticPlaylistTrackPayload({ artistName: artist, trackName: title }),
    id,
  };
  const pluginItems = vi.fn(() => [{ id: "plugin-fixture-track", label: "Plugin track action" }]);
  const options = {
    currentTrack,
    meta: {
      artistMbid: "",
      albumMbid: "",
      artistLabel: artist,
      albumLabel: "",
      artistPath: "",
      albumLink: "",
      savePayload: playlistPayload,
      playlistPayload,
      inLibrary: libraryTrackId !== null,
    },
    downloadAction: null,
    canAddToPlaylist: false,
    onStartRadio: () => {},
    onShareTrack: () => {},
    onViewInfo: () => {},
    loungeActive: false,
    onLoungeAction: () => {},
    pluginItems,
  };
  return { items: buildPlayerMenuItems(options), pluginItems };
}

test("the player menu includes plugin actions for the current Library track", () => {
  const { items, pluginItems } = playerMenu(42);

  expect(pluginItems).toHaveBeenCalledExactlyOnceWith("track", { trackIds: [42] });
  expect(items).toContainEqual(expect.objectContaining({ id: "plugin-fixture-track" }));
});

test("the player menu omits plugin actions for tracks without a Library ID", () => {
  const { items, pluginItems } = playerMenu(null);

  expect(pluginItems).not.toHaveBeenCalled();
  expect(items).not.toContainEqual(expect.objectContaining({ id: "plugin-fixture-track" }));
});
