import { FolderActions } from "./FolderActions";
import { useSortable } from "@dnd-kit/sortable";

import { ChevronRight, ChevronDown, Folder } from "./icons";

import type { SidebarFolder } from "../utils/sidebarFolders";

export function SidebarFolderRow({
  id,
  folder,
  count,
  onToggle,
  onEdit,
  onDelete,
}: {
  id: number;
  folder: SidebarFolder;
  count: number;
  onToggle: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { setNodeRef, isOver } = useSortable({
    id,
    disabled: { draggable: true, droppable: false },
  });
  const Chevron = folder.collapsed ? ChevronRight : ChevronDown;
  return (
    <div
      ref={setNodeRef}
      className={`sidebar-folder${isOver ? " is-over" : ""}`}
      data-library-menu-target
    >
      <button
        className="sidebar-link sidebar-link--full sidebar-folder__toggle"
        type="button"
        aria-expanded={!folder.collapsed}
        onClick={onToggle}
      >
        <Chevron aria-hidden="true" />
        <Folder aria-hidden="true" />
        <span className="sidebar-link__label">{folder.name}</span>
        <small>{count}</small>
      </button>
      <FolderActions folder={folder} onEdit={onEdit} onDelete={onDelete} />
    </div>
  );
}
