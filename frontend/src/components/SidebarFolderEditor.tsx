import { useId, useRef, useState } from "react";
import type { PlaylistStatus } from "../utils/playlistStats";
import { moveToFolder, type SidebarFolder } from "../utils/sidebarFolders";
import { ModalShell } from "./PlaylistModals";

export default function SidebarFolderEditor({
  draft,
  folders,
  status,
  onSave,
  onClose,
}: {
  draft: SidebarFolder;
  folders: SidebarFolder[];
  status: PlaylistStatus;
  onSave: (folders: SidebarFolder[]) => void;
  onClose: () => void;
}) {
  const nameRef = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const [name, setName] = useState(draft.name);
  const [picked, setPicked] = useState(() => new Set(draft.ids));
  const [filter, setFilter] = useState("");
  const trimmed = name.trim();
  const duplicate = folders.some(
    (f) => f.name !== draft.name && f.name.toLowerCase() === trimmed.toLowerCase(),
  );
  const save = () => {
    if (!trimmed || duplicate) return;
    const updated = { ...draft, name: trimmed, ids: [...picked] };
    const next = folders.map((f) => (f.name === draft.name ? updated : f));
    if (!draft.name) next.push(updated);
    onSave(moveToFolder(next, updated.ids, trimmed));
    onClose();
  };
  const others = new Map<string, string>();
  for (const f of folders)
    if (f.name !== draft.name) for (const id of f.ids) others.set(id, f.name);
  const choices = [
    ...status.staticPlaylists.map((p) => ({ ...p, kind: "Playlist" })),
    ...status.flows.map((f) => ({ ...f, kind: "Flow" })),
  ];
  const matches = choices.filter((item) =>
    item.name.toLowerCase().includes(filter.trim().toLowerCase()),
  );
  return (
    <ModalShell
      open
      title={draft.name ? "Edit folder" : "New folder"}
      className="playlist-modal--create"
      initialFocusRef={nameRef}
      onClose={onClose}
      description="Only you see this folder. Selecting an item moves it here from its current folder."
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!trimmed || duplicate}
            onClick={save}
          >
            {draft.name ? "Save" : "Create"}
          </button>
        </>
      }
    >
      <div className="playlist-modal__fields">
        <div>
          <label className="playlist-field__label" htmlFor={inputId}>
            Folder name
          </label>
          <input
            ref={nameRef}
            className="input input--tall"
            id={inputId}
            value={name}
            maxLength={80}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) save();
            }}
          />
          {duplicate ? (
            <p className="artist-error-text">You already have a folder with this name.</p>
          ) : null}
        </div>
        {choices.length > 0 ? (
          <div>
            <label className="playlist-field__label" htmlFor={inputId + "-search"}>
              Playlists and Flows · {picked.size} selected
            </label>
            <input
              type="search"
              className="input"
              id={inputId + "-search"}
              placeholder="Filter playlists and Flows"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            <div className="sidebar-folder-choices">
              {matches.length === 0 ? (
                <p className="playlist-modal__description">No matching playlists or Flows</p>
              ) : null}
              {matches.map((item) => (
                <label key={item.id} className="sidebar-folder-choice">
                  <input
                    type="checkbox"
                    checked={picked.has(item.id)}
                    onChange={(e) => {
                      const next = new Set(picked);
                      if (e.target.checked) next.add(item.id);
                      else next.delete(item.id);
                      setPicked(next);
                    }}
                  />
                  <span className="sidebar-playlist__copy">
                    <span className="sidebar-link__label">{item.name}</span>
                    <small>
                      {item.kind}
                      {others.has(item.id) ? " · " + others.get(item.id) : ""}
                    </small>
                  </span>
                </label>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </ModalShell>
  );
}
