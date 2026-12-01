import { useState, type FormEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { ArrowUp, Folder, Music } from "../../components/icons";
import { Select } from "../../components/Select.tsx";
import { DotLoader } from "../../components/DotLoader.tsx";
import { playlistJobsClient } from "../../utils/api/clients/playlistJobs.ts";
import { getApiErrorMessage } from "../../utils/api/errors.ts";
import "./DiskFilePanel.css";

const diskFiles = playlistJobsClient.jobs[":jobId"]["disk-files"];

// Browses the folders Aurral can read for an audio file, or takes a typed
// path, such as one another app uses. The parent imports the chosen file.
export function DiskFilePanel({
  jobId,
  selectedPath,
  disabled,
  onSelect,
}: {
  jobId: string;
  selectedPath: string;
  disabled: boolean;
  onSelect: (filePath: string) => void;
}) {
  const [folder, setFolder] = useState<string | undefined>(undefined);
  const [typed, setTyped] = useState("");
  const listing = useQuery({
    queryKey: ["disk-files", jobId, folder ?? ""],
    queryFn: ({ signal }) =>
      parseResponse(
        diskFiles.$get(
          {
            param: { jobId: encodeURIComponent(jobId) },
            query: folder ? { path: folder } : {},
          },
          { init: { signal } },
        ),
      ),
    staleTime: 10_000,
  });
  const data = listing.data;
  const roots = data?.roots ?? [];
  const currentRoot = roots
    .filter((root) => data?.path === root || data?.path.startsWith(`${root.replace(/\/$/, "")}/`))
    .sort((left, right) => right.length - left.length)[0];

  const pathCheck = useMutation({
    mutationFn: (filePath: string) =>
      parseResponse(
        diskFiles.validate.$get({
          param: { jobId: encodeURIComponent(jobId) },
          query: { path: filePath },
        }),
      ),
  });
  const busy = disabled || pathCheck.isPending;
  const handleTyped = (event: FormEvent) => {
    event.preventDefault();
    const value = typed.trim();
    if (!value || busy) return;
    onSelect("");
    pathCheck.mutate(value, { onSuccess: () => onSelect(value) });
  };

  return (
    <div className="disk-file-panel">
      <form className="manual-search-modal__controls" onSubmit={handleTyped}>
        <label className="artist-field-label" htmlFor="disk-file-path">
          File path
        </label>
        <div className="manual-search-modal__source-row">
          <input
            id="disk-file-path"
            type="text"
            className="input input--tall"
            autoComplete="off"
            spellCheck={false}
            placeholder="/music/Artist/Album/01 Track.flac"
            value={typed}
            onChange={(event) => {
              setTyped(event.target.value);
              pathCheck.reset();
              if (selectedPath) onSelect("");
            }}
            disabled={busy}
          />
          <button
            type="submit"
            className="btn btn-secondary btn-sm manual-search-modal__action"
            disabled={busy || !typed.trim()}
          >
            {pathCheck.isPending ? "Checking…" : "Use path"}
          </button>
        </div>
        {pathCheck.error ? (
          <p className="artist-error-text" role="alert">
            {getApiErrorMessage(pathCheck.error, "Could not check that file.")}
          </p>
        ) : null}
        <p className="disk-file-panel__hint">
          Paste a path as Aurral or a download client sees it, or choose a file below. Aurral copies
          it into the Library and leaves the original where it is.
        </p>
      </form>

      <div className="disk-file-panel__browser" aria-busy={listing.isFetching}>
        {roots.length > 1 ? (
          <Select
            aria-label="Storage root"
            value={currentRoot ?? ""}
            options={roots.map((root) => ({ value: root, label: root }))}
            disabled={busy}
            onChange={(root) => {
              pathCheck.reset();
              setFolder(root);
            }}
          />
        ) : null}
        <p className="disk-file-panel__location">{data?.displayPath || "Storage"}</p>
        {data && (data.parent || data.entries.length > 0) ? (
          <ul className="disk-file-panel__list" aria-label="Folders and audio files">
            {data.parent ? (
              <li>
                <button
                  type="button"
                  className="disk-file-panel__entry"
                  onClick={() => setFolder(data.parent!)}
                  disabled={busy}
                >
                  <ArrowUp aria-hidden="true" />
                  <span>Up one folder</span>
                </button>
              </li>
            ) : null}
            {data.entries.map((entry) => (
              <li key={entry.path}>
                <button
                  type="button"
                  className={`disk-file-panel__entry${
                    entry.kind === "file" && selectedPath === entry.path ? " is-selected" : ""
                  }`}
                  aria-pressed={entry.kind === "file" ? selectedPath === entry.path : undefined}
                  onClick={() => {
                    pathCheck.reset();
                    if (entry.kind === "folder") setFolder(entry.path);
                    else onSelect(entry.path);
                  }}
                  disabled={busy}
                >
                  {entry.kind === "folder" ? (
                    <Folder aria-hidden="true" />
                  ) : (
                    <Music aria-hidden="true" />
                  )}
                  <span>{entry.name}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {listing.isFetching && !data ? (
          <p className="disk-file-panel__status">
            <DotLoader size="sm" label={null} /> Loading…
          </p>
        ) : null}
        {data && data.entries.length === 0 ? (
          <p className="disk-file-panel__status">No folders or audio files here.</p>
        ) : null}
        {listing.error ? (
          <p className="artist-error-text" role="alert">
            {getApiErrorMessage(listing.error, "Could not browse that folder.")}
          </p>
        ) : null}
      </div>
      {selectedPath ? (
        <p className="disk-file-panel__selected">
          Selected: <span>{selectedPath}</span>
        </p>
      ) : null}
    </div>
  );
}
