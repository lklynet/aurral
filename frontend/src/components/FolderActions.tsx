import { useState } from "react";
import { LibraryItemMenu } from "./LibraryItemMenu";
import { Pencil, Trash2 } from "./icons";
import { ConfirmModal } from "./ConfirmModal";
import type { SidebarFolder } from "../utils/sidebarFolders";

export function FolderActions({
  folder,
  onEdit,
  onDelete,
}: {
  folder: SidebarFolder;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  return (
    <>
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
        body={`Delete “${folder.name}”? All playlists and Flows will be kept outside the folder.`}
        confirmLabel="Delete folder"
        busyLabel="Deleting"
        onCancel={() => setConfirming(false)}
        onConfirm={onDelete}
      />
    </>
  );
}
