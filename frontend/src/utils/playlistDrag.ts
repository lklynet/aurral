import type { AddTracks, LibraryMenuItem } from "../components/LibraryItemMenu";

export const PLAYLIST_DRAG_TYPE = "application/x-aurral-playlist-add";

type DragStart = {
  dataTransfer: { effectAllowed: string; setData: (type: string, data: string) => void };
};

let dragged: LibraryMenuItem | null = null;

type Menu = { items?: readonly LibraryMenuItem[] | undefined } | null | undefined;

export function playlistDragProps(enabled: boolean, menu: Menu, fallback?: Menu) {
  const items = (menu ?? fallback)?.items;
  const item = enabled ? items?.find((entry) => entry.addToPlaylist && !entry.disabled) : null;
  if (!item) return {};
  return {
    draggable: true,
    onDragStart: (event: DragStart) => {
      dragged = item;
      event.dataTransfer.effectAllowed = "copy";
      event.dataTransfer.setData(PLAYLIST_DRAG_TYPE, "");
    },
    onDragEnd: () => {
      dragged = null;
    },
  };
}

export function playlistDropFor(
  types: readonly string[],
  playlistId: string,
  addTracks?: AddTracks | null,
) {
  if (!types.includes(PLAYLIST_DRAG_TYPE) || dragged?.excludedPlaylistIds?.includes(playlistId)) {
    return null;
  }
  const add = dragged?.addToPlaylist;
  return add ? () => add({ mode: "existing", playlistId }, addTracks) : null;
}
