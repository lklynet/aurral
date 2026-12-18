import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { parseResponse, type InferResponseType } from "hono/client";
import { DotLoader } from "./DotLoader";
import { ModalShell } from "./PlaylistModals.tsx";
import StatePanel from "./StatePanel";
import type { PluginPlaylistPreviewRequest } from "../hooks/usePluginActions.ts";
import { useToast } from "../contexts/ToastContext";
import { playlistImportsClient } from "../utils/api/clients/playlistImports.ts";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import { pluginImportListsQueryOptions } from "../utils/playlistQueryOptions.ts";

type PreviewResponse = InferResponseType<typeof playlistImportsClient.import.preview.$post, 200>;

function PreviewTracksForm({
  formId,
  preview,
  data,
  nameValue,
  maxTracksText,
  validMaxTracks,
  effectiveTrackCount,
  canSync,
  syncEnabled,
  saving,
  onNameChange,
  onMaxTracksChange,
  onSyncChange,
  onSubmit,
}: {
  formId: string;
  preview: PluginPlaylistPreviewRequest;
  data: PreviewResponse;
  nameValue: string;
  maxTracksText: string;
  validMaxTracks: boolean;
  effectiveTrackCount: number;
  canSync: boolean;
  syncEnabled: boolean;
  saving: boolean;
  onNameChange: (value: string) => void;
  onMaxTracksChange: (value: string) => void;
  onSyncChange: (checked: boolean) => void;
  onSubmit: () => void;
}) {
  const nameId = useId();
  const limitId = useId();
  const totalTracks = data.trackCount;
  const tracks = data.previewTracks;
  const limitedNote =
    effectiveTrackCount < totalTracks ? ` · saving first ${effectiveTrackCount}` : "";

  return (
    <form
      id={formId}
      className="playlist-modal__fields"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <p className="plugin-preview__meta">
        {preview.sourceLabel} · {totalTracks} {totalTracks === 1 ? "track" : "tracks"}
        {limitedNote}
      </p>
      <div className="plugin-preview__grid">
        <div className="plugin-field">
          <label className="artist-field-label" htmlFor={nameId}>
            Playlist name
          </label>
          <input
            id={nameId}
            type="text"
            className="input input--tall"
            value={nameValue}
            onChange={(event) => onNameChange(event.target.value)}
            disabled={saving}
            maxLength={200}
          />
        </div>
        <div className="plugin-field">
          <label className="artist-field-label" htmlFor={limitId}>
            Track limit (optional)
          </label>
          <input
            id={limitId}
            type="number"
            className="input input--tall"
            min={1}
            max={totalTracks || 5000}
            placeholder={`All ${totalTracks}`}
            value={maxTracksText}
            onChange={(event) => onMaxTracksChange(event.target.value)}
            disabled={saving}
          />
        </div>
      </div>
      {canSync ? (
        <label className="plugin-preview__sync">
          <input
            type="checkbox"
            checked={syncEnabled}
            onChange={(event) => onSyncChange(event.target.checked)}
            disabled={saving}
          />
          <span>Keep synced with {preview.sourceLabel}</span>
        </label>
      ) : null}
      {!validMaxTracks ? (
        <p className="artist-error-text" role="alert">
          Track limit must be at least 1.
        </p>
      ) : null}
      <ol className="plugin-preview__tracks">
        {tracks.slice(0, effectiveTrackCount || tracks.length).map((track, index) => (
          <li
            key={`${track.artistName}-${track.trackName}-${index}`}
            className="plugin-preview__track"
          >
            <span className="plugin-preview__num">{index + 1}</span>
            <span className="plugin-preview__track-copy">
              <span className="plugin-preview__track-title">{track.trackName}</span>
              <span className="plugin-preview__track-artist">
                {track.artistName}
                {track.albumName ? ` · ${track.albumName}` : ""}
              </span>
            </span>
          </li>
        ))}
      </ol>
      {totalTracks > tracks.length ? (
        <p className="plugin-field__help">
          Showing {tracks.length} of {totalTracks} tracks. Saving imports {effectiveTrackCount}{" "}
          {effectiveTrackCount === 1 ? "track" : "tracks"}.
        </p>
      ) : null}
    </form>
  );
}

function parseTrackLimit(text: string) {
  const trimmed = text.trim();
  if (!trimmed) return { parsed: null, valid: true };
  const parsed = Number.parseInt(trimmed, 10);
  return { parsed, valid: Number.isInteger(parsed) && parsed >= 1 };
}

function previewModalTitle(data: PreviewResponse | undefined, previewTitle?: string | null) {
  return data?.playlist.name || previewTitle || "Preview playlist";
}

function PreviewDialogBody({
  formId,
  preview,
  data,
  isPending,
  isError,
  error,
  isFetching,
  onRetry,
  nameValue,
  maxTracksText,
  validMaxTracks,
  effectiveTrackCount,
  canSync,
  syncEnabled,
  saving,
  onNameChange,
  onMaxTracksChange,
  onSyncChange,
  onSubmit,
}: {
  formId: string;
  preview: PluginPlaylistPreviewRequest;
  data: PreviewResponse | undefined;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  isFetching: boolean;
  onRetry: () => void;
  nameValue: string;
  maxTracksText: string;
  validMaxTracks: boolean;
  effectiveTrackCount: number;
  canSync: boolean;
  syncEnabled: boolean;
  saving: boolean;
  onNameChange: (value: string) => void;
  onMaxTracksChange: (value: string) => void;
  onSyncChange: (checked: boolean) => void;
  onSubmit: () => void;
}) {
  if (isPending) {
    return (
      <div className="plugin-preview__loading">
        <DotLoader size="md" label={`Loading from ${preview.sourceLabel}`} />
      </div>
    );
  }
  if (isError || !data) {
    return (
      <StatePanel
        role="alert"
        title="Couldn't load playlist"
        message={getApiErrorMessage(error, `Couldn't read from ${preview.sourceLabel}.`)}
        onRetry={onRetry}
        retrying={isFetching}
      />
    );
  }
  return (
    <PreviewTracksForm
      formId={formId}
      preview={preview}
      data={data}
      nameValue={nameValue}
      maxTracksText={maxTracksText}
      validMaxTracks={validMaxTracks}
      effectiveTrackCount={effectiveTrackCount}
      canSync={canSync}
      syncEnabled={syncEnabled}
      saving={saving}
      onNameChange={onNameChange}
      onMaxTracksChange={onMaxTracksChange}
      onSyncChange={onSyncChange}
      onSubmit={onSubmit}
    />
  );
}

function useSavePlaylistPreview({
  preview,
  resolvedName,
  externalName,
  syncEnabled,
  parsedMaxTracks,
  onClose,
}: {
  preview: PluginPlaylistPreviewRequest;
  resolvedName: string;
  externalName: string | undefined;
  syncEnabled: boolean;
  parsedMaxTracks: number | null;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { showSuccess, showError } = useToast();
  return useMutation({
    mutationFn: () =>
      parseResponse(
        playlistImportsClient.import.$post({
          json: {
            provider: preview.provider,
            externalId: preview.url,
            name: resolvedName,
            externalName,
            syncEnabled,
            syncIntervalHours: syncEnabled ? 24 : 0,
            ...(parsedMaxTracks !== null && { maxTracks: parsedMaxTracks }),
          },
        }),
      ),
    onSuccess: (result) => {
      void qc.invalidateQueries({ queryKey: ["playlists"] });
      showSuccess(
        result.alreadyAdded ? "Playlist is already in your Library" : `Saved "${resolvedName}"`,
      );
      onClose();
      if (result.playlistId)
        navigate(`/library/playlists/${encodeURIComponent(result.playlistId)}`);
    },
    onError: (error) => {
      showError(getApiErrorMessage(error, "Couldn't save playlist"));
    },
  });
}

function previewEffectiveCount(
  totalTracks: number,
  parsedMaxTracks: number | null,
  validMaxTracks: boolean,
) {
  return parsedMaxTracks && validMaxTracks ? Math.min(totalTracks, parsedMaxTracks) : totalTracks;
}

function canSyncPreviewProvider(
  provider: string,
  importLists: { pluginId: string; sync?: boolean }[] | undefined,
) {
  const pluginId = provider.startsWith("plugin:") ? provider.slice("plugin:".length) : "";
  return importLists?.find((entry) => entry.pluginId === pluginId)?.sync !== false;
}

function derivePreviewState({
  data,
  previewTitle,
  nameDraft,
  maxTracksText,
  saving,
}: {
  data: PreviewResponse | undefined;
  previewTitle?: string | null;
  nameDraft: string | null;
  maxTracksText: string;
  saving: boolean;
}) {
  const externalName = data?.playlist.name ?? previewTitle ?? undefined;
  const nameValue = nameDraft ?? externalName ?? "";
  const resolvedName = nameValue.trim();
  const { parsed: parsedMaxTracks, valid: validMaxTracks } = parseTrackLimit(maxTracksText);
  const totalTracks = data?.trackCount ?? 0;
  const effectiveTrackCount = previewEffectiveCount(totalTracks, parsedMaxTracks, validMaxTracks);
  const canSave =
    Boolean(data) && !saving && validMaxTracks && totalTracks > 0 && Boolean(resolvedName);
  return {
    externalName,
    nameValue,
    resolvedName,
    parsedMaxTracks,
    validMaxTracks,
    effectiveTrackCount,
    canSave,
  };
}

export default function PluginPlaylistPreviewDialog({
  preview,
  onClose,
}: {
  preview: PluginPlaylistPreviewRequest;
  onClose: () => void;
}) {
  const formId = useId();
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [maxTracksText, setMaxTracksText] = useState("");
  const [syncEnabled, setSyncEnabled] = useState(false);

  const { data: importLists } = useQuery(pluginImportListsQueryOptions(true));
  const canSync = canSyncPreviewProvider(preview.provider, importLists?.importLists);

  const previewQuery = useQuery({
    queryKey: ["plugins", "playlist-preview", preview.provider, preview.url],
    queryFn: ({ signal }) =>
      parseResponse(
        playlistImportsClient.import.preview.$post(
          { json: { provider: preview.provider, externalId: preview.url, previewLimit: 50 } },
          { init: { signal } },
        ),
      ),
    retry: false,
    staleTime: 60_000,
  });

  const draft = derivePreviewState({
    data: previewQuery.data,
    previewTitle: preview.title,
    nameDraft,
    maxTracksText,
    saving: false,
  });

  const save = useSavePlaylistPreview({
    preview,
    resolvedName: draft.resolvedName,
    externalName: draft.externalName,
    syncEnabled: canSync && syncEnabled,
    parsedMaxTracks: draft.parsedMaxTracks,
    onClose,
  });

  const canSave = draft.canSave && !save.isPending;

  return (
    <ModalShell
      open
      className="playlist-modal--create plugin-preview-modal"
      title={previewModalTitle(previewQuery.data, preview.title)}
      onClose={onClose}
      disableClose={save.isPending}
      footer={
        <>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onClose}
            disabled={save.isPending}
          >
            Close
          </button>
          <button type="submit" form={formId} className="btn btn-primary" disabled={!canSave}>
            {save.isPending ? <DotLoader size="sm" label={null} /> : null}
            Save playlist
          </button>
        </>
      }
    >
      <PreviewDialogBody
        formId={formId}
        preview={preview}
        data={previewQuery.data}
        isPending={previewQuery.isPending}
        isError={previewQuery.isError}
        error={previewQuery.error}
        isFetching={previewQuery.isFetching}
        onRetry={() => void previewQuery.refetch()}
        nameValue={draft.nameValue}
        maxTracksText={maxTracksText}
        validMaxTracks={draft.validMaxTracks}
        effectiveTrackCount={draft.effectiveTrackCount}
        canSync={canSync}
        syncEnabled={syncEnabled}
        saving={save.isPending}
        onNameChange={setNameDraft}
        onMaxTracksChange={setMaxTracksText}
        onSyncChange={setSyncEnabled}
        onSubmit={() => {
          if (canSave) save.mutate();
        }}
      />
    </ModalShell>
  );
}
