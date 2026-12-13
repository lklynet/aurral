import { use, useId, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { ModalShell } from "./PlaylistModals.tsx";
import { DotLoader } from "./DotLoader";
import { useDebouncedValue } from "../hooks/useDebouncedValue.ts";
import {
  PluginLinksContext,
  runPluginAction,
  type PluginActionPrompt as Prompt,
} from "../hooks/usePluginActions.ts";
import { useToast } from "../contexts/ToastContext";
import { pluginsClient } from "../utils/api/clients/plugins.ts";
import { getApiErrorMessage } from "../utils/api/errors.ts";

const suggest = pluginsClient[":id"].actions[":action"].suggest.$post;

function useSuggestions({ action, target }: Prompt, typed: string) {
  const query = useDebouncedValue(typed, 250);
  const found = useQuery({
    queryKey: ["plugins", "suggest", action.pluginId, action.id, target, query],
    queryFn: ({ signal }) =>
      parseResponse(
        suggest(
          { param: { id: action.pluginId, action: action.id }, json: { ...target, query } },
          { init: { signal } },
        ),
      ),
    enabled: action.input.suggest && query !== "",
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
  return typed ? (found.data?.suggestions ?? []) : [];
}

export default function PluginActionPrompt({
  action,
  target,
  onClose,
}: Prompt & { onClose: () => void }) {
  const formId = useId();
  const inputId = useId();
  const showLinks = use(PluginLinksContext);
  const { showSuccess } = useToast();
  const [text, setText] = useState("");
  const [picked, setPicked] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const typed = text.trim();
  const suggestions = useSuggestions({ action, target }, typed);

  const submit = async () => {
    if (!typed) return setError(`Enter ${action.input.label}`);
    setRunning(true);
    setError("");
    try {
      const result = await runPluginAction(action, target, typed);
      if ("links" in result && showLinks) showLinks(result);
      else showSuccess(result.message);
      onClose();
    } catch (failure) {
      setError(getApiErrorMessage(failure, `${action.pluginName} failed`));
      setRunning(false);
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
          <button type="submit" form={formId} className="btn btn-primary" disabled={running}>
            {running ? <DotLoader size="sm" label={null} /> : null}
            {action.label}
          </button>
        </>
      }
    >
      <form
        id={formId}
        className="playlist-modal__fields"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <label className="artist-field-label" htmlFor={inputId}>
          {action.input.label}
        </label>
        <input
          id={inputId}
          type="text"
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setPicked(false);
            setError("");
          }}
          className="input input--tall"
          placeholder={action.input.placeholder}
          maxLength={2000}
          autoComplete="off"
          autoFocus
          disabled={running}
        />
        {suggestions.length && !picked ? (
          <div
            className="playlist-members__suggestions"
            onMouseDown={(event) => event.preventDefault()}
          >
            {suggestions.map((suggestion) => (
              <button
                type="button"
                key={suggestion}
                className="artist-menu-item"
                onClick={() => {
                  setText(suggestion);
                  setPicked(true);
                }}
              >
                {suggestion}
              </button>
            ))}
          </div>
        ) : null}
        {error ? (
          <p className="artist-error-text" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </ModalShell>
  );
}
