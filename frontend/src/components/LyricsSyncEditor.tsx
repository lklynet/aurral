import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { useAudioQueue, useAudioQueueActions } from "../contexts/audioQueueContext";
import { lyricsClient } from "../utils/api/clients/lyrics";
import { getApiErrorMessage } from "../utils/api/errors";
import {
  buildSyncedLrc,
  draftFromLines,
  formatStamp,
  lineIndexOfCursor,
  markNext,
  releaseMark,
  pendingWord,
  restartAt,
  skipLine,
  type SourceLine,
  timeDraft,
  undoMark,
  type SyncState,
} from "../utils/lyricsSync.ts";
import { KaraokeWords } from "./KaraokeWords";

const SPEEDS = [0.5, 0.75, 1] as const;

const POSITION_TICK_MS = 250;
const RESTART_LEAD_SEC = 3;

interface LyricsSyncEditorProps {
  title: string;
  libraryAlbumId: string;
  libraryTrackId: string;
  lines: readonly SourceLine[];
  onClose: () => void;
}

// Word-by-word sync for the playing track. Hold Space while a word is sung and let go when it ends;
// Backspace takes the
// last mark back. The draft is saved as an enhanced .lrc next to the file.
export default function LyricsSyncEditor({
  title,
  libraryAlbumId,
  libraryTrackId,
  lines: sourceLines,
  onClose,
}: LyricsSyncEditorProps) {
  const { getPosition, isPlaying } = useAudioQueue();
  const { seek, setPlaybackRate, togglePlayPause } = useAudioQueueActions();
  const [rate, setRate] = useState(1);
  // A slower song is easier to tap along with. Normal speed comes back when the editor closes.
  useEffect(() => {
    setPlaybackRate(rate);
  }, [rate, setPlaybackRate]);
  useEffect(() => () => setPlaybackRate(1), [setPlaybackRate]);
  const queryClient = useQueryClient();
  // Lines with romaji under them are marked on the romaji by default: it is what can be read along.
  const hasRomaji = useMemo(
    () => sourceLines.some((line) => line.secondary?.length && line.value.trim()),
    [sourceLines],
  );
  const [onRomaji, setOnRomaji] = useState(hasRomaji);
  const [state, setState] = useState<SyncState>(() => ({
    lines: draftFromLines(sourceLines, { onRomaji: hasRomaji }),
    cursor: 0,
  }));
  const markOn = (romaji: boolean) => {
    setOnRomaji(romaji);
    setState({ lines: draftFromLines(sourceLines, { onRomaji: romaji }), cursor: 0 });
  };
  const [previewing, setPreviewing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [positionMs, setPositionMs] = useState(() => getPosition() * 1000);
  const getPositionRef = useRef(getPosition);
  getPositionRef.current = getPosition;

  useEffect(() => {
    const tick = () => setPositionMs(getPositionRef.current() * 1000);
    tick();
    const interval = window.setInterval(tick, POSITION_TICK_MS);
    return () => window.clearInterval(interval);
  }, []);

  // The editor owns Space and Backspace while it is open. Typing fields keep their keys.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
      const target = event.target instanceof Element ? event.target : null;
      if (
        target?.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])")
      )
        return;
      if (event.key === " " && !event.shiftKey) {
        event.preventDefault();
        if (!event.repeat) {
          const position = getPositionRef.current() * 1000;
          setState((current) => markNext(current, position));
        }
      } else if (event.key === "Backspace") {
        event.preventDefault();
        setState((current) => undoMark(current));
      }
    };
    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.key !== " ") return;
      const position = getPositionRef.current() * 1000;
      setState((current) => releaseMark(current, position));
    };
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
    };
  }, []);

  const timed = useMemo(() => timeDraft(state.lines), [state.lines]);
  const built = useMemo(() => buildSyncedLrc(state.lines), [state.lines]);
  const cursorLine = lineIndexOfCursor(state);
  const nextWord = pendingWord(state);
  const activeTimed = timed.lines.findLastIndex((line) => line.start <= positionMs);

  const mark = () => setState((current) => markNext(current, getPositionRef.current() * 1000));
  const release = () =>
    setState((current) => releaseMark(current, getPositionRef.current() * 1000));
  const undo = () => setState((current) => undoMark(current));
  const skip = () => setState((current) => skipLine(current));
  const restart = (lineIndex: number) => {
    const from =
      state.lines[lineIndex]?.words[0]?.start ?? sourceLines[lineIndex]?.start ?? positionMs;
    seek(Math.max(0, from / 1000 - RESTART_LEAD_SEC));
    setState((current) => restartAt(current, lineIndex));
  };

  const save = async () => {
    if (!built.timedLines || saving) return;
    setSaving(true);
    setError(null);
    try {
      await parseResponse(
        lyricsClient.sidecar.$put({
          json: { libraryAlbumId, libraryTrackId, lrc: built.lrc },
        }),
      );
      await queryClient.invalidateQueries({ queryKey: ["lyrics"] });
      onClose();
    } catch (saveError) {
      setError(getApiErrorMessage(saveError, "Couldn't save the lyrics"));
    } finally {
      setSaving(false);
    }
  };

  const total = state.lines.reduce((count, line) => count + line.words.length, 0);
  let flat = 0;

  return (
    <section
      className="lyrics-sync"
      data-lyrics-sync-editor
      aria-label={`Sync lyrics for ${title}`}
    >
      <div className="lyrics-sync__bar">
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={togglePlayPause}
          aria-label={isPlaying ? "Pause" : "Play"}
        >
          {isPlaying ? "Pause" : "Play"}
        </button>
        <div className="lyrics-sync__speed" role="group" aria-label="Playback speed">
          {SPEEDS.map((speed) => (
            <button
              key={speed}
              type="button"
              className={`btn btn-xs ${speed === rate ? "btn-primary" : "btn-ghost"}`}
              aria-pressed={speed === rate}
              onClick={() => setRate(speed)}
            >
              {speed}×
            </button>
          ))}
        </div>
        {hasRomaji ? (
          <div className="lyrics-sync__speed" role="group" aria-label="Mark on">
            <span className="lyrics-sync__status">Mark on</span>
            {(
              [
                [true, "Romaji"],
                [false, "Original"],
              ] as const
            ).map(([romaji, label]) => (
              <button
                key={label}
                type="button"
                className={`btn btn-xs ${romaji === onRomaji ? "btn-primary" : "btn-ghost"}`}
                aria-pressed={romaji === onRomaji}
                onClick={() => romaji !== onRomaji && markOn(romaji)}
              >
                {label}
              </button>
            ))}
          </div>
        ) : null}
        <span className="lyrics-sync__status" aria-live="polite">
          {formatStamp(positionMs)} ·{" "}
          {nextWord
            ? `Next: "${nextWord.text}" (${state.cursor + 1} of ${total})`
            : "Every word is marked"}
        </span>
      </div>

      {previewing ? (
        <ol className="lyrics-sync__preview">
          {timed.lines.map((line, index) => (
            <li key={index} className={index === activeTimed ? "is-active" : undefined}>
              {index === activeTimed && line.words.length ? (
                <KaraokeWords words={line.words} />
              ) : (
                line.text
              )}
            </li>
          ))}
        </ol>
      ) : (
        <ol className="lyrics-sync__lines">
          {state.lines.map((line, lineIndex) => {
            const lineFirst = flat;
            const words = line.words.map((word, wordIndex) => {
              const index = lineFirst + wordIndex;
              const className =
                index < state.cursor ? "is-marked" : index === state.cursor ? "is-pending" : "";
              return (
                <span key={wordIndex} className={`lyrics-sync__word ${className}`.trim()}>
                  {word.text}
                  {word.gap}
                </span>
              );
            });
            flat += line.words.length;
            return (
              <li
                key={lineIndex}
                className={`lyrics-sync__line${lineIndex === cursorLine ? " is-current" : ""}${
                  line.marked ? "" : " is-untimed"
                }`}
              >
                <span className="lyrics-sync__number">{lineIndex + 1}</span>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs lyrics-sync__restart"
                  onClick={() => restart(lineIndex)}
                >
                  Restart
                </button>
                <span className="lyrics-sync__text">
                  {words}
                  {line.primary ? (
                    <span className="lyrics-sync__original">
                      {line.primary.map((word) => word.text + word.gap).join("")}
                    </span>
                  ) : null}
                </span>
              </li>
            );
          })}
        </ol>
      )}

      <div className="lyrics-sync__actions">
        <button
          type="button"
          className="btn btn-primary lyrics-sync__mark"
          onPointerDown={mark}
          onPointerUp={release}
          onPointerLeave={release}
          onKeyDown={(event) => event.key === " " && event.preventDefault()}
          disabled={!nextWord}
        >
          Hold while sung (Space)
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={undo}
          disabled={state.cursor === 0}
        >
          Undo (Backspace)
        </button>
        <button type="button" className="btn btn-secondary" onClick={skip} disabled={!nextWord}>
          Skip line
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => setPreviewing((value) => !value)}
        >
          {previewing ? "Edit" : "Preview"}
        </button>
      </div>

      {error ? (
        <p className="lyrics-sync__error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="lyrics-sync__footer">
        <span className="lyrics-sync__note">
          {built.omitted
            ? `${built.omitted} untimed ${built.omitted === 1 ? "line" : "lines"} will be left out`
            : null}
        </span>
        <button type="button" className="btn btn-secondary" onClick={onClose} disabled={saving}>
          Cancel
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={save}
          disabled={!built.timedLines || saving}
        >
          {saving ? "Saving…" : "Save"}
        </button>
      </div>
    </section>
  );
}
