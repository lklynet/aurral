import { useState, type FormEvent } from "react";
import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { ArrowUp, Folder, Music, Search, X } from "../../components/icons";
import { Select } from "../../components/Select.tsx";
import { DotLoader } from "../../components/DotLoader.tsx";
import TooltipButton from "../../components/TooltipButton";
import { useDebouncedValue } from "../../hooks/useDebouncedValue.ts";
import { playlistJobsClient } from "../../utils/api/clients/playlistJobs.ts";
import { getApiErrorMessage } from "../../utils/api/errors.ts";
import "./DiskFilePanel.css";

const diskFiles = playlistJobsClient.jobs[":jobId"]["disk-files"];

type DiskEntry = { kind: "folder" | "file"; path: string; name: string; location?: string | null };
type DiskSearchData = { entries: DiskEntry[]; complete: boolean };
type DiskBrowseData = {
  path: string;
  displayPath: string;
  parent: string | null;
  roots: string[];
  entries: DiskEntry[];
};

function DiskEntryRow({
  entry,
  selectedPath,
  busy,
  showLocation,
  onOpenFolder,
  onSelectFile,
}: {
  entry: DiskEntry;
  selectedPath: string;
  busy: boolean;
  showLocation: boolean;
  onOpenFolder: (path: string) => void;
  onSelectFile: (path: string) => void;
}) {
  const isFile = entry.kind === "file";
  const isSelected = isFile && selectedPath === entry.path;
  return (
    <li>
      <button
        type="button"
        className={`disk-file-panel__entry${isSelected ? " is-selected" : ""}`}
        aria-pressed={isFile ? isSelected : undefined}
        onClick={() => (isFile ? onSelectFile(entry.path) : onOpenFolder(entry.path))}
        disabled={busy}
      >
        {isFile ? <Music aria-hidden="true" /> : <Folder aria-hidden="true" />}
        <span className={showLocation ? "disk-file-panel__entry-name" : undefined}>
          {entry.name}
        </span>
        {showLocation && entry.location ? (
          <span className="disk-file-panel__entry-location">{entry.location}</span>
        ) : null}
      </button>
    </li>
  );
}

function DiskSearchStatus({
  error,
  results,
  isFetching,
}: {
  error: unknown;
  results: DiskSearchData | undefined;
  isFetching: boolean;
}) {
  if (error) {
    return (
      <p className="artist-error-text" role="alert">
        {getApiErrorMessage(error, "Could not search that folder.")}
      </p>
    );
  }
  if (!results || (isFetching && results.entries.length === 0)) {
    return (
      <p className="disk-file-panel__status">
        <DotLoader size="sm" label={null} /> Searching…
      </p>
    );
  }
  if (results.entries.length === 0 && results.complete) {
    return <p className="disk-file-panel__status">No folders or audio files match.</p>;
  }
  if (!results.complete) {
    return (
      <p className="disk-file-panel__status">
        {results.entries.length === 0
          ? "Search stopped before checking every folder. Open a folder to search inside it."
          : "Showing the closest matches found so far. Open a folder to search inside it."}
      </p>
    );
  }
  return null;
}

function DiskBrowserBody({
  searching,
  results,
  searchFetching,
  searchError,
  data,
  selectedPath,
  busy,
  onOpenFolder,
  onSelectFile,
}: {
  searching: boolean;
  results: DiskSearchData | undefined;
  searchFetching: boolean;
  searchError: unknown;
  data: DiskBrowseData | undefined;
  selectedPath: string;
  busy: boolean;
  onOpenFolder: (path: string) => void;
  onSelectFile: (path: string) => void;
}) {
  if (searching) {
    return (
      <>
        {results && results.entries.length > 0 ? (
          <ul
            className="disk-file-panel__list"
            aria-label="Matching folders and audio files"
            aria-busy={searchFetching}
          >
            {results.entries.map((entry) => (
              <DiskEntryRow
                key={entry.path}
                entry={entry}
                selectedPath={selectedPath}
                busy={busy}
                showLocation
                onOpenFolder={onOpenFolder}
                onSelectFile={onSelectFile}
              />
            ))}
          </ul>
        ) : null}
        <DiskSearchStatus error={searchError} results={results} isFetching={searchFetching} />
      </>
    );
  }
  if (!data || (!data.parent && data.entries.length === 0)) return null;
  const parentPath = data.parent;
  return (
    <ul className="disk-file-panel__list" aria-label="Folders and audio files">
      {parentPath ? (
        <li>
          <button
            type="button"
            className="disk-file-panel__entry"
            onClick={() => onOpenFolder(parentPath)}
            disabled={busy}
          >
            <ArrowUp aria-hidden="true" />
            <span>Up one folder</span>
          </button>
        </li>
      ) : null}
      {data.entries.map((entry) => (
        <DiskEntryRow
          key={entry.path}
          entry={entry}
          selectedPath={selectedPath}
          busy={busy}
          showLocation={false}
          onOpenFolder={onOpenFolder}
          onSelectFile={onSelectFile}
        />
      ))}
    </ul>
  );
}

function DiskPathForm({
  typed,
  busy,
  checking,
  error,
  onChangeTyped,
  onSubmit,
}: {
  typed: string;
  busy: boolean;
  checking: boolean;
  error: unknown;
  onChangeTyped: (value: string) => void;
  onSubmit: (event: FormEvent) => void;
}) {
  return (
    <form className="manual-search-modal__controls" onSubmit={onSubmit}>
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
          onChange={(event) => onChangeTyped(event.target.value)}
          disabled={busy}
        />
        <button
          type="submit"
          className="btn btn-secondary btn-sm manual-search-modal__action"
          disabled={busy || !typed.trim()}
        >
          {checking ? "Checking…" : "Use path"}
        </button>
      </div>
      {error ? (
        <p className="artist-error-text" role="alert">
          {getApiErrorMessage(error, "Could not check that file.")}
        </p>
      ) : null}
      <p className="disk-file-panel__hint">
        Paste a path as Aurral or a download client sees it, or choose a file below. Aurral copies
        it into the Library and leaves the original where it is.
      </p>
    </form>
  );
}

function DiskSearchInput({
  search,
  disabled,
  onChange,
}: {
  search: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <label className="disk-file-panel__search">
      <Search aria-hidden="true" />
      <input
        type="search"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        value={search}
        placeholder="Search this folder"
        aria-label="Search folders and audio files in this folder"
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && search) {
            event.preventDefault();
            event.stopPropagation();
            onChange("");
          }
        }}
        disabled={disabled}
      />
      {search ? (
        <TooltipButton label="Clear search" onClick={() => onChange("")} className="btn">
          <X aria-hidden="true" />
        </TooltipButton>
      ) : null}
    </label>
  );
}

function resolveCurrentRoot(roots: string[], currentPath: string | undefined) {
  if (!currentPath) return "";
  return (
    roots
      .filter(
        (root) => currentPath === root || currentPath.startsWith(`${root.replace(/\/$/, "")}/`),
      )
      .sort((left, right) => right.length - left.length)[0] ?? ""
  );
}

function DiskBrowserFooterStatus({
  listingFetching,
  hasData,
  searching,
  emptyEntries,
  listingError,
}: {
  listingFetching: boolean;
  hasData: boolean;
  searching: boolean;
  emptyEntries: boolean;
  listingError: unknown;
}) {
  return (
    <>
      {listingFetching && !hasData ? (
        <p className="disk-file-panel__status">
          <DotLoader size="sm" label={null} /> Loading…
        </p>
      ) : null}
      {!searching && hasData && emptyEntries ? (
        <p className="disk-file-panel__status">No folders or audio files here.</p>
      ) : null}
      {listingError ? (
        <p className="artist-error-text" role="alert">
          {getApiErrorMessage(listingError, "Could not browse that folder.")}
        </p>
      ) : null}
    </>
  );
}

function useDiskFileQueries(jobId: string, folder: string | undefined, search: string) {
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
  const searchText = useDebouncedValue(search.trim(), 300);
  const searching = Boolean(search.trim());
  const found = useQuery({
    queryKey: ["disk-files-search", jobId, data?.path ?? "", searchText],
    queryFn: ({ signal }) =>
      parseResponse(
        diskFiles.search.$get(
          {
            param: { jobId: encodeURIComponent(jobId) },
            query: { q: searchText, ...(data?.path && { path: data.path }) },
          },
          { init: { signal } },
        ),
      ),
    enabled: Boolean(searchText && data?.path),
    placeholderData: keepPreviousData,
    staleTime: 10_000,
  });
  const results = searching && searchText ? found.data : undefined;
  return { listing, data, searching, found, results };
}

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
  const [search, setSearch] = useState("");
  const { listing, data, searching, found, results } = useDiskFileQueries(jobId, folder, search);
  const pathCheck = useMutation({
    mutationFn: (filePath: string) =>
      parseResponse(
        diskFiles.validate.$get({
          param: { jobId: encodeURIComponent(jobId) },
          query: { path: filePath },
        }),
      ),
  });
  const openFolder = (folderPath: string) => {
    pathCheck.reset();
    setSearch("");
    setFolder(folderPath);
  };
  const selectFile = (filePath: string) => {
    pathCheck.reset();
    onSelect(filePath);
  };
  const roots = data?.roots ?? [];
  const currentRoot = resolveCurrentRoot(roots, data?.path);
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
      <DiskPathForm
        typed={typed}
        busy={busy}
        checking={pathCheck.isPending}
        error={pathCheck.error}
        onChangeTyped={(value) => {
          setTyped(value);
          pathCheck.reset();
          if (selectedPath) onSelect("");
        }}
        onSubmit={handleTyped}
      />

      <div className="disk-file-panel__browser" aria-busy={listing.isFetching}>
        {roots.length > 1 ? (
          <Select
            aria-label="Storage root"
            value={currentRoot}
            options={roots.map((root) => ({ value: root, label: root }))}
            disabled={busy}
            onChange={openFolder}
          />
        ) : null}
        <DiskSearchInput search={search} disabled={busy || !data} onChange={setSearch} />
        <p className="disk-file-panel__location">{data?.displayPath || "Storage"}</p>
        <DiskBrowserBody
          searching={searching}
          results={results}
          searchFetching={found.isFetching}
          searchError={found.error}
          data={data}
          selectedPath={selectedPath}
          busy={busy}
          onOpenFolder={openFolder}
          onSelectFile={selectFile}
        />
        <DiskBrowserFooterStatus
          listingFetching={listing.isFetching}
          hasData={Boolean(data)}
          searching={searching}
          emptyEntries={data?.entries.length === 0}
          listingError={listing.error}
        />
      </div>
      {selectedPath ? (
        <p className="disk-file-panel__selected">
          Selected: <span>{selectedPath}</span>
        </p>
      ) : null}
    </div>
  );
}
