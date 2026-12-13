import ActivityLink from "../navigation/ActivityLink";
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearchParams } from "react-router";
import { parseResponse } from "hono/client";
import { shareLinksClient } from "../utils/api/clients/shareLinks.ts";
import { useDocumentTitle } from "../hooks/useDocumentTitle.ts";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import { DotLoader } from "../components/DotLoader.tsx";
import { queryKeys } from "../queryClient.ts";
import "./ShareImportPage.css";

type SharePreviewData = Awaited<
  ReturnType<
    typeof parseResponse<Awaited<ReturnType<typeof shareLinksClient.import.preview.$post>>>
  >
>;

function resolveTrackImportLabel(
  track: { inLibrary?: boolean; available?: boolean },
  includeFiles: boolean,
) {
  if (track.inLibrary) return "In Library";
  if (includeFiles && track.available) return "Download";
  return "Details only";
}

function ShareOpenView({
  isError,
  error,
  onRetry,
}: {
  isError: boolean;
  error: Error | null;
  onRetry: () => void;
}) {
  return (
    <div className="library-page native-library-page">
      <header className="native-library-header">
        <h1 className="page-title">Open share</h1>
      </header>
      <div className="native-library-content">
        <div className="native-library-state" role={isError ? "alert" : "status"}>
          {isError ? (
            <>
              <strong>Could not open the share</strong>
              <span>{getApiErrorMessage(error, "Try opening the share again.")}</span>
              <button className="btn btn-secondary" onClick={onRetry}>
                Try again
              </button>
              <Link className="btn btn-secondary" to="/library">
                Open Library
              </Link>
            </>
          ) : (
            <DotLoader size="sm" label="Opening share" />
          )}
        </div>
      </div>
    </div>
  );
}

function ShareImportReview({
  data,
  includeFiles,
  submitting,
  fetchingPreview,
  submitError,
  onSelectMode,
  onSubmit,
}: {
  data: SharePreviewData;
  includeFiles: boolean;
  submitting: boolean;
  fetchingPreview: boolean;
  submitError: Error | null;
  onSelectMode: (action: "details" | "files") => void;
  onSubmit: () => void;
}) {
  const submitLabel = includeFiles ? "Import with files" : "Import details";
  return (
    <section className="share-import__review" aria-label="Import review">
      <h2>{data.manifest.title}</h2>
      <p className="settings-page__hint">
        {data.manifest.kind === "artist" ? "Artist" : data.manifest.artistName || "Playlist"}
        {data.tracks.length ? ` · ${data.tracks.length} tracks` : ""}
      </p>
      <label className="share-import__choice">
        <input
          type="radio"
          name="share-import-mode"
          checked={!includeFiles}
          onChange={() => onSelectMode("details")}
          disabled={submitting}
        />
        <span>
          <strong>Details only</strong>
          <span>Save the names and track list. Start no downloads.</span>
        </span>
      </label>
      {data.canDownload ? (
        <label className="share-import__choice">
          <input
            type="radio"
            name="share-import-mode"
            checked={includeFiles}
            onChange={() => onSelectMode("files")}
            disabled={submitting}
          />
          <span>
            <strong>Include shared files</strong>
            <span>
              {data.downloads} to download · {data.ready} already in your Library ·{" "}
              {data.detailsOnly} details only
            </span>
            {data.downloadBytes ? (
              <span>
                {(data.downloadBytes / 1024 / 1024).toLocaleString(undefined, {
                  maximumFractionDigits: 0,
                })}{" "}
                MB to download
              </span>
            ) : null}
          </span>
        </label>
      ) : (
        <p className="settings-page__hint">
          The sender&apos;s files are unavailable or downloads are not allowed. Details can still be
          imported.
        </p>
      )}
      {data.tracks.length ? (
        <ol className="share-import__tracks">
          {data.tracks.map((track, index) => (
            <li key={index}>
              <span>
                {track.title}
                <span className="settings-page__hint">
                  {track.artistName}
                  {data.manifest.kind === "artist" && track.albumTitle
                    ? ` · ${track.albumTitle}`
                    : ""}
                </span>
              </span>
              <span className="settings-page__hint">
                {resolveTrackImportLabel(track, includeFiles)}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
      {submitError ? (
        <p className="artist-error-text" role="alert">
          {getApiErrorMessage(submitError, "Could not import this share.")}
        </p>
      ) : null}
      <div className="share-import__actions">
        <button
          type="button"
          className="btn btn-primary"
          disabled={submitting || fetchingPreview}
          onClick={onSubmit}
        >
          {submitting ? <DotLoader size="sm" label="Queueing import" /> : submitLabel}
        </button>
        <Link className="btn btn-secondary" to="/library">
          Cancel
        </Link>
      </div>
    </section>
  );
}

function ShareImportQueuedState({ to, includeFiles }: { to: string; includeFiles: boolean }) {
  return (
    <div className="native-library-state" role="status">
      <strong>Import queued</strong>
      <span>
        {includeFiles
          ? "Shared file transfers will appear in Activity."
          : "Saving the shared details without starting downloads."}
      </span>
      <Link className="btn btn-primary" to={to} state={{ created: true }}>
        Open in Library
      </Link>
      <ActivityLink className="btn btn-secondary">View Activity</ActivityLink>
    </div>
  );
}

function ShareImportUrlForm({
  url,
  sharedUrl,
  playlistShare,
  previewPending,
  previewFetching,
  previewError,
  submitting,
  onUrlChange,
  onSubmitUrl,
  onRetryPreview,
}: {
  url: string;
  sharedUrl: string;
  playlistShare: boolean;
  previewPending: boolean;
  previewFetching: boolean;
  previewError: Error | null;
  submitting: boolean;
  onUrlChange: (next: string) => void;
  onSubmitUrl: () => void;
  onRetryPreview: () => void;
}) {
  return (
    <>
      <form
        className="share-import__url"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmitUrl();
        }}
      >
        <label htmlFor="share-import-url">Aurral share link</label>
        <input
          id="share-import-url"
          className="artist-input"
          type="url"
          value={url}
          onChange={(event) => onUrlChange(event.target.value)}
          required
          placeholder="https://aurral.org/s/…"
          disabled={submitting}
        />
        <button
          type="submit"
          className="btn btn-secondary"
          disabled={!url.trim() || previewFetching || submitting}
        >
          Review share
        </button>
      </form>
      {sharedUrl && (previewPending || playlistShare) ? (
        <p role="status">
          <DotLoader size="sm" label="Loading share" />
        </p>
      ) : null}
      {previewError ? (
        <div className="native-library-state" role="alert">
          <strong>Share unavailable</strong>
          <span>{getApiErrorMessage(previewError, "Could not load the share.")}</span>
          <button type="button" className="btn btn-secondary" onClick={onRetryPreview}>
            Try again
          </button>
        </div>
      ) : null}
    </>
  );
}

function useShareImportQueries(sharedUrl: string, opening: boolean, includeFiles: boolean) {
  const queryClient = useQueryClient();
  const destination = useQuery({
    queryKey: ["share-open", sharedUrl],
    queryFn: () => parseResponse(shareLinksClient.open.$post({ json: { url: sharedUrl } })),
    enabled: opening && Boolean(sharedUrl),
    retry: false,
  });
  const preview = useQuery({
    queryKey: ["share-import", sharedUrl],
    queryFn: () =>
      parseResponse(shareLinksClient.import.preview.$post({ json: { url: sharedUrl } })),
    enabled: Boolean(sharedUrl) && !opening,
    retry: false,
    staleTime: 0,
  });
  const canDownload = preview.data?.canDownload === true;
  const submit = useMutation({
    mutationFn: () =>
      parseResponse(
        shareLinksClient.import.$post({
          json: { url: sharedUrl, includeFiles: includeFiles && canDownload },
        }),
      ),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.libraryPrefix }),
        queryClient.invalidateQueries({ queryKey: queryKeys.playlistStatus }),
      ]),
  });
  return { destination, preview, submit, canDownload };
}

export default function ShareImportPage() {
  const [params, setParams] = useSearchParams();
  const sharedUrl = params.get("url") || "";
  const opening = params.get("action") === "open";
  useDocumentTitle(opening ? "Open share" : "Import share");
  const navigate = useNavigate();
  const [url, setUrl] = useState(sharedUrl);
  const wantsFiles = params.get("action") === "files";
  const { destination, preview, submit, canDownload } = useShareImportQueries(
    sharedUrl,
    opening,
    wantsFiles,
  );
  const playlistShare = preview.data?.manifest.kind === "playlist";
  const includeFiles = wantsFiles && canDownload;

  useEffect(() => {
    if (opening && destination.data) navigate(destination.data.to, { replace: true });
  }, [opening, destination.data, navigate]);
  useEffect(() => {
    if (playlistShare) {
      navigate("/library/playlists", {
        replace: true,
        state: { openImport: true, shareUrl: sharedUrl },
      });
    }
  }, [playlistShare, sharedUrl, navigate]);

  const data = url.trim() === sharedUrl && !playlistShare ? preview.data : undefined;
  if (opening) {
    return (
      <ShareOpenView
        isError={destination.isError}
        error={destination.error}
        onRetry={() => void destination.refetch()}
      />
    );
  }
  return (
    <div className="library-page native-library-page">
      <header className="native-library-header">
        <h1 className="page-title">Import share</h1>
      </header>
      <div className="native-library-content">
        <div className="share-import">
          {submit.data ? (
            <ShareImportQueuedState to={submit.data.to} includeFiles={includeFiles} />
          ) : (
            <>
              <ShareImportUrlForm
                url={url}
                sharedUrl={sharedUrl}
                playlistShare={playlistShare}
                previewPending={preview.isPending}
                previewFetching={preview.isFetching}
                previewError={preview.isError ? preview.error : null}
                submitting={submit.isPending}
                onUrlChange={setUrl}
                onSubmitUrl={() => {
                  setParams({ url: url.trim() });
                  submit.reset();
                }}
                onRetryPreview={() => void preview.refetch()}
              />
              {data ? (
                <ShareImportReview
                  data={data}
                  includeFiles={includeFiles}
                  submitting={submit.isPending}
                  fetchingPreview={preview.isFetching}
                  submitError={submit.isError ? submit.error : null}
                  onSelectMode={(action) =>
                    setParams({ url: sharedUrl, action }, { replace: true })
                  }
                  onSubmit={() => submit.mutate()}
                />
              ) : null}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
