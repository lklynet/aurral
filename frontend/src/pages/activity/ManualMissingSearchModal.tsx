import { useAuth } from "../../contexts/AuthContext";
import { DiskFilePanel } from "./DiskFilePanel.tsx";
import { UploadFilePanel } from "./UploadFilePanel.tsx";
import {
  ManualSearchClientsPanel,
  type ManualClient,
  type ManualSearchResponse,
} from "./ManualSearchClientsPanel.tsx";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Download, Link, Search, Upload } from "../../components/icons";
import { ModalShell } from "../../components/PlaylistModals.tsx";
import { DotLoader } from "../../components/DotLoader.tsx";
import TooltipButton from "../../components/TooltipButton";
import { playbackAction } from "../../components/playbackAction";
import { useTrackPlayback } from "../../hooks/useTrackPlayback";
import { normalizeQueueTrack } from "../../utils/audioQueue";
import { parseResponse, type InferResponseType } from "hono/client";
import { playlistJobsClient } from "../../utils/api/clients/playlistJobs.ts";
import { apiFetchWithin } from "../../utils/api/core.ts";
import { getLibraryFileStreamUrl } from "../../utils/api/playlistUrls.ts";
import { queryKeys } from "../../queryClient.ts";
import { getApiErrorMessage } from "../../utils/api/errors.ts";
import "./ManualMissingSearchModal.css";

const jobRoutes = playlistJobsClient.jobs[":jobId"];
const manualSearch = jobRoutes["manual-search"];
const searchFetch = apiFetchWithin(150_000);

export type ManualSearchJob = {
  id: string;
  trackName?: string | null;
  artistName?: string | null;
  albumName?: string | null;
  durationMs?: number | null;
  qualityLabel?: string | null;
};

const formatDuration = (durationMs: number) => {
  const seconds = Math.round(durationMs / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

const defaultQuery = (job: ManualSearchJob | null) =>
  [job?.artistName, job?.trackName].filter(Boolean).join(" ");

type ManualSearchSource = "clients" | "upload" | "library" | "disk";
type SourcesResponse = InferResponseType<typeof manualSearch.sources.$get, 200>;
type ManualSearchContext = SourcesResponse["context"];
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

function buildSourceOptions({
  mode,
  localOnly,
  hasLocalHandler,
  isAdmin,
  canUploadTools,
  canLinkLibrary,
}: {
  mode: ManualSearchMode;
  localOnly: boolean;
  hasLocalHandler: boolean;
  isAdmin: boolean;
  canUploadTools: boolean;
  canLinkLibrary: boolean;
}) {
  const options: { id: ManualSearchSource; label: string }[] = [];
  if (!localOnly) options.push({ id: "clients", label: "Download clients" });
  if (!hasLocalHandler) return options;
  const allowDisk = isAdmin && (mode === "missing" || canUploadTools);
  const allowLibrary = mode === "missing" || (canLinkLibrary && canUploadTools);
  if (canUploadTools) options.push({ id: "upload", label: "Upload file" });
  if (allowLibrary) options.push({ id: "library", label: "Library" });
  if (allowDisk) options.push({ id: "disk", label: "File on disk" });
  return options;
}

function resolveSelectedSource(
  options: { id: ManualSearchSource; label: string }[],
  source: ManualSearchSource,
): ManualSearchSource {
  if (options.some((entry) => entry.id === source)) return source;
  return options[0]?.id ?? "clients";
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
  if (selectedSource === "upload") return <Upload className="artist-icon-sm" aria-hidden="true" />;
  return <Download className="artist-icon-sm" aria-hidden="true" />;
}

function getManualSubmitLabel(selectedSource: ManualSearchSource, mode: ManualSearchMode) {
  if (selectedSource === "clients") return "Download selected";
  if (selectedSource === "upload") {
    return mode === "replacement" ? "Upload and replace" : "Upload and import";
  }
  if (selectedSource === "disk") {
    return mode === "replacement" ? "Replace with file" : "Import file";
  }
  return mode === "replacement" ? "Replace with file" : "Link file";
}

function LibraryFilePreviewButton({
  jobId,
  playlistId,
  mode,
  file,
}: {
  jobId: string;
  playlistId?: string | null;
  mode: ManualSearchMode;
  file: LibraryFileResult;
}) {
  const { playback } = useTrackPlayback();
  const control = playback(
    normalizeQueueTrack({
      id: `manual-library-file:${file.fileId}`,
      src: getLibraryFileStreamUrl(jobId, file.fileId, playlistId, mode),
      title: file.title,
      artist: file.artistName || "Unknown artist",
      album: file.albumTitle || "",
      isPreview: true,
    }),
  );
  if (!control.onPlay) return null;
  const { Icon, label } = playbackAction(control);
  return (
    <TooltipButton
      label={label}
      className="btn btn-ghost btn-icon manual-search-result__icon-btn"
      onClick={control.onPlay}
      aria-pressed={control.playing}
    >
      {control.loading ? <DotLoader size="sm" label={null} /> : <Icon aria-hidden="true" />}
    </TooltipButton>
  );
}

function ManualLibraryFilesPanel({
  jobId,
  playlistId,
  mode,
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
  jobId: string;
  playlistId?: string | null;
  mode: ManualSearchMode;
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
          <div className="manual-search-results__header">
            <legend>
              {files.length} file{files.length === 1 ? "" : "s"}
            </legend>
          </div>
          <div className="manual-search-results__list">
            {files.map((file) => (
              <div
                className={`manual-search-result${selectedFileId === file.fileId ? " is-selected" : ""}`}
                key={file.fileId}
              >
                <label className="manual-search-result__pick">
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
                <div className="manual-search-result__actions">
                  <LibraryFilePreviewButton
                    jobId={jobId}
                    playlistId={playlistId}
                    mode={mode}
                    file={file}
                  />
                </div>
              </div>
            ))}
          </div>
        </fieldset>
      ) : null}
    </>
  );
}

function ManualSearchBody({
  selectedSource,
  mode,
  job,
  diskPath,
  uploadFile,
  submitting,
  actionError,
  clientsProps,
  libraryProps,
  onSelectDiskPath,
  onSelectUploadFile,
  onUploadValidationError,
}: {
  selectedSource: ManualSearchSource;
  mode: ManualSearchMode;
  job: ManualSearchJob | null;
  diskPath: string;
  uploadFile: File | null;
  submitting: boolean;
  actionError: string;
  clientsProps: Parameters<typeof ManualSearchClientsPanel>[0];
  libraryProps: Parameters<typeof ManualLibraryFilesPanel>[0];
  onSelectDiskPath: (path: string) => void;
  onSelectUploadFile: (file: File | null) => void;
  onUploadValidationError: (message: string) => void;
}) {
  if (selectedSource === "clients") return <ManualSearchClientsPanel {...clientsProps} />;
  if (selectedSource === "upload") {
    return (
      <UploadFilePanel
        mode={mode}
        file={uploadFile}
        artistName={job?.artistName || ""}
        trackName={job?.trackName || ""}
        disabled={submitting}
        error={actionError}
        onSelectFile={onSelectUploadFile}
        onValidationError={onUploadValidationError}
      />
    );
  }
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

function resolveActiveSourceId(sources: ManualClient[], selectedSourceId: string) {
  if (sources.some((entry) => entry.id === selectedSourceId)) return selectedSourceId;
  return sources[0]?.id || "";
}

function useManualSourcesQuery(params: {
  jobId: string;
  mode: ManualSearchMode;
  playlistId: string | null;
  localOnly: boolean;
  selectedSourceId: string;
  actionError: string;
}) {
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
    enabled: Boolean(params.jobId && !params.localOnly),
  });
  const sources: ManualClient[] = Array.isArray(sourcesQuery.data?.sources)
    ? sourcesQuery.data.sources
    : [];
  return {
    sources,
    context: sourcesQuery.data?.context ?? null,
    loadingSources: sourcesQuery.isLoading,
    sourceId: resolveActiveSourceId(sources, params.selectedSourceId),
    error: resolveActionOrQueryError(
      params.actionError,
      sourcesQuery.error,
      "Could not load download clients",
    ),
  };
}

function useManualLibraryFilesQuery(params: {
  jobId: string;
  mode: ManualSearchMode;
  playlistId: string | null;
  selectedSource: ManualSearchSource;
  query: string;
  actionError: string;
}) {
  const filesQuery = useQuery({
    queryKey: [
      "manual-search-library-files",
      params.jobId,
      params.mode,
      params.playlistId,
      params.query,
    ],
    queryFn: ({ signal }) =>
      parseResponse(
        jobRoutes["library-files"].$get(
          {
            param: { jobId: encodeURIComponent(params.jobId) },
            query: {
              q: params.query,
              ...(params.mode !== "missing" && { mode: params.mode }),
              ...(params.playlistId && { playlistId: params.playlistId }),
            },
          },
          { init: { signal } },
        ),
      ),
    enabled: Boolean(params.jobId && params.selectedSource === "library" && params.query.trim()),
    staleTime: 15_000,
  });
  return {
    filesQuery,
    files: filesQuery.data?.files ?? [],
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

const firstString = (...values: Array<string | null | undefined>) =>
  values.find((value) => Boolean(value)) || null;

function readTrackDetails(job: ManualSearchJob | null, context: ManualSearchContext | null) {
  const ctx: Partial<ManualSearchContext> = context ?? {};
  const item: Partial<ManualSearchJob> = job ?? {};
  return {
    artist: firstString(ctx.artistName, item.artistName) || "Unknown artist",
    track: firstString(ctx.trackName, item.trackName) || "Unknown track",
    album: firstString(ctx.albumName, item.albumName),
    durationMs: ctx.durationMs ?? item.durationMs ?? null,
    currentQuality: firstString(ctx.currentQuality, item.qualityLabel),
  };
}

function formatJobDescription(
  job: ManualSearchJob | null,
  context: ManualSearchContext | null,
  mode: ManualSearchMode,
) {
  const { artist, track, album, durationMs, currentQuality } = readTrackDetails(job, context);
  const parts = [artist, track];
  if (album && album.toLowerCase() !== track.toLowerCase()) parts.push(album);
  if (durationMs && durationMs > 0) parts.push(formatDuration(durationMs));
  const displayedQuality =
    context?.currentQuality || (mode === "replacement" ? currentQuality : null);
  if (displayedQuality) parts.push(`Current: ${displayedQuality}`);
  return parts.join(" · ");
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

function canSubmitLocalSource(params: {
  selectedSource: ManualSearchSource;
  uploadFile: File | null;
  diskPath: string;
  selectedFileId: number | null;
  files: LibraryFileResult[];
}) {
  if (params.selectedSource === "upload") return Boolean(params.uploadFile);
  if (params.selectedSource === "disk") return Boolean(params.diskPath);
  return params.files.some((file) => file.fileId === params.selectedFileId);
}

function localSubmitErrorFallback(selectedSource: ManualSearchSource) {
  if (selectedSource === "upload") return "Could not upload the file.";
  if (selectedSource === "disk") return "Could not import the file.";
  return "Could not link the file.";
}

async function submitLocalSource(params: {
  selectedSource: ManualSearchSource;
  jobId: string;
  mode: ManualSearchMode;
  playlistId: string | null;
  uploadFile: File | null;
  diskPath: string;
  selectedFileId: number | null;
}) {
  const param = { jobId: encodeURIComponent(params.jobId) };
  const target = {
    ...(params.playlistId && { playlistId: params.playlistId }),
    ...(params.mode !== "missing" && { mode: params.mode }),
  };
  if (params.selectedSource === "upload" && params.uploadFile) {
    await parseResponse(
      jobRoutes["upload-file"].$post(
        { param, query: { filename: params.uploadFile.name, ...target } },
        {
          fetch: apiFetchWithin(600_000),
          headers: { "Content-Type": params.uploadFile.type || "application/octet-stream" },
          init: { body: params.uploadFile },
        },
      ),
    );
    return;
  }
  if (params.selectedSource === "disk") {
    await parseResponse(
      jobRoutes["import-file"].$post(
        { param, json: { path: params.diskPath, ...target } },
        { fetch: apiFetchWithin(600_000) },
      ),
    );
    return;
  }
  await parseResponse(
    jobRoutes["link-file"].$post(
      { param, json: { fileId: params.selectedFileId ?? 0, ...target } },
      { fetch: apiFetchWithin(70_000) },
    ),
  );
}

function looksLikeDirectUrl(value: string) {
  const trimmed = value.trim();
  return (
    /^https?:\/\//iu.test(trimmed) ||
    /^(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be|deezer\.com)\//iu.test(trimmed)
  );
}

function resolveAutoPick(result: ManualSearchResponse, input: string) {
  if (result.results.length !== 1 || !looksLikeDirectUrl(input)) return "";
  return result.results[0]?.id ?? "";
}

function resolveClientInput(
  sourceId: string,
  inputBySource: Record<string, string>,
  sources: ManualClient[],
) {
  if (sourceId in inputBySource) return inputBySource[sourceId] ?? "";
  return sources.find((entry) => entry.id === sourceId)?.defaultQuery ?? "";
}

function buildResetKey(
  job: ManualSearchJob | null,
  mode: ManualSearchMode,
  playlistId: string | null,
) {
  return [job?.id, job?.artistName, job?.trackName, mode, playlistId]
    .map((v) => v ?? "")
    .join("\0");
}

function useManualModalState(
  job: ManualSearchJob | null,
  mode: ManualSearchMode,
  playlistId: string | null,
) {
  const initialQuery = defaultQuery(job);
  const resetKey = buildResetKey(job, mode, playlistId);
  const [source, setSource] = useState<ManualSearchSource>("clients");
  const [draft, setDraft] = useState(initialQuery);
  const [query, setQuery] = useState(initialQuery);
  const [selectedFileId, setSelectedFileId] = useState<number | null>(null);
  const [diskPath, setDiskPath] = useState("");
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [selectedSourceId, setSelectedSourceId] = useState("");
  const [inputBySource, setInputBySource] = useState<Record<string, string>>({});
  const [resultsBySource, setResultsBySource] = useState<Record<string, ManualSearchResponse>>({});
  const [selectedBySource, setSelectedBySource] = useState<Record<string, string>>({});
  const [searching, setSearching] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState("");
  const searchRequestRef = useRef(0);
  const [prevResetKey, setPrevResetKey] = useState(resetKey);

  if (prevResetKey !== resetKey) {
    setPrevResetKey(resetKey);
    setSearching(false);
    setResultsBySource({});
    setSelectedBySource({});
    setInputBySource({});
    setActionError("");
    setSelectedSourceId("");
    setSource("clients");
    setDraft(initialQuery);
    setQuery(initialQuery);
    setSelectedFileId(null);
    setDiskPath("");
    setUploadFile(null);
  }

  useEffect(() => {
    searchRequestRef.current += 1;
  }, [resetKey]);

  const nextSearchRequest = () => {
    searchRequestRef.current += 1;
    return searchRequestRef.current;
  };
  const isCurrentSearchRequest = (id: number) => searchRequestRef.current === id;

  return {
    source,
    setSource,
    draft,
    setDraft,
    query,
    setQuery,
    selectedFileId,
    setSelectedFileId,
    diskPath,
    setDiskPath,
    uploadFile,
    setUploadFile,
    selectedSourceId,
    setSelectedSourceId,
    inputBySource,
    setInputBySource,
    resultsBySource,
    setResultsBySource,
    selectedBySource,
    setSelectedBySource,
    searching,
    setSearching,
    submitting,
    setSubmitting,
    actionError,
    setActionError,
    nextSearchRequest,
    isCurrentSearchRequest,
  };
}

function ManualModalFooter({
  submitting,
  submitDisabled,
  selectedSource,
  mode,
  onClose,
  onSubmit,
}: {
  submitting: boolean;
  submitDisabled: boolean;
  selectedSource: ManualSearchSource;
  mode: ManualSearchMode;
  onClose: () => void;
  onSubmit: () => void;
}) {
  return (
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
        onClick={onSubmit}
        disabled={submitDisabled}
      >
        <ManualSubmitIcon submitting={submitting} selectedSource={selectedSource} />
        {getManualSubmitLabel(selectedSource, mode)}
      </button>
    </>
  );
}

function getModalTitle(mode: ManualSearchMode) {
  return mode === "replacement" ? "Manual replacement" : "Manual search";
}

function resolveModalContextDefaults(context: ManualSearchContext | null, mode: ManualSearchMode) {
  return {
    canLinkLibrary: context?.canLinkLibrary ?? mode === "missing",
    albumMissingCount: context?.albumMissingCount ?? 0,
  };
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
  const { user, hasFeature } = useAuth();
  const jobId = job?.id ?? "";
  const state = useManualModalState(job, mode, playlistId);

  const sourceQueries = useManualSourcesQuery({
    jobId,
    mode,
    playlistId,
    localOnly,
    selectedSourceId: state.selectedSourceId,
    actionError: state.actionError,
  });

  const ctxDefaults = resolveModalContextDefaults(sourceQueries.context, mode);
  const sourceOptions = buildSourceOptions({
    mode,
    localOnly,
    hasLocalHandler: Boolean(onLocalFile),
    isAdmin: user?.role === "admin",
    canUploadTools: hasFeature("manualSearchTools"),
    canLinkLibrary: ctxDefaults.canLinkLibrary,
  });
  const selectedSource = resolveSelectedSource(sourceOptions, state.source);
  const libraryQueries = useManualLibraryFilesQuery({
    jobId,
    mode,
    playlistId,
    selectedSource,
    query: state.query,
    actionError: state.actionError,
  });
  const queries = { ...sourceQueries, ...libraryQueries };
  const activeInput = resolveClientInput(queries.sourceId, state.inputBySource, queries.sources);
  const activeSearch = state.resultsBySource[queries.sourceId] ?? null;
  const activeSelectedId = state.selectedBySource[queries.sourceId] ?? "";

  const selectedResult = useMemo(
    () => activeSearch?.results.find((result) => result.id === activeSelectedId) || null,
    [activeSearch, activeSelectedId],
  );

  const runSearch = async () => {
    if (!jobId || !queries.sourceId || state.searching) return;
    const sourceKey = queries.sourceId;
    const input = activeInput.trim();
    const requestId = state.nextSearchRequest();
    state.setSearching(true);
    state.setActionError("");
    try {
      const result = await parseResponse(
        manualSearch.$post(
          {
            param: { jobId: encodeURIComponent(jobId) },
            json: {
              sourceId: sourceKey,
              mode,
              ...(playlistId && { playlistId }),
              ...(input && { input }),
            },
          },
          { fetch: searchFetch },
        ),
      );
      if (!state.isCurrentSearchRequest(requestId)) return;
      state.setResultsBySource((prev) => ({ ...prev, [sourceKey]: result }));
      state.setSelectedBySource((prev) => ({
        ...prev,
        [sourceKey]: resolveAutoPick(result, input),
      }));
    } catch (requestError) {
      if (state.isCurrentSearchRequest(requestId)) {
        state.setActionError(
          getApiErrorMessage(requestError, "The selected download client could not be searched"),
        );
      }
    } finally {
      if (state.isCurrentSearchRequest(requestId)) state.setSearching(false);
    }
  };

  const queueSelection = async () => {
    if (!job || !activeSearch?.sessionId || !selectedResult || state.submitting) return;
    state.setSubmitting(true);
    state.setActionError("");
    try {
      await parseResponse(
        manualSearch.select.$post({
          param: { jobId: encodeURIComponent(job.id) },
          json: { sessionId: activeSearch.sessionId, resultId: selectedResult.id },
        }),
      );
      onQueued?.(job);
      onClose();
    } catch (requestError) {
      state.setActionError(
        getApiErrorMessage(requestError, "The selected result could not be queued"),
      );
    } finally {
      state.setSubmitting(false);
    }
  };

  const canSubmitLocal = canSubmitLocalSource({
    selectedSource,
    uploadFile: state.uploadFile,
    diskPath: state.diskPath,
    selectedFileId: state.selectedFileId,
    files: queries.files,
  });

  const handleLocalSubmit = async () => {
    if (!job || !canSubmitLocal || state.submitting) return;
    state.setSubmitting(true);
    state.setActionError("");
    try {
      await submitLocalSource({
        selectedSource,
        jobId: job.id,
        mode,
        playlistId,
        uploadFile: state.uploadFile,
        diskPath: state.diskPath,
        selectedFileId: state.selectedFileId,
      });
    } catch (err) {
      state.setActionError(getApiErrorMessage(err, localSubmitErrorFallback(selectedSource)));
      return;
    } finally {
      state.setSubmitting(false);
    }
    onLocalFile?.(job);
    onClose();
  };

  const busy = queries.loadingSources || state.searching || state.submitting;
  const submitDisabled = isManualSubmitDisabled({
    selectedSource,
    hasSelectedResult: Boolean(selectedResult),
    busy,
    canSubmitLocal,
    submitting: state.submitting,
  });
  const details = readTrackDetails(job, queries.context);
  const handlePrimarySubmit = () =>
    selectedSource === "clients" ? void queueSelection() : void handleLocalSubmit();

  return (
    <ModalShell
      open={Boolean(job)}
      className="manual-search-modal"
      title={getModalTitle(mode)}
      description={formatJobDescription(job, queries.context, mode)}
      onClose={onClose}
      disableClose={state.submitting}
      footer={
        <ManualModalFooter
          submitting={state.submitting}
          submitDisabled={submitDisabled}
          selectedSource={selectedSource}
          mode={mode}
          onClose={onClose}
          onSubmit={handlePrimarySubmit}
        />
      }
    >
      <ManualSourceTabs
        sourceOptions={sourceOptions}
        selectedSource={selectedSource}
        submitting={state.submitting}
        onSelectSource={(id) => {
          state.setSource(id);
          state.setActionError("");
        }}
      />
      <ManualSearchBody
        selectedSource={selectedSource}
        mode={mode}
        job={job}
        diskPath={state.diskPath}
        uploadFile={state.uploadFile}
        submitting={state.submitting}
        actionError={state.actionError}
        onSelectDiskPath={(filePath) => {
          state.setDiskPath(filePath);
          state.setActionError("");
        }}
        onSelectUploadFile={(file) => {
          state.setUploadFile(file);
          state.setActionError("");
        }}
        onUploadValidationError={state.setActionError}
        clientsProps={{
          jobId,
          fallbackArtist: details.artist,
          expectedDurationMs: details.durationMs,
          albumMissingCount: ctxDefaults.albumMissingCount,
          sourceId: queries.sourceId,
          sources: queries.sources,
          input: activeInput,
          loadingSources: queries.loadingSources,
          searching: state.searching,
          busy,
          error: queries.error,
          search: activeSearch,
          selectedId: activeSelectedId,
          onSelectSourceId: (nextSourceId) => {
            state.setSelectedSourceId(nextSourceId);
            state.setActionError("");
          },
          onChangeInput: (nextValue) => {
            if (!queries.sourceId) return;
            state.setInputBySource((prev) => ({ ...prev, [queries.sourceId]: nextValue }));
          },
          onRunSearch: () => void runSearch(),
          onSelectResult: (id) => {
            if (!queries.sourceId) return;
            state.setSelectedBySource((prev) => ({ ...prev, [queries.sourceId]: id }));
          },
        }}
        libraryProps={{
          jobId,
          playlistId,
          mode,
          draft: state.draft,
          submitting: state.submitting,
          fetching: queries.filesQuery.isFetching,
          isSuccess: queries.filesQuery.isSuccess,
          libraryError: queries.libraryError,
          files: queries.files,
          selectedFileId: state.selectedFileId,
          onChangeDraft: state.setDraft,
          onSearch: (event) => {
            event.preventDefault();
            state.setSelectedFileId(null);
            state.setActionError("");
            state.setQuery(state.draft.trim());
          },
          onSelectFile: state.setSelectedFileId,
        }}
      />
    </ModalShell>
  );
}
