import { useEffect, useRef, useState, type DragEvent } from "react";
import { Music, Upload, X } from "../../components/icons";
import TooltipButton from "../../components/TooltipButton";
import { playbackAction } from "../../components/playbackAction";
import { useAudioQueue } from "../../contexts/audioQueueContext";
import { useLounge } from "../../contexts/LoungeContext";
import { normalizeQueueTrack } from "../../utils/audioQueue";

const ACCEPTED_AUDIO = ".aac,.aif,.aiff,.alac,.ape,.flac,.m4a,.mp3,.ogg,.opus,.wav,.wma,audio/*";
const MAX_UPLOAD_BYTES = 250 * 1024 * 1024;

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const units = ["B", "KB", "MB", "GB"];
  let amount = bytes;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024;
    unit += 1;
  }
  return `${amount >= 10 || unit === 0 ? Math.round(amount) : amount.toFixed(1)} ${units[unit]}`;
}

function fileExtension(name: string) {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toUpperCase() : "";
}

function uploadHint(mode: "missing" | "replacement" | "review") {
  if (mode === "replacement") {
    return "Aurral checks the audio, tags it for this track, and replaces your current file once it passes.";
  }
  if (mode === "review") {
    return "Aurral checks the audio, imports it for this track, and discards the file waiting for review.";
  }
  return "Aurral checks the audio, tags it for this track, and saves it into your Library.";
}

function LocalFilePreviewButton({
  file,
  title,
  artist,
}: {
  file: File;
  title: string;
  artist: string;
}) {
  const { currentTrack, isPlaying, isStarting, isLoading, playTrack, togglePlayPause } =
    useAudioQueue();
  const { lounge } = useLounge();
  const trackId = `manual-upload-preview:${file.name}:${file.size}:${file.lastModified}`;
  const urlRef = useRef<{ file: File; url: string } | null>(null);
  useEffect(
    () => () => {
      if (urlRef.current) {
        URL.revokeObjectURL(urlRef.current.url);
        urlRef.current = null;
      }
    },
    [file],
  );
  if (lounge) return null;
  const active = currentTrack?.id === trackId && currentTrack.isPreview;
  const playing = active && (isPlaying || isStarting);
  const loading = active && isLoading;
  const { Icon, label } = playbackAction({
    playing,
    loading,
    previewOnly: true,
  });
  const handleToggle = () => {
    if (active) {
      togglePlayPause();
      return;
    }
    if (urlRef.current?.file !== file) {
      if (urlRef.current) URL.revokeObjectURL(urlRef.current.url);
      urlRef.current = { file, url: URL.createObjectURL(file) };
    }
    playTrack(
      normalizeQueueTrack({
        id: trackId,
        src: urlRef.current.url,
        title,
        artist,
        album: "",
        isPreview: true,
      }),
    );
  };
  return (
    <TooltipButton
      label={label}
      className="btn btn-ghost btn-icon manual-search-result__icon-btn"
      onClick={handleToggle}
      aria-pressed={playing}
    >
      <Icon aria-hidden="true" />
    </TooltipButton>
  );
}

export function UploadFilePanel({
  mode,
  file,
  artistName,
  trackName,
  disabled,
  error,
  onSelectFile,
  onValidationError,
}: {
  mode: "missing" | "replacement" | "review";
  file: File | null;
  artistName: string;
  trackName: string;
  disabled: boolean;
  error: string;
  onSelectFile: (file: File | null) => void;
  onValidationError: (message: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);

  const acceptFile = (picked: File | null | undefined) => {
    if (!picked) return;
    if (picked.size <= 0) {
      onValidationError("Choose a non-empty audio file.");
      return;
    }
    if (picked.size > MAX_UPLOAD_BYTES) {
      onValidationError("File exceeds the 250 MB upload limit.");
      return;
    }
    onValidationError("");
    onSelectFile(picked);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (disabled) return;
    acceptFile(event.dataTransfer.files[0]);
  };

  return (
    <div className="manual-upload-panel">
      <input
        ref={inputRef}
        type="file"
        accept={ACCEPTED_AUDIO}
        className="sr-only"
        disabled={disabled}
        onChange={(event) => {
          acceptFile(event.target.files?.[0]);
          event.target.value = "";
        }}
      />
      <div
        className={`manual-upload-dropzone${dragging ? " is-dragging" : ""}${file ? " has-file" : ""}`}
        onDragOver={(event) => {
          event.preventDefault();
          if (!disabled) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
      >
        <Upload className="manual-upload-dropzone__icon" aria-hidden="true" />
        <p className="manual-upload-dropzone__title">
          {file ? "Drop another audio file to replace selection" : "Drop an audio file here"}
        </p>
        <p className="manual-upload-dropzone__meta">
          FLAC, MP3, M4A, AAC, OPUS, WAV, AIFF, OGG, or ALAC · up to 250 MB
        </p>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={disabled}
          onClick={() => inputRef.current?.click()}
        >
          {file ? "Choose a different file" : "Choose audio file"}
        </button>
      </div>

      {file ? (
        <div className="manual-search-result is-selected">
          <div className="manual-upload-selected">
            <Music className="artist-icon-sm" aria-hidden="true" />
            <span className="manual-search-result__content">
              <strong>{file.name}</strong>
              <small>
                {[fileExtension(file.name), formatBytes(file.size)].filter(Boolean).join(" · ")}
              </small>
            </span>
          </div>
          <div className="manual-search-result__actions">
            <LocalFilePreviewButton
              file={file}
              title={trackName || file.name}
              artist={artistName || "Audio file"}
            />
            <TooltipButton
              label="Remove file"
              className="btn btn-ghost btn-icon manual-search-result__icon-btn"
              disabled={disabled}
              onClick={() => {
                onSelectFile(null);
                onValidationError("");
              }}
            >
              <X aria-hidden="true" />
            </TooltipButton>
          </div>
        </div>
      ) : null}

      <p className="manual-upload-panel__hint">{uploadHint(mode)}</p>
      {error ? (
        <p className="artist-error-text" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
