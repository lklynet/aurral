import { expect, test, vi } from "vite-plus/test";
import { buildPlayerMenuItems } from "../../frontend/src/components/GlobalPlayerBar.tsx";
import { resolvePlayerContextKind } from "../../frontend/src/components/PlayerContextMenu.tsx";
import { togglePlayerRailState } from "../../frontend/src/components/PlayerRailShell.tsx";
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

test("toggling Now Playing opens when closed, switches tabs, and closes when active", () => {
  expect(togglePlayerRailState({ open: false, view: "now" }, "now")).toEqual({
    open: true,
    view: "now",
  });
  expect(togglePlayerRailState({ open: true, view: "queue" }, "now")).toEqual({
    open: true,
    view: "now",
  });
  expect(togglePlayerRailState({ open: true, view: "now" }, "now")).toEqual({
    open: false,
    view: "now",
  });
});

test("resolvePlayerContextKind falls back to track on cover art when no album exists", () => {
  const track = {
    ...normalizeQueueTrack({ id: "1", title: "Song", artist: "Artist", album: "" }),
    entryId: "e1",
  };
  expect(resolvePlayerContextKind("album", track)).toBeNull();
  expect(resolvePlayerContextKind("album", track, true)).toBe("track");
  expect(resolvePlayerContextKind("artist", track)).toBe("artist");
});
