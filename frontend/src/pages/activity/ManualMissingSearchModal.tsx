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

export default function ManualMissingSearchModal({
  job,
  mode = "missing",
  playlistId = null,
  onClose,
  onQueued,
  onLocalFile,
  localOnly = false,
}: {
  job: ManualSearchJob | null;
  mode?: "missing" | "replacement";
  playlistId?: string | null;
  onClose: () => void;
  onQueued?: (job: ManualSearchJob) => void;
  onLocalFile?: (job: ManualSearchJob) => void;
  localOnly?: boolean;
}) {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [source, setSource] = useState<"clients" | "library" | "disk">("clients");
  const localSources = mode === "missing" && Boolean(onLocalFile);
  const sourceOptions = localSources
    ? ([
        ...(!localOnly ? ([{ id: "clients", label: "Download clients" }] as const) : []),
        { id: "library", label: "Library" },
        ...(isAdmin ? ([{ id: "disk", label: "File on disk" }] as const) : []),
      ] as const)
    : [];
  const selectedSource = localSources
    ? source === "disk" && !isAdmin
      ? "library"
      : localOnly && source === "clients"
        ? "library"
        : source
    : "clients";
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState("");
  const [selectedFileId, setSelectedFileId] = useState<number | null>(null);
  const [diskPath, setDiskPath] = useState("");
  const jobId = job?.id ?? "";
  const filesQuery = useQuery({
    queryKey: ["manual-search-library-files", jobId, playlistId, query],
    queryFn: ({ signal }) =>
      parseResponse(
        jobRoutes["library-files"].$get(
          {
            param: { jobId: encodeURIComponent(jobId) },
            query: { q: query, ...(playlistId && { playlistId }) },
          },
          { init: { signal } },
        ),
      ),
    enabled: Boolean(jobId && selectedSource === "library" && query.trim()),
    staleTime: 15_000,
  });
  const files = filesQuery.data?.files ?? [];
  const [selectedSourceId, setSelectedSourceId] = useState("");
  const [link, setLink] = useState("");
  const [searching, setSearching] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [search, setSearch] = useState<InferResponseType<typeof manualSearch.$post, 200> | null>(
    null,
  );
  const [selectedId, setSelectedId] = useState("");
  const [actionError, setActionError] = useState("");
  const searchRequestRef = useRef(0);
  const sourcesQuery = useQuery({
    queryKey: queryKeys.manualMissingSearchSources(job?.id, mode, playlistId),
    queryFn: ({ signal }) =>
      parseResponse(
        manualSearch.sources.$get(
          {
            param: { jobId: encodeURIComponent(job!.id) },
            query: { mode, ...(playlistId && { playlistId }) },
          },
          { init: { signal } },
        ),
      ),
    enabled: Boolean(jobId && selectedSource === "clients"),
    select: (data) => (Array.isArray(data?.sources) ? data.sources : []),
  });
  const sources = sourcesQuery.data ?? [];
  const loadingSources = sourcesQuery.isLoading;
  const sourceId = sources.some((source) => source.id === selectedSourceId)
    ? selectedSourceId
    : sources[0]?.id || "";
  const takesLink = sourceId === "ytdlp";
  const searchLink = takesLink ? link.trim() : "";
  const error =
    actionError ||
    (sourcesQuery.error
      ? getApiErrorMessage(sourcesQuery.error, "Could not load download clients")
      : "");

  const jobArtist = job?.artistName ?? "";
  const jobTrack = job?.trackName ?? "";
  useEffect(() => {
    searchRequestRef.current += 1;
    setSearching(false);
    setSearch(null);
    setSelectedId("");
    setActionError("");
    setSelectedSourceId("");
    setLink("");
    setSource("clients");
    const initial = defaultQuery({ id: jobId, artistName: jobArtist, trackName: jobTrack });
    setDraft(initial);
    setQuery(initial);
    setSelectedFileId(null);
    setDiskPath("");
  }, [jobId, jobArtist, jobTrack, mode, playlistId]);

  const selectedResult = useMemo(
    () => search?.results?.find((result) => result.id === selectedId) || null,
    [search, selectedId],
  );

  const runSearch = async () => {
    if (!job?.id || !sourceId || searching) return;
    const requestId = ++searchRequestRef.current;
    const jobId = job.id;
    setSearching(true);
    setSearch(null);
    setSelectedId("");
    setActionError("");
    try {
      const result = await parseResponse(
        manualSearch.$post(
          {
            param: { jobId: encodeURIComponent(jobId) },
            json: {
              sourceId,
              mode,
              ...(playlistId && { playlistId }),
              ...(searchLink && { link: searchLink }),
            },
          },
          { fetch: searchFetch },
        ),
      );
      if (searchRequestRef.current !== requestId) return;
      setSearch(result);
      if (searchLink && result.results.length === 1) setSelectedId(result.results[0]!.id);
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
      onClose?.();
    } catch (requestError) {
      setActionError(getApiErrorMessage(requestError, "The selected result could not be queued"));
    } finally {
      setSubmitting(false);
    }
  };

  const fromDisk = selectedSource === "disk";
  const canSubmitLocal = fromDisk
    ? Boolean(diskPath)
    : files.some((file) => file.fileId === selectedFileId);
  const handleSearch = (event: FormEvent) => {
    event.preventDefault();
    setSelectedFileId(null);
    setActionError("");
    setQuery(draft.trim());
  };
  const handleLink = async () => {
    if (!job || !canSubmitLocal || submitting) return;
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
              { param, json: { fileId: selectedFileId!, ...target } },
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
  const libraryError =
    actionError ||
    (filesQuery.error ? getApiErrorMessage(filesQuery.error, "Could not search the Library.") : "");
  const busy = loadingSources || searching || submitting;
  const resultCount = Array.isArray(search?.results) ? search.results.length : 0;

  return (
    <ModalShell
      open={Boolean(job)}
      className="manual-search-modal"
      title={mode === "replacement" ? "Manual replacement" : "Manual search"}
      description={`${job?.artistName || "Unknown artist"} · ${job?.trackName || "Unknown track"}`}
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
            disabled={
              selectedSource === "clients" ? !selectedResult || busy : !canSubmitLocal || submitting
            }
          >
            {submitting ? (
              <DotLoader size="sm" label={null} />
            ) : selectedSource === "library" ? (
              <Link className="artist-icon-sm" aria-hidden="true" />
            ) : (
              <Download className="artist-icon-sm" aria-hidden="true" />
            )}
            {selectedSource === "clients"
              ? "Download selected"
              : fromDisk
                ? "Import file"
                : "Link file"}
          </button>
        </>
      }
    >
      {sourceOptions.length > 1 ? (
        <div className="artist-segmented" role="group" aria-label="File source">
          {sourceOptions.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              className={`artist-segmented-button${selectedSource === id ? " is-active" : ""}`}
              aria-pressed={selectedSource === id}
              disabled={submitting}
              onClick={() => {
                setSource(id);
                setActionError("");
              }}
            >
              {label}
            </button>
          ))}
        </div>
      ) : null}
      {selectedSource === "clients" ? (
        <>
          <div className="manual-search-modal__controls">
            <label className="artist-field-label" htmlFor="manual-search-source">
              Download client
            </label>
            <div className="manual-search-modal__source-row">
              <Select
                id="manual-search-source"
                className="input input--tall"
                value={sourceId}
                onChange={(nextSourceId) => {
                  setSelectedSourceId(nextSourceId);
                  setSearch(null);
                  setSelectedId("");
                  setActionError("");
                }}
                disabled={busy}
                options={sources.map((source) => ({ value: source.id, label: source.label }))}
              />
              <button
                type="button"
                className="btn btn-secondary btn-sm manual-search-modal__action"
                onClick={runSearch}
                disabled={!sourceId || busy}
              >
                {searching ? (
                  <DotLoader size="sm" label={null} />
                ) : (
                  <Search className="artist-icon-sm" aria-hidden="true" />
                )}
                Search
              </button>
            </div>
            {takesLink ? (
              <>
                <label className="artist-field-label" htmlFor="manual-search-link">
                  YouTube link (optional)
                </label>
                <input
                  id="manual-search-link"
                  type="url"
                  inputMode="url"
                  className="input input--tall"
                  value={link}
                  onChange={(event) => setLink(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void runSearch();
                  }}
                  placeholder="https://youtu.be/…"
                  disabled={busy}
                />
              </>
            ) : null}
          </div>

          {loadingSources ? (
            <div className="manual-search-modal__loading">
              <DotLoader size="lg" label="Loading clients" />
            </div>
          ) : null}
          {!loadingSources && !error && sources.length === 0 ? (
            <p className="manual-search-modal__empty">
              Set up a download client in Settings → Downloads.
            </p>
          ) : null}
          {error ? (
            <p className="artist-error-text" role="alert">
              {error}
            </p>
          ) : null}
          {search && resultCount === 0 ? (
            <p className="manual-search-modal__empty">No results from this client.</p>
          ) : null}
          {resultCount > 0 ? (
            <fieldset className="manual-search-results">
              <legend>
                {resultCount} result{resultCount === 1 ? "" : "s"}
              </legend>
              <div className="manual-search-results__list">
                {search!.results.map((result) => (
                  <label
                    className={`manual-search-result${selectedId === result.id ? " is-selected" : ""}`}
                    key={result.id}
                  >
                    <input
                      type="radio"
                      name="manual-search-result"
                      value={result.id}
                      checked={selectedId === result.id}
                      onChange={() => setSelectedId(result.id)}
                    />
                    <span className="manual-search-result__content">
                      <strong>{result.title}</strong>
                      {result.subtitle ? <span>{result.subtitle}</span> : null}
                      {result.details?.length ? <small>{result.details.join(" · ")}</small> : null}
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          ) : null}
        </>
      ) : fromDisk && job ? (
        <>
          <DiskFilePanel
            jobId={job.id}
            selectedPath={diskPath}
            disabled={submitting}
            onSelect={(filePath) => {
              setDiskPath(filePath);
              setActionError("");
            }}
          />
          {actionError ? (
            <p className="artist-error-text" role="alert">
              {actionError}
            </p>
          ) : null}
        </>
      ) : (
        <>
          <form className="manual-search-modal__controls" onSubmit={handleSearch}>
            <label className="artist-field-label" htmlFor="link-library-file-query">
              Search the Library
            </label>
            <div className="manual-search-modal__source-row">
              <input
                id="link-library-file-query"
                type="search"
                className="input input--tall"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                placeholder="Artist, title, or album"
                disabled={submitting}
              />
              <button
                type="submit"
                className="btn btn-secondary btn-sm manual-search-modal__action"
                disabled={!draft.trim() || submitting || filesQuery.isFetching}
              >
                {filesQuery.isFetching ? (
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
          {filesQuery.isSuccess && files.length === 0 ? (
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
                      onChange={() => setSelectedFileId(file.fileId)}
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
      )}
    </ModalShell>
  );
}
