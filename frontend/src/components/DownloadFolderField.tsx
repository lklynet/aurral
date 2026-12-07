import { useEffect, useRef, useState } from "react";
import { parseResponse } from "hono/client";
import { filesystemClient } from "../utils/api/clients/filesystem.ts";
import { desktop, onThisComputer } from "../utils/desktop.ts";
import DownloadFolderPickerModal from "./DownloadFolderPickerModal";

import { Folder } from "./icons";
import Tooltip from "./Tooltip";

interface DownloadFolderFieldProps {
  value?: string;
  onChange?: (path: string) => void;
  disabled?: boolean;
  autoApplySuggestion?: boolean;
  suggestFolder?: boolean;
  createOnConfirm?: boolean;
  id?: string;
  helperText?: string;
}

export default function DownloadFolderField({
  value = "",
  onChange,
  disabled = false,
  autoApplySuggestion = true,
  suggestFolder = true,
  createOnConfirm = true,
  id,
  helperText = "",
}: DownloadFolderFieldProps) {
  const [draft, setDraft] = useState(() => String(value || "").trim());
  const [showPicker, setShowPicker] = useState(false);
  const [prefilled, setPrefilled] = useState(false);
  const onChangeRef = useRef(onChange);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  const [prevValue, setPrevValue] = useState(value);
  if (prevValue !== value) {
    setPrevValue(value);
    setDraft(String(value || "").trim());
  }

  useEffect(() => {
    if (!suggestFolder || prefilled || String(value || "").trim() || disabled) return;
    let cancelled = false;
    parseResponse(filesystemClient.browse.$get({ query: {} }))
      .then((result) => {
        if (cancelled) return;
        const suggested = String(result.suggestedDownloadFolder || "").trim();
        if (suggested) {
          setDraft(suggested);
          if (autoApplySuggestion) {
            onChangeRef.current?.(suggested);
          }
        }
        setPrefilled(true);
      })
      .catch(() => {
        if (!cancelled) setPrefilled(true);
      });
    return () => {
      cancelled = true;
    };
  }, [autoApplySuggestion, disabled, prefilled, suggestFolder, value]);

  const commitDraft = (nextValue?: string) => {
    const trimmed = String(nextValue ?? draft).trim();
    setDraft(trimmed);
    if (trimmed === String(value || "").trim()) return;
    onChange?.(trimmed);
  };

  const browse = () => {
    if (!desktop || !onThisComputer) return setShowPicker(true);
    void desktop.invoke("folder:choose").then((path) => {
      if (path) commitDraft(path);
    });
  };

  return (
    <>
      <div className="download-folder-field">
        <div className="download-folder-field__group">
          <input
            id={id}
            type="text"
            className="download-folder-field__input"
            autoComplete="off"
            spellCheck={false}
            value={draft}
            disabled={disabled}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => commitDraft(draft)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitDraft(draft);
              }
            }}
          />
          <Tooltip content="Browse folders">
            <button
              type="button"
              className="download-folder-field__folder-btn"
              onClick={browse}
              disabled={disabled}
              aria-label="Browse folders"
            >
              <Folder className="artist-icon-xs" />
            </button>
          </Tooltip>
        </div>
        {helperText ? <p className="download-folder-field__helper">{helperText}</p> : null}
      </div>

      {showPicker ? (
        <DownloadFolderPickerModal
          initialPath={draft || value}
          createOnConfirm={createOnConfirm}
          onConfirm={(path) => {
            commitDraft(path);
            setShowPicker(false);
          }}
          onCancel={() => setShowPicker(false)}
        />
      ) : null}
    </>
  );
}
