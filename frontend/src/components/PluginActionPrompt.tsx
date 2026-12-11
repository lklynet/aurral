import { useId, useState, type KeyboardEvent } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { ModalShell } from "./PlaylistModals.tsx";
import { DotLoader } from "./DotLoader";
import { useDebouncedValue } from "../hooks/useDebouncedValue.ts";
import { runPluginAction, type PluginActionPrompt as Prompt } from "../hooks/usePluginActions.ts";
import { useToast } from "../contexts/ToastContext";
import { pluginsClient } from "../utils/api/clients/plugins.ts";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import "./PluginActionPrompt.css";

const SUGGEST_DEBOUNCE_MS = 250;
const suggest = pluginsClient[":id"].actions[":action"].suggest.$post;

function useSuggestions({ action, target }: Prompt, text: string, enabled: boolean) {
  const query = useDebouncedValue(text.trim(), SUGGEST_DEBOUNCE_MS);
  const found = useQuery({
    queryKey: ["plugins", "suggest", action.pluginId, action.id, target, query],
    queryFn: ({ signal }) =>
      parseResponse(
        suggest(
          { param: { id: action.pluginId, action: action.id }, json: { ...target, query } },
          { init: { signal } },
        ),
      ),
    enabled: enabled && query !== "",
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
  return text.trim() ? (found.data?.suggestions ?? []) : [];
}

// -1 is the field itself; arrows cycle through the suggestions and back.
const step = (active: number, count: number, by: number) =>
  ((active + 1 + by + count + 1) % (count + 1)) - 1;

export default function PluginActionPrompt({
  action,
  target,
  onClose,
}: Prompt & { onClose: () => void }) {
  const field = action.input ?? { label: action.label, placeholder: undefined, suggest: false };
  const inputId = useId();
  const listId = useId();
  const { showSuccess } = useToast();
  const [text, setText] = useState("");
  const [highlighted, setHighlighted] = useState(-1);
  const [listOpen, setListOpen] = useState(true);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const found = useSuggestions({ action, target }, text, field.suggest);
  const listed = listOpen ? found : [];
  const active = highlighted < listed.length ? highlighted : -1;

  const choose = (value: string) => {
    setText(value);
    setHighlighted(-1);
    setListOpen(false);
  };

  const submit = async () => {
    const value = text.trim();
    if (!value) return setError(`Enter ${field.label}`);
    setRunning(true);
    setError("");
    try {
      showSuccess((await runPluginAction(action, target, value)).message);
      onClose();
    } catch (failure) {
      setError(getApiErrorMessage(failure, `${action.pluginName} failed`));
      setRunning(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && listed.length) {
      event.preventDefault();
      setHighlighted(step(active, listed.length, event.key === "ArrowDown" ? 1 : -1));
    } else if (event.key === "Escape" && listed.length) {
      event.stopPropagation();
      setHighlighted(-1);
      setListOpen(false);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const picked = listed[active];
      if (picked !== undefined) choose(picked);
      else if (!running) void submit();
    }
  };

  return (
    <ModalShell
      open
      className="playlist-modal--create"
      title={action.label}
      onClose={onClose}
      disableClose={running}
      footer={
        <>
          <button type="button" onClick={onClose} className="btn btn-secondary" disabled={running}>
            Cancel
          </button>
          <button type="button" onClick={submit} className="btn btn-primary" disabled={running}>
            {running ? <DotLoader size="sm" label={null} /> : null}
            {action.label}
          </button>
        </>
      }
    >
      <div className="playlist-modal__fields">
        <label className="artist-field-label" htmlFor={inputId}>
          {field.label}
        </label>
        <input
          id={inputId}
          type="text"
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setListOpen(true);
            setHighlighted(-1);
            setError("");
          }}
          onKeyDown={onKeyDown}
          className="input input--tall"
          placeholder={field.placeholder}
          maxLength={2000}
          autoComplete="off"
          autoFocus
          disabled={running}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={listed.length > 0}
          aria-controls={listId}
          aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
        />
        <SuggestionList
          id={listId}
          label={`${field.label} suggestions`}
          suggestions={listed}
          active={active}
          onHighlight={setHighlighted}
          onChoose={choose}
        />
        {error ? (
          <p className="artist-error-text" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </ModalShell>
  );
}

function SuggestionList({
  id,
  label,
  suggestions,
  active,
  onHighlight,
  onChoose,
}: {
  id: string;
  label: string;
  suggestions: string[];
  active: number;
  onHighlight: (index: number) => void;
  onChoose: (value: string) => void;
}) {
  if (!suggestions.length) return null;
  return (
    <div
      id={id}
      role="listbox"
      aria-label={label}
      className="plugin-action-prompt__suggestions"
      onMouseDown={(event) => event.preventDefault()}
    >
      {suggestions.map((suggestion, index) => (
        <div
          key={suggestion}
          id={`${id}-${index}`}
          role="option"
          aria-selected={index === active}
          className={`artist-menu-item${index === active ? " is-active" : ""}`}
          onMouseEnter={() => onHighlight(index)}
          onClick={() => onChoose(suggestion)}
        >
          {suggestion}
        </div>
      ))}
    </div>
  );
}
