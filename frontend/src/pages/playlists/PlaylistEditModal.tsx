import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { usePlaylistArtwork } from "../../hooks/usePlaylistArtwork.ts";
import PillToggle from "../../components/PillToggle";
import type { StaticPlaylist } from "../../utils/playlistStats.ts";
import { ModalShell, PlaylistFields } from "../../components/PlaylistModals";
import { DotLoader } from "../../components/DotLoader";
import TooltipButton from "../../components/TooltipButton";
import { Check, Shuffle, Trash2, Upload } from "../../components/icons";
import { useToast } from "../../contexts/ToastContext";
import { parseResponse } from "hono/client";
import {
  playlistArtworkClient,
  type PlaylistCoverPick,
} from "../../utils/api/clients/playlistArtwork.ts";
import { getPlaylistArtworkPreviewUrl } from "../../utils/api/playlistUrls.ts";
import { asApiError } from "../../utils/api/core.ts";
import { getApiErrorText } from "../../utils/api/errors.ts";

type CoverDraft =
  | { kind: "generated"; pick: PlaylistCoverPick }
  | { kind: "upload"; file: File; url: string }
  | { kind: "original" }
  | { kind: "removed" };

export type PlaylistEdits = Partial<Pick<StaticPlaylist, "name" | "description" | "recordHistory">>;

type PlaylistEditModalProps = {
  entry: PlaylistEdits & {
    id: string;
    name: string;
    importSource?: { artworkUrl?: string | null } | null;
  };
  title: string;
  onClose: () => void;
  onSaveDetails?: (changes: PlaylistEdits) => Promise<void>;
};

const PREVIEW_DELAY_MS = 300;

const artwork = playlistArtworkClient.artwork[":playlistId"];
const artworkParam = (playlistId: string) => ({ playlistId: encodeURIComponent(playlistId) });

const commitCover = (playlistId: string, cover: CoverDraft) => {
  const param = artworkParam(playlistId);
  switch (cover.kind) {
    case "generated":
      return parseResponse(
        artwork.generate.$post({ param, json: { style: cover.pick.style, pick: cover.pick } }),
      );
    case "upload":
      return parseResponse(
        artwork.$put(
          { param },
          {
            headers: { "Content-Type": cover.file.type || "application/octet-stream" },
            init: { body: cover.file },
          },
        ),
      );
    case "original":
      return parseResponse(artwork.restore.$post({ param }));
    case "removed":
      return parseResponse(artwork.$delete({ param }));
  }
};

const errorText = (err: unknown, fallback: string) =>
  getApiErrorText(err, "message") || asApiError(err)?.message || fallback;

function resolveGeneratedPick(draft: CoverDraft | null, savedPick: PlaylistCoverPick | null) {
  if (draft?.kind === "generated") return draft.pick;
  if (draft) return null;
  return savedPick;
}

function resolveCoverPreviewSrc(params: {
  draft: CoverDraft | null;
  originalUrl: string | null;
  generated: PlaylistCoverPick | null;
  entryId: string;
  entryName: string;
  previewTitle: string;
  artworkUrlFor: (id: string) => string | null;
}) {
  if (params.draft?.kind === "upload") return params.draft.url;
  if (params.draft?.kind === "original") return params.originalUrl;
  if (params.draft?.kind === "removed") return null;
  if (params.generated && (params.draft || params.previewTitle !== params.entryName)) {
    return getPlaylistArtworkPreviewUrl(params.entryId, params.previewTitle, params.generated);
  }
  return params.artworkUrlFor(params.entryId);
}

function resolvePendingCover(
  draft: CoverDraft | null,
  renamed: boolean,
  savedPick: PlaylistCoverPick | null,
): CoverDraft | null {
  if (draft) return draft;
  if (renamed && savedPick) return { kind: "generated", pick: savedPick };
  return null;
}

function PlaylistEditTools({
  disabled,
  generatedStyle,
  originalUrl,
  isOriginalDraft,
  hasVisibleCover,
  onShuffle,
  onToggleStyle,
  onUploadClick,
  onSelectOriginal,
  onRemove,
}: {
  disabled: boolean;
  generatedStyle: PlaylistCoverPick["style"] | undefined;
  originalUrl: string | null;
  isOriginalDraft: boolean;
  hasVisibleCover: boolean;
  onShuffle: () => void;
  onToggleStyle: () => void;
  onUploadClick: () => void;
  onSelectOriginal: () => void;
  onRemove: () => void;
}) {
  return (
    <div className="playlist-edit__tools">
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        disabled={disabled}
        onClick={onShuffle}
      >
        <Shuffle className="artist-icon-sm" />
        Shuffle
      </button>
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        disabled={disabled}
        onClick={onToggleStyle}
      >
        {generatedStyle === "simple" ? "Artist" : "Simple"}
      </button>
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        disabled={disabled}
        onClick={onUploadClick}
      >
        <Upload className="artist-icon-sm" />
        Upload
      </button>
      {originalUrl ? (
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={disabled || isOriginalDraft}
          onClick={onSelectOriginal}
        >
          Original
        </button>
      ) : null}
      <TooltipButton
        type="button"
        className="btn btn-ghost btn-sm btn-icon"
        aria-label="Remove cover"
        title="Remove cover"
        disabled={disabled || !hasVisibleCover}
        onClick={onRemove}
      >
        <Trash2 className="artist-icon-sm" />
      </TooltipButton>
    </div>
  );
}

function PlaylistEditCoverPreview({
  visibleSrc,
  previewTitle,
  shuffling,
  onImageError,
}: {
  visibleSrc: string | null;
  previewTitle: string;
  shuffling: boolean;
  onImageError: (src: string) => void;
}) {
  return (
    <div className={`playlist-edit__cover${shuffling ? " is-busy" : ""}`}>
      {visibleSrc ? (
        <img src={visibleSrc} alt="" onError={() => onImageError(visibleSrc)} />
      ) : (
        <span>{(previewTitle || "?").charAt(0).toUpperCase()}</span>
      )}
    </div>
  );
}

function usePlaylistEdits(entry: PlaylistEditModalProps["entry"]) {
  const [draftDetails, setDraftDetails] = useState<PlaylistEdits>({});
  const name = draftDetails.name ?? entry.name;
  const description = draftDetails.description ?? entry.description ?? "";
  const recordHistory = draftDetails.recordHistory ?? entry.recordHistory ?? true;
  const changes: PlaylistEdits = {};
  if (name.trim() !== entry.name) changes.name = name.trim();
  if (description.trim() !== (entry.description ?? ""))
    changes.description = description.trim() || null;
  if (recordHistory !== (entry.recordHistory ?? true)) changes.recordHistory = recordHistory;
  const setDetails = (fields: PlaylistEdits) =>
    setDraftDetails((current) => ({ ...current, ...fields }));
  return { name, description, recordHistory, changes, setDetails };
}

export function PlaylistEditModal({
  entry,
  title,
  onClose,
  onSaveDetails,
}: PlaylistEditModalProps) {
  const { showSuccess, showError, showInfo } = useToast();
  const { artworkUrlFor, bumpArtwork } = usePlaylistArtwork();
  const { name, description, recordHistory, changes, setDetails } = usePlaylistEdits(entry);
  const [previewTitle, setPreviewTitle] = useState(entry.name);
  const [draft, setDraft] = useState<CoverDraft | null>(null);
  const [busy, setBusy] = useState<"shuffle" | "save" | null>(null);
  const [error, setError] = useState("");
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const { data: savedPick = null } = useQuery({
    queryKey: ["playlists", "artwork-pick", entry.id],
    queryFn: () =>
      parseResponse(artwork.pick.$get({ param: artworkParam(entry.id) })).then(
        (response) => response.pick,
      ),
    staleTime: 0,
  });

  useEffect(() => {
    const timer = setTimeout(() => setPreviewTitle(name.trim()), PREVIEW_DELAY_MS);
    return () => clearTimeout(timer);
  }, [name]);

  useEffect(() => {
    if (draft?.kind !== "upload") return;
    const { url } = draft;
    return () => URL.revokeObjectURL(url);
  }, [draft]);

  const originalUrl = entry.importSource?.artworkUrl || null;
  const generated = resolveGeneratedPick(draft, savedPick);
  const src = resolveCoverPreviewSrc({
    draft,
    originalUrl,
    generated,
    entryId: entry.id,
    entryName: entry.name,
    previewTitle,
    artworkUrlFor,
  });
  const visibleSrc = src && src !== failedSrc ? src : null;
  const disabled = busy !== null;

  const shuffle = async (style: PlaylistCoverPick["style"]) => {
    setBusy("shuffle");
    setError("");
    try {
      const { pick } = await parseResponse(
        artwork.shuffle.$post({
          param: artworkParam(entry.id),
          json: { style, previous: generated },
        }),
      );
      setDraft({ kind: "generated", pick });
      if (style === "artist" && !pick.artistKey)
        showInfo("No artist photo available. Using a simple cover.");
    } catch (err) {
      setError(errorText(err, "Failed to shuffle cover"));
    } finally {
      setBusy(null);
    }
  };

  const toggleStyle = () => {
    if (generated?.style === "artist")
      return setDraft({ kind: "generated", pick: { ...generated, style: "simple" } });
    if (generated?.artistKey)
      return setDraft({ kind: "generated", pick: { ...generated, style: "artist" } });
    return shuffle(generated ? "artist" : "simple");
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) return setError("Choose an image file");
    setError("");
    setDraft({ kind: "upload", file, url: URL.createObjectURL(file) });
  };

  const commitChanges = async (changes: PlaylistEdits, cover: CoverDraft | null) => {
    if (Object.keys(changes).length) await onSaveDetails?.(changes);
    if (!cover) return;
    const result = await commitCover(entry.id, cover);
    bumpArtwork(entry.id);
    if ("fallback" in result && result.fallback) {
      showInfo("No artist photo available. Created a simple cover.");
    }
  };

  const save = async () => {
    if (busy) return;
    if (!name.trim()) return setError("Name is required");
    const cover = resolvePendingCover(draft, changes.name !== undefined, savedPick);
    if (!Object.keys(changes).length && !cover) return onClose();
    setBusy("save");
    setError("");
    try {
      await commitChanges(changes, cover);
      showSuccess("Changes saved");
      onClose();
    } catch (err) {
      const message = errorText(err, "Failed to save changes");
      setError(message);
      showError(message);
      setBusy(null);
    }
  };

  return (
    <ModalShell
      open
      initialFocusRef={nameRef}
      title={title}
      className="playlist-modal--edit"
      onClose={onClose}
      disableClose={busy === "save"}
      footer={
        <>
          <button
            type="button"
            onClick={onClose}
            className="btn btn-secondary"
            disabled={busy === "save"}
          >
            Cancel
          </button>
          <button type="button" onClick={save} className="btn btn-primary" disabled={disabled}>
            {busy === "save" ? (
              <DotLoader size="sm" label={null} />
            ) : (
              <Check className="artist-icon-sm" />
            )}
            Save
          </button>
        </>
      }
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="flow-page__hidden-input"
        onChange={handleFileChange}
      />
      <div className="playlist-edit">
        <PlaylistEditCoverPreview
          visibleSrc={visibleSrc}
          previewTitle={previewTitle}
          shuffling={busy === "shuffle"}
          onImageError={setFailedSrc}
        />
        <PlaylistEditTools
          disabled={disabled}
          generatedStyle={generated?.style}
          originalUrl={originalUrl}
          isOriginalDraft={draft?.kind === "original"}
          hasVisibleCover={Boolean(visibleSrc)}
          onShuffle={() => void shuffle(generated?.style ?? "artist")}
          onToggleStyle={() => void toggleStyle()}
          onUploadClick={() => fileInputRef.current?.click()}
          onSelectOriginal={() => setDraft({ kind: "original" })}
          onRemove={() => setDraft({ kind: "removed" })}
        />
        {onSaveDetails ? (
          <>
            <PlaylistFields
              nameRef={nameRef}
              name={name}
              description={description}
              onNameChange={(name) => {
                setDetails({ name });
                if (error) setError("");
              }}
              onDescriptionChange={(description) => setDetails({ description })}
              onSubmit={save}
              disabled={disabled}
            />
            <label className="playlist-edit__history">
              Include in listening history
              <PillToggle
                checked={recordHistory}
                aria-label="Include in listening history"
                disabled={disabled}
                onChange={(event) => setDetails({ recordHistory: event.target.checked })}
              />
            </label>
          </>
        ) : null}
        {error ? <p className="artist-error-text">{error}</p> : null}
      </div>
    </ModalShell>
  );
}
