import type { ReactNode } from "react";
import { FolderActions } from "../../components/FolderActions";
import { ChevronDown, ChevronRight, Folder } from "../../components/icons";
import type { StaticPlaylist } from "../../utils/playlistStats.ts";
import { playlistGroups, type SidebarFolder } from "../../utils/sidebarFolders";
import "./PlaylistFolders.css";

export function PlaylistFolders({
  playlists,
  folders,
  grid,
  onSave,
  onEdit,
}: {
  playlists: StaticPlaylist[];
  folders: SidebarFolder[];
  grid: (playlists: StaticPlaylist[], label: string) => ReactNode;
  onSave: (folders: SidebarFolder[]) => void;
  onEdit: (folder: SidebarFolder) => void;
}) {
  const { groups, loose } = playlistGroups(playlists, folders);
  return (
    <div className="playlist-folders">
      {groups.map(({ folder, items }) => {
        const Chevron = folder.collapsed ? ChevronRight : ChevronDown;
        const toggled = { ...folder, collapsed: !folder.collapsed };
        return (
          <section key={folder.name}>
            <div className="playlist-folders__row" data-library-menu-target>
              <h2>
                <button
                  type="button"
                  className="playlist-folders__heading"
                  aria-expanded={!folder.collapsed}
                  onClick={() => onSave(folders.map((f) => (f === folder ? toggled : f)))}
                >
                  <Chevron aria-hidden="true" />
                  <Folder aria-hidden="true" />
                  <span>{folder.name}</span>
                  <small>{items.length}</small>
                </button>
              </h2>
              <FolderActions
                folder={folder}
                onEdit={() => onEdit(folder)}
                onDelete={() => onSave(folders.filter((f) => f !== folder))}
              />
            </div>
            {!folder.collapsed && items.length > 0 ? grid(items, folder.name) : null}
            {!folder.collapsed && items.length === 0 ? (
              <button type="button" className="btn btn-ghost" onClick={() => onEdit(folder)}>
                Add playlists
              </button>
            ) : null}
          </section>
        );
      })}
      {loose.length > 0 ? grid(loose, "Playlists") : null}
    </div>
  );
}
