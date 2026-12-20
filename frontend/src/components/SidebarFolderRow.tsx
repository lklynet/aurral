import { useState } from "react";
import { useSortable } from "@dnd-kit/sortable";
import { LibraryItemMenu } from "./LibraryItemMenu";
import { ChevronRight, ChevronDown, Folder, Pencil, Trash2 } from "./icons";
import { ConfirmModal } from "./ConfirmModal";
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
  const [confirming, setConfirming] = useState(false);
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
      <LibraryItemMenu
        label={folder.name}
        triggerLabel={`More for ${folder.name}`}
        items={[
          {
            id: "edit",
            label: "Edit folder…",
            icon: Pencil,
            closeBeforeSelect: true,
            onSelect: onEdit,
          },
          {
            id: "delete",
            label: "Delete folder…",
            icon: Trash2,
            danger: true,
            closeBeforeSelect: true,
            onSelect: () => setConfirming(true),
          },
        ]}
      />
      <ConfirmModal
        open={confirming}
        title="Delete folder?"
        body={`Remove “${folder.name}” from your sidebar? All playlists and Flows will stay in your sidebar outside the folder.`}
        confirmLabel="Delete folder"
        busyLabel="Deleting"
        onCancel={() => setConfirming(false)}
        onConfirm={onDelete}
      />
    </div>
  );
}
