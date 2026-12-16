import { useAuth } from "../../contexts/AuthContext";
import { DiskFilePanel } from "./DiskFilePanel.tsx";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Download, Link, Search } from "../../components/icons";
import { ModalShell } from "../../components/PlaylistModals.tsx";
import { DotLoader } from "../../components/DotLoader.tsx";
import { Select } from "../../components/Select.tsx";
import { parseResponse, type InferResponseType } from "hono/client";
import { playlistJobsClient } from "../../utils/api/clients/playlistJobs.ts";
import { apiFetchWithin } from "../../utils/api/core.ts";
import { queryKeys } from "../../queryClient.ts";
import { getApiErrorMessage } from "../../utils/api/errors.ts";

const jobRoutes = playlistJobsClient.jobs[":jobId"];
const manualSearch = jobRoutes["manual-search"];
const searchFetch = apiFetchWithin(150_000);

export type ManualSearchJob = { id: string; trackName?: string | null; artistName?: string | null };

const formatDuration = (durationMs: number) => {
  const seconds = Math.floor(durationMs / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

const defaultQuery = (job: ManualSearchJob | null) =>
  [job?.artistName, job?.trackName].filter(Boolean).join(" ");

type ManualSearchSource = "clients" | "library" | "disk";
type ManualSearchResponse = InferResponseType<typeof manualSearch.$post, 200>;
type ManualClient = InferResponseType<typeof manualSearch.sources.$get, 200>["sources"][number];
type LibraryFileResult = InferResponseType<
  (typeof jobRoutes)["library-files"]["$get"],
  200
>["files"][number];

type ManualSearchMode = "missing" | "replacement" | "review";

const MODAL_DEFAULTS = {
  mode: "missing" as ManualSearchMode,
  playlistId: null as string | null,
  localOnly: false,
};

function buildSourceOptions(localSources: boolean, localOnly: boolean, isAdmin: boolean) {
  if (!localSources) return [];
  const options: { id: ManualSearchSource; label: string }[] = [];
  if (!localOnly) options.push({ id: "clients", label: "Download clients" });
  options.push({ id: "library", label: "Library" });
  if (isAdmin) options.push({ id: "disk", label: "File on disk" });
  return options;
}

function resolveSelectedSource(
  localSources: boolean,
  isAdmin: boolean,
  localOnly: boolean,
  source: ManualSearchSource,
): ManualSearchSource {
  if (!localSources) return "clients";
  if (source === "disk" && !isAdmin) return "library";
  if (localOnly && source === "clients") return "library";
  return source;
}

function ManualSubmitIcon({
  submitting,
  selectedSource,
}: {
  submitting: boolean;
  selectedSource: ManualSearchSource;
}) {
  if (submitting) return <DotLoader size="sm" label={null} />;
  if (selectedSource === "library") return <Link className="artist-icon-sm" aria-hidden="true" />;
  return <Download className="artist-icon-sm" aria-hidden="true" />;
}

function getManualSubmitLabel(selectedSource: ManualSearchSource) {
  if (selectedSource === "clients") return "Download selected";
  return selectedSource === "disk" ? "Import file" : "Link file";
}

function ManualClientsStatus({
  loadingSources,
  error,
  sourcesCount,
  hasSearch,
  resultsCount,
}: {
  loadingSources: boolean;
  error: string;
  sourcesCount: number;
  hasSearch: boolean;
  resultsCount: number;
}) {
  return (
    <>
      {loadingSources ? (
        <div className="manual-search-modal__loading">
          <DotLoader size="lg" label="Loading clients" />
        </div>
      ) : null}
      {!loadingSources && !error && sourcesCount === 0 ? (
        <p className="manual-search-modal__empty">
          Set up a download client in Settings → Downloads.
        </p>
      ) : null}
      {error ? (
        <p className="artist-error-text" role="alert">
          {error}
        </p>
      ) : null}
      {hasSearch && resultsCount === 0 ? (
        <p className="manual-search-modal__empty">No results from this client.</p>
      ) : null}
    </>
  );
}

function ManualClientsPanel({
  sourceId,
  sources,
  input,
  loadingSources,
  searching,
  busy,
  error,
  search,
  selectedId,
  onSelectSourceId,
  onChangeInput,
  onRunSearch,
  onSelectResult,
}: {
  sourceId: string;
  sources: ManualClient[];
  input: string;
  loadingSources: boolean;
  searching: boolean;
  busy: boolean;
  error: string;
  search: ManualSearchResponse | null;
  selectedId: string;
  onSelectSourceId: (id: string) => void;
  onChangeInput: (value: string) => void;
  onRunSearch: () => void;
  onSelectResult: (id: string) => void;
}) {
  const results = search?.results ?? [];
  const clientInput = sources.find((entry) => entry.id === sourceId)?.input;
  const searchButton = (
    <button
      type="submit"
      className="btn btn-secondary btn-sm manual-search-modal__action"
      disabled={!sourceId || busy}
    >
      {searching ? (
        <DotLoader size="sm" label={null} />
      ) : (
        <Search className="artist-icon-sm" aria-hidden="true" />
      )}
      Search
    </button>
  );
  const sourceSelect = (
    <Select
      id="manual-search-source"
      className="input input--tall"
      value={sourceId}
      onChange={onSelectSourceId}
      disabled={busy}
      options={sources.map((entry) => ({ value: entry.id, label: entry.label }))}
    />
  );
  return (
    <>
      <form
        className="manual-search-modal__controls"
        onSubmit={(event) => {
          event.preventDefault();
          onRunSearch();
        }}
      >
        <label className="artist-field-label" htmlFor="manual-search-source">
          Download client
        </label>
        {clientInput ? (
          <>
            {sourceSelect}
            <label className="artist-field-label" htmlFor="manual-search-input">
              {clientInput.label}
            </label>
            <div className="manual-search-modal__source-row">
              <input
                id="manual-search-input"
                type="text"
                className="input input--tall"
                value={input}
                onChange={(event) => onChangeInput(event.target.value)}
                placeholder={clientInput.placeholder}
                maxLength={2000}
                disabled={busy}
              />
              {searchButton}
            </div>
          </>
        ) : (
          <div className="manual-search-modal__source-row">
            {sourceSelect}
            {searchButton}
          </div>
        )}
      </form>
      <ManualClientsStatus
        loadingSources={loadingSources}
        error={error}
        sourcesCount={sources.length}
        hasSearch={Boolean(search)}
        resultsCount={results.length}
      />
      {results.length > 0 ? (
        <fieldset className="manual-search-results">
          <legend>
            {results.length} result{results.length === 1 ? "" : "s"}
          </legend>
          <div className="manual-search-results__list">
            {results.map((result) => (
              <label
                className={`manual-search-result${selectedId === result.id ? " is-selected" : ""}`}
                key={result.id}
              >
                <input
                  type="radio"
                  name="manual-search-result"
                  value={result.id}
                  checked={selectedId === result.id}
                  onChange={() => onSelectResult(result.id)}
                />
                <span className="manual-search-result__content">
                  <strong>{result.title}</strong>
                  {result.subtitle ? <span>{result.subtitle}</span> : null}
                  {result.details.length ? <small>{result.details.join(" · ")}</small> : null}
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      ) : null}
    </>
  );
}

function ManualLibraryFilesPanel({
  draft,
  submitting,
  fetching,
  isSuccess,
  libraryError,
  files,
  selectedFileId,
  onChangeDraft,
  onSearch,
  onSelectFile,
}: {
  draft: string;
  submitting: boolean;
  fetching: boolean;
  isSuccess: boolean;
  libraryError: string;
  files: LibraryFileResult[];
  selectedFileId: number | null;
  onChangeDraft: (value: string) => void;
  onSearch: (event: FormEvent) => void;
  onSelectFile: (fileId: number) => void;
}) {
  return (
    <>
      <form className="manual-search-modal__controls" onSubmit={onSearch}>
        <label className="artist-field-label" htmlFor="link-library-file-query">
          Search the Library
        </label>
        <div className="manual-search-modal__source-row">
          <input
            id="link-library-file-query"
            type="search"
            className="input input--tall"
            value={draft}
            onChange={(event) => onChangeDraft(event.target.value)}
            placeholder="Artist, title, or album"
            disabled={submitting}
          />
          <button
            type="submit"
            className="btn btn-secondary btn-sm manual-search-modal__action"
            disabled={!draft.trim() || submitting || fetching}
          >
            {fetching ? (
              <DotLoader size="sm" label={null} />
            ) : (
              <Search className="artist-icon-sm" aria-hidden="true" />
            )}
            Search
          </button>
        </div>
      </form>
      {libraryError ? (
        <p className="artist-error-text" role="alert">
          {libraryError}
        </p>
      ) : null}
      {isSuccess && files.length === 0 ? (
        <p className="manual-search-modal__empty">
          No Library files match. Try fewer words, or only the title.
        </p>
      ) : null}
      {files.length > 0 ? (
        <fieldset className="manual-search-results">
          <legend>
            {files.length} file{files.length === 1 ? "" : "s"}
          </legend>
          <div className="manual-search-results__list">
            {files.map((file) => (
              <label
                className={`manual-search-result${selectedFileId === file.fileId ? " is-selected" : ""}`}
                key={file.fileId}
              >
                <input
                  type="radio"
                  name="link-library-file"
                  value={file.fileId}
                  checked={selectedFileId === file.fileId}
                  onChange={() => onSelectFile(file.fileId)}
                  disabled={submitting}
                />
                <span className="manual-search-result__content">
                  <strong>{file.title}</strong>
                  <span>
                    {[file.artistName, file.albumTitle].filter(Boolean).join(" · ") ||
                      "Unknown artist"}
                  </span>
                  {file.format || file.durationMs ? (
                    <small>
                      {[
                        file.format?.toUpperCase(),
                        file.durationMs ? formatDuration(file.durationMs) : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </small>
                  ) : null}
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      ) : null}
    </>
  );
}

function ManualSearchBody({
  selectedSource,
  job,
  diskPath,
  submitting,
  actionError,
  clientsProps,
  libraryProps,
  onSelectDiskPath,
}: {
  selectedSource: ManualSearchSource;
  job: ManualSearchJob | null;
  diskPath: string;
  submitting: boolean;
  actionError: string;
  clientsProps: Parameters<typeof ManualClientsPanel>[0];
  libraryProps: Parameters<typeof ManualLibraryFilesPanel>[0];
  onSelectDiskPath: (path: string) => void;
}) {
  if (selectedSource === "clients") return <ManualClientsPanel {...clientsProps} />;
  if (selectedSource === "disk" && job) {
    return (
      <>
        <DiskFilePanel
          jobId={job.id}
          selectedPath={diskPath}
          disabled={submitting}
          onSelect={onSelectDiskPath}
        />
        {actionError ? (
          <p className="artist-error-text" role="alert">
            {actionError}
          </p>
        ) : null}
      </>
    );
  }
  return <ManualLibraryFilesPanel {...libraryProps} />;
}

function resolveActionOrQueryError(actionError: string, queryError: unknown, fallback: string) {
  if (actionError) return actionError;
  return queryError ? getApiErrorMessage(queryError, fallback) : "";
}

function useManualSearchQueries(params: {
  jobId: string;
  mode: ManualSearchMode;
  playlistId: string | null;
  selectedSource: ManualSearchSource;
  query: string;
  selectedSourceId: string;
  actionError: string;
}) {
  const filesQuery = useQuery({
    queryKey: ["manual-search-library-files", params.jobId, params.playlistId, params.query],
    queryFn: ({ signal }) =>
      parseResponse(
        jobRoutes["library-files"].$get(
          {
            param: { jobId: encodeURIComponent(params.jobId) },
            query: { q: params.query, ...(params.playlistId && { playlistId: params.playlistId }) },
          },
          { init: { signal } },
        ),
      ),
    enabled: Boolean(params.jobId && params.selectedSource === "library" && params.query.trim()),
    staleTime: 15_000,
  });
  const sourcesQuery = useQuery({
    queryKey: queryKeys.manualMissingSearchSources(
      params.jobId || undefined,
      params.mode,
      params.playlistId,
    ),
    queryFn: ({ signal }) =>
      parseResponse(
        manualSearch.sources.$get(
          {
            param: { jobId: encodeURIComponent(params.jobId) },
            query: {
              mode: params.mode,
              ...(params.playlistId && { playlistId: params.playlistId }),
            },
          },
          { init: { signal } },
        ),
      ),
    enabled: Boolean(params.jobId && params.selectedSource === "clients"),
    select: (data) => (Array.isArray(data.sources) ? data.sources : []),
  });
  const sources = sourcesQuery.data ?? [];
  const sourceId = sources.some((entry) => entry.id === params.selectedSourceId)
    ? params.selectedSourceId
    : sources[0]?.id || "";

  return {
    filesQuery,
    files: filesQuery.data?.files ?? [],
    sources,
    loadingSources: sourcesQuery.isLoading,
    sourceId,
    error: resolveActionOrQueryError(
      params.actionError,
      sourcesQuery.error,
      "Could not load download clients",
    ),
    libraryError: resolveActionOrQueryError(
      params.actionError,
      filesQuery.error,
      "Could not search the Library.",
    ),
  };
}

function ManualSourceTabs({
  sourceOptions,
  selectedSource,
  submitting,
  onSelectSource,
}: {
  sourceOptions: { id: ManualSearchSource; label: string }[];
  selectedSource: ManualSearchSource;
  submitting: boolean;
  onSelectSource: (id: ManualSearchSource) => void;
}) {
  if (sourceOptions.length <= 1) return null;
  return (
    <div className="artist-segmented" role="group" aria-label="File source">
      {sourceOptions.map(({ id, label }) => (
        <button
          key={id}
          type="button"
          className={`artist-segmented-button${selectedSource === id ? " is-active" : ""}`}
          aria-pressed={selectedSource === id}
          disabled={submitting}
          onClick={() => onSelectSource(id)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

function formatJobDescription(job: ManualSearchJob | null) {
  return `${job?.artistName || "Unknown artist"} · ${job?.trackName || "Unknown track"}`;
}

function resolveJobIdentity(job: ManualSearchJob | null) {
  return {
    jobId: job?.id ?? "",
    jobArtist: job?.artistName ?? "",
    jobTrack: job?.trackName ?? "",
  };
}

function isManualSubmitDisabled(params: {
  selectedSource: ManualSearchSource;
  hasSelectedResult: boolean;
  busy: boolean;
  canSubmitLocal: boolean;
  submitting: boolean;
}) {
  if (params.selectedSource === "clients") return !params.hasSelectedResult || params.busy;
  return !params.canSubmitLocal || params.submitting;
}

export default function ManualMissingSearchModal(rawProps: {
  job: ManualSearchJob | null;
  mode?: ManualSearchMode;
  playlistId?: string | null;
  onClose: () => void;
  onQueued?: (job: ManualSearchJob) => void;
  onLocalFile?: (job: ManualSearchJob) => void;
  localOnly?: boolean;
}) {
  const { job, mode, playlistId, onClose, onQueued, onLocalFile, localOnly } = {
    ...MODAL_DEFAULTS,
    ...rawProps,
  };
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [source, setSource] = useState<ManualSearchSource>("clients");
  const localSources = mode === "missing" && Boolean(onLocalFile);
  const sourceOptions = buildSourceOptions(localSources, localOnly, isAdmin);
  const selectedSource = resolveSelectedSource(localSources, isAdmin, localOnly, source);
  const { jobId, jobArtist, jobTrack } = resolveJobIdentity(job);
  const initialQuery = defaultQuery({ id: jobId, artistName: jobArtist, trackName: jobTrack });
  const [draft, setDraft] = useState(initialQuery);
  const [query, setQuery] = useState(initialQuery);
  const [selectedFileId, setSelectedFileId] = useState<number | null>(null);
  const [diskPath, setDiskPath] = useState("");
  const [selectedSourceId, setSelectedSourceId] = useState("");
  const [clientInput, setClientInput] = useState("");
  const [searching, setSearching] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [search, setSearch] = useState<ManualSearchResponse | null>(null);
  const [selectedId, setSelectedId] = useState("");
  const [actionError, setActionError] = useState("");
  const searchRequestRef = useRef(0);

  const queries = useManualSearchQueries({
    jobId,
    mode,
    playlistId,
    selectedSource,
    query,
    selectedSourceId,
    actionError,
  });

  const resetKey = `${jobId}\0${jobArtist}\0${jobTrack}\0${mode}\0${playlistId ?? ""}`;
  const [prevResetKey, setPrevResetKey] = useState(resetKey);
  if (prevResetKey !== resetKey) {
    setPrevResetKey(resetKey);
    setSearching(false);
    setSearch(null);
    setSelectedId("");
    setActionError("");
    setSelectedSourceId("");
    setClientInput("");
    setSource("clients");
    const initial = defaultQuery({ id: jobId, artistName: jobArtist, trackName: jobTrack });
    setDraft(initial);
    setQuery(initial);
    setSelectedFileId(null);
    setDiskPath("");
  }

  useEffect(() => {
    searchRequestRef.current += 1;
  }, [resetKey]);

  const selectedResult = useMemo(
    () => search?.results.find((result) => result.id === selectedId) || null,
    [search, selectedId],
  );

  const runSearch = async () => {
    if (!job?.id || !queries.sourceId || searching) return;
    const input = clientInput.trim();
    const requestId = ++searchRequestRef.current;
    setSearching(true);
    setSearch(null);
    setSelectedId("");
    setActionError("");
    try {
      const result = await parseResponse(
        manualSearch.$post(
          {
            param: { jobId: encodeURIComponent(job.id) },
            json: {
              sourceId: queries.sourceId,
              mode,
              ...(playlistId && { playlistId }),
              ...(input && { input }),
            },
          },
          { fetch: searchFetch },
        ),
      );
      if (searchRequestRef.current === requestId) setSearch(result);
    } catch (requestError) {
      if (searchRequestRef.current === requestId) {
        setActionError(
          getApiErrorMessage(requestError, "The selected download client could not be searched"),
        );
      }
    } finally {
      if (searchRequestRef.current === requestId) setSearching(false);
    }
  };

  const queueSelection = async () => {
    if (!job?.id || !search?.sessionId || !selectedResult || submitting) return;
    setSubmitting(true);
    setActionError("");
    try {
      await parseResponse(
        manualSearch.select.$post({
          param: { jobId: encodeURIComponent(job.id) },
          json: { sessionId: search.sessionId, resultId: selectedResult.id },
        }),
      );
      onQueued?.(job);
      onClose();
    } catch (requestError) {
      setActionError(getApiErrorMessage(requestError, "The selected result could not be queued"));
    } finally {
      setSubmitting(false);
    }
  };

  const fromDisk = selectedSource === "disk";
  const canSubmitLocal = fromDisk
    ? Boolean(diskPath)
    : queries.files.some((file) => file.fileId === selectedFileId);
  const handleSearch = (event: FormEvent) => {
    event.preventDefault();
    setSelectedFileId(null);
    setActionError("");
    setQuery(draft.trim());
  };
  const handleLink = async () => {
    if (!job || !canSubmitLocal || submitting) return;
    if (!fromDisk && selectedFileId == null) return;
    setSubmitting(true);
    setActionError("");
    try {
      const param = { jobId: encodeURIComponent(job.id) };
      const target = playlistId ? { playlistId } : {};
      await parseResponse(
        fromDisk
          ? jobRoutes["import-file"].$post(
              { param, json: { path: diskPath, ...target } },
              { fetch: apiFetchWithin(600_000) },
            )
          : jobRoutes["link-file"].$post(
              { param, json: { fileId: selectedFileId ?? 0, ...target } },
              { fetch: apiFetchWithin(70_000) },
            ),
      );
    } catch (err) {
      setActionError(
        getApiErrorMessage(
          err,
          fromDisk ? "Could not import the file." : "Could not link the file.",
        ),
      );
      return;
    } finally {
      setSubmitting(false);
    }
    onLocalFile?.(job);
    onClose();
  };
  const busy = [queries.loadingSources, searching, submitting].some(Boolean);
  const submitDisabled = isManualSubmitDisabled({
    selectedSource,
    hasSelectedResult: Boolean(selectedResult),
    busy,
    canSubmitLocal,
    submitting,
  });

  return (
    <ModalShell
      open={Boolean(job)}
      className="manual-search-modal"
      title={mode === "replacement" ? "Manual replacement" : "Manual search"}
      description={formatJobDescription(job)}
      onClose={onClose}
      disableClose={submitting}
      footer={
        <>
          <button
            type="button"
            className="btn btn-secondary manual-search-modal__action"
            onClick={onClose}
            disabled={submitting}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary manual-search-modal__action"
            onClick={selectedSource === "clients" ? queueSelection : handleLink}
            disabled={submitDisabled}
          >
            <ManualSubmitIcon submitting={submitting} selectedSource={selectedSource} />
            {getManualSubmitLabel(selectedSource)}
          </button>
        </>
      }
    >
      <ManualSourceTabs
        sourceOptions={sourceOptions}
        selectedSource={selectedSource}
        submitting={submitting}
        onSelectSource={(id) => {
          setSource(id);
          setActionError("");
        }}
      />
      <ManualSearchBody
        selectedSource={selectedSource}
        job={job}
        diskPath={diskPath}
        submitting={submitting}
        actionError={actionError}
        onSelectDiskPath={(filePath) => {
          setDiskPath(filePath);
          setActionError("");
        }}
        clientsProps={{
          sourceId: queries.sourceId,
          sources: queries.sources,
          input: clientInput,
          loadingSources: queries.loadingSources,
          searching,
          busy,
          error: queries.error,
          search,
          selectedId,
          onSelectSourceId: (nextSourceId) => {
            setSelectedSourceId(nextSourceId);
            setClientInput("");
            setSearch(null);
            setSelectedId("");
            setActionError("");
          },
          onChangeInput: setClientInput,
          onRunSearch: () => void runSearch(),
          onSelectResult: setSelectedId,
        }}
        libraryProps={{
          draft,
          submitting,
          fetching: queries.filesQuery.isFetching,
          isSuccess: queries.filesQuery.isSuccess,
          libraryError: queries.libraryError,
          files: queries.files,
          selectedFileId,
          onChangeDraft: setDraft,
          onSearch: handleSearch,
          onSelectFile: setSelectedFileId,
        }}
      />
    </ModalShell>
  );
}
