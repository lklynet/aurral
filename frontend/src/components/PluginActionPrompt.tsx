import { useId, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { ModalShell } from "./PlaylistModals.tsx";
import { DotLoader } from "./DotLoader";
import {
  initialFieldValues,
  PluginFieldRow,
  validatePluginFormFields,
  type PluginFieldValues,
} from "./PluginFieldControls.tsx";
import { useDebouncedValue } from "../hooks/useDebouncedValue.ts";
import {
  runPluginAction,
  useShowPluginActionResult,
  type PluginActionPrompt as Prompt,
} from "../hooks/usePluginActions.ts";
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
    enabled: Boolean(action.input?.suggest && query !== ""),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
  return typed ? (found.data?.suggestions ?? []) : [];
}

function SingleTextPromptField({
  inputId,
  input,
  text,
  suggestions,
  picked,
  running,
  onChange,
  onPick,
}: {
  inputId: string;
  input: NonNullable<Prompt["action"]["input"]>;
  text: string;
  suggestions: string[];
  picked: boolean;
  running: boolean;
  onChange: (value: string) => void;
  onPick: (value: string) => void;
}) {
  return (
    <>
      <label className="artist-field-label" htmlFor={inputId}>
        {input.label}
      </label>
      <input
        id={inputId}
        type="text"
        value={text}
        onChange={(event) => onChange(event.target.value)}
        className="input input--tall"
        placeholder={input.placeholder}
        maxLength={2000}
        autoComplete="off"
        autoFocus
        disabled={running}
      />
      {suggestions.length > 0 && !picked ? (
        <div
          className="playlist-members__suggestions"
          onMouseDown={(event) => event.preventDefault()}
        >
          {suggestions.map((suggestion) => (
            <button
              type="button"
              key={suggestion}
              className="artist-menu-item"
              onClick={() => onPick(suggestion)}
            >
              {suggestion}
            </button>
          ))}
        </div>
      ) : null}
    </>
  );
}

function updatePromptField(
  previous: PluginFieldValues,
  key: string,
  next: string | number | boolean | undefined,
) {
  const updated = { ...previous };
  if (next === undefined) delete updated[key];
  else updated[key] = next;
  return updated;
}

function validatePromptSubmission(
  action: Prompt["action"],
  typed: string,
  fields: NonNullable<Prompt["action"]["fields"]>,
  values: PluginFieldValues,
) {
  if (action.input && !typed) return `Enter ${action.input.label}`;
  if (fields.length) return validatePluginFormFields(fields, values);
  return null;
}

function PromptFooter({
  formId,
  confirm,
  actionLabel,
  running,
  onClose,
}: {
  formId: string;
  confirm: Prompt["action"]["confirm"] | null;
  actionLabel: string;
  running: boolean;
  onClose: () => void;
}) {
  return (
    <>
      <button type="button" onClick={onClose} className="btn btn-secondary" disabled={running}>
        Cancel
      </button>
      <button
        type="submit"
        form={formId}
        className={confirm?.destructive ? "btn btn-danger" : "btn btn-primary"}
        disabled={running}
      >
        {running ? <DotLoader size="sm" label={null} /> : null}
        {confirm?.label || actionLabel}
      </button>
    </>
  );
}

export default function PluginActionPrompt({
  action,
  target,
  onClose,
}: Prompt & { onClose: () => void }) {
  const formId = useId();
  const inputId = useId();
  const showResult = useShowPluginActionResult();
  const [text, setText] = useState("");
  const [picked, setPicked] = useState(false);
  const fields = action.fields ?? [];
  const [values, setValues] = useState<PluginFieldValues>(() => initialFieldValues(fields));
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const typed = text.trim();
  const suggestions = useSuggestions({ action, target }, typed);
  const confirm = action.confirm ?? null;

  const submit = async () => {
    const issue = validatePromptSubmission(action, typed, fields, values);
    if (issue) return setError(issue);
    setRunning(true);
    setError("");
    try {
      showResult(
        await runPluginAction(action, target, {
          ...(action.input && { input: typed }),
          ...(fields.length > 0 && { values }),
        }),
      );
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
      title={confirm?.title || action.label}
      onClose={onClose}
      disableClose={running}
      footer={
        <PromptFooter
          formId={formId}
          confirm={confirm}
          actionLabel={action.label}
          running={running}
          onClose={onClose}
        />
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
        {confirm?.message ? <p className="plugin-field__help">{confirm.message}</p> : null}
        {action.input ? (
          <SingleTextPromptField
            inputId={inputId}
            input={action.input}
            text={text}
            suggestions={suggestions}
            picked={picked}
            running={running}
            onChange={(value) => {
              setText(value);
              setPicked(false);
              setError("");
            }}
            onPick={(value) => {
              setText(value);
              setPicked(true);
            }}
          />
        ) : null}
        {fields.map((field) => (
          <PluginFieldRow
            key={field.key}
            field={field}
            value={values[field.key]}
            disabled={running}
            suggestContext={{ pluginId: action.pluginId, actionId: action.id, target }}
            onChange={(next) => {
              setValues((previous) => updatePromptField(previous, field.key, next));
              setError("");
            }}
          />
        ))}
        {error ? (
          <p className="artist-error-text" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </ModalShell>
  );
}
