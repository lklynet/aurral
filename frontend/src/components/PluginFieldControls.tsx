import { useId, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import PillToggle from "./PillToggle";
import { Select } from "./Select";
import { useDebouncedValue } from "../hooks/useDebouncedValue.ts";
import {
  CommaTokenInput,
  fetchGenreSuggestions,
} from "../pages/playlists/components/CommaTokenInput.tsx";
import type { ActionTargetInput, PluginActionField } from "../hooks/usePluginActions.ts";
import { pluginsClient } from "../utils/api/clients/plugins.ts";

const suggest = pluginsClient[":id"].actions[":action"].suggest.$post;

export type PluginFieldValues = Record<string, string | number | boolean>;

export function initialFieldValues(
  fields: readonly PluginActionField[],
  existing?: PluginFieldValues,
): PluginFieldValues {
  const result: PluginFieldValues = {};
  for (const field of fields) {
    const existingValue = existing?.[field.key];
    if (existingValue !== undefined) {
      result[field.key] = existingValue;
    } else if (field.default !== undefined) {
      result[field.key] = field.default;
    } else if (field.type === "boolean") {
      result[field.key] = false;
    } else if (field.type === "select" && field.options?.[0]) {
      result[field.key] = field.options[0].value;
    }
  }
  return result;
}

function validatePattern(pattern: string, text: string) {
  try {
    return new RegExp(pattern).test(text);
  } catch {
    return true;
  }
}

function validateNumberFormField(field: PluginActionField, raw: string | number | boolean) {
  const numeric = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(numeric)) return `${field.label}: enter a number`;
  if (field.min !== undefined && numeric < field.min) {
    return `${field.label}: must be at least ${field.min}`;
  }
  if (field.max !== undefined && numeric > field.max) {
    return `${field.label}: must be at most ${field.max}`;
  }
  return null;
}

function validateTextFormField(field: PluginActionField, raw: string | number | boolean) {
  const text = String(raw);
  if (field.maxLength && text.length > field.maxLength) {
    return `${field.label}: at most ${field.maxLength} characters`;
  }
  if (field.pattern && !validatePattern(field.pattern, text)) {
    return `${field.label}: doesn't match the expected format`;
  }
  return null;
}

export function validatePluginFormFields(
  fields: readonly PluginActionField[],
  values: PluginFieldValues,
): string | null {
  for (const field of fields) {
    const raw = values[field.key];
    if (raw === undefined || raw === "") {
      if (field.required && field.type !== "boolean") return `Enter ${field.label}`;
      continue;
    }
    if (field.type === "number") {
      const issue = validateNumberFormField(field, raw);
      if (issue) return issue;
    } else if (field.type === "text" || field.type === "password") {
      const issue = validateTextFormField(field, raw);
      if (issue) return issue;
    }
  }
  return null;
}

function SuggestableTextField({
  id,
  field,
  value,
  disabled,
  suggestContext,
  onChange,
}: {
  id: string;
  field: PluginActionField;
  value: string;
  disabled: boolean;
  suggestContext?: { pluginId: string; actionId: string; target: ActionTargetInput };
  onChange: (value: string) => void;
}) {
  const [picked, setPicked] = useState(false);
  const typed = value.trim();
  const query = useDebouncedValue(typed, 250);
  const found = useQuery({
    queryKey: [
      "plugins",
      "suggest",
      suggestContext?.pluginId,
      suggestContext?.actionId,
      field.key,
      suggestContext?.target,
      query,
    ],
    queryFn: ({ signal }) =>
      parseResponse(
        suggest(
          {
            param: {
              id: suggestContext?.pluginId ?? "",
              action: suggestContext?.actionId ?? "",
            },
            json: {
              ...(suggestContext?.target ?? {}),
              query,
              field: field.key,
            },
          },
          { init: { signal } },
        ),
      ),
    enabled: Boolean(field.suggest && suggestContext && query),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
  const suggestions = typed && !picked ? (found.data?.suggestions ?? []) : [];

  return (
    <div className="plugin-field__suggest-wrap">
      <input
        id={id}
        type="text"
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
          setPicked(false);
        }}
        className="input input--tall"
        placeholder={field.placeholder}
        maxLength={field.maxLength ?? 2000}
        autoComplete="off"
        disabled={disabled}
      />
      {suggestions.length > 0 ? (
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
                onChange(suggestion);
                setPicked(true);
              }}
            >
              {suggestion}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function stringFieldValue(value: string | number | boolean | undefined) {
  return value === undefined ? "" : String(value);
}

function NumberFieldControl({
  id,
  field,
  value,
  disabled,
  onChange,
}: {
  id: string;
  field: PluginActionField;
  value: string | number | boolean | undefined;
  disabled: boolean;
  onChange: (next: number | undefined) => void;
}) {
  return (
    <input
      id={id}
      type="number"
      value={value === undefined || value === "" ? "" : String(value)}
      min={field.min}
      max={field.max}
      step={field.step}
      placeholder={field.placeholder}
      className="input input--tall"
      disabled={disabled}
      onChange={(event) => {
        const raw = event.target.value;
        onChange(raw === "" ? undefined : Number(raw));
      }}
    />
  );
}

function FieldControl({
  id,
  field,
  value,
  disabled,
  suggestContext,
  onChange,
}: {
  id: string;
  field: PluginActionField;
  value: string | number | boolean | undefined;
  disabled: boolean;
  suggestContext?: { pluginId: string; actionId: string; target: ActionTargetInput };
  onChange: (next: string | number | boolean | undefined) => void;
}) {
  if (field.type === "select") {
    return (
      <Select
        id={id}
        value={stringFieldValue(value)}
        disabled={disabled}
        options={(field.options ?? []).map((option) => ({
          value: option.value,
          label: option.label,
        }))}
        onChange={(next) => onChange(next)}
      />
    );
  }
  if (field.type === "tags") {
    return (
      <CommaTokenInput
        value={stringFieldValue(value)}
        placeholder={field.placeholder}
        fetchSuggestions={fetchGenreSuggestions}
        suggestionLabel={field.label}
        onChange={(next) => onChange(next)}
        onCommit={(tags) => onChange(tags.join(", "))}
      />
    );
  }
  if (field.type === "number") {
    return (
      <NumberFieldControl
        id={id}
        field={field}
        value={value}
        disabled={disabled}
        onChange={onChange}
      />
    );
  }
  if (field.type === "password") {
    return (
      <input
        id={id}
        type="password"
        value={stringFieldValue(value)}
        placeholder={field.placeholder}
        maxLength={field.maxLength ?? 2000}
        autoComplete="off"
        className="input input--tall"
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  }
  return (
    <SuggestableTextField
      id={id}
      field={field}
      value={stringFieldValue(value)}
      disabled={disabled}
      suggestContext={suggestContext}
      onChange={(next) => onChange(next)}
    />
  );
}

export function PluginFieldRow({
  field,
  value,
  disabled,
  suggestContext,
  onChange,
}: {
  field: PluginActionField;
  value: string | number | boolean | undefined;
  disabled: boolean;
  suggestContext?: { pluginId: string; actionId: string; target: ActionTargetInput };
  onChange: (next: string | number | boolean | undefined) => void;
}) {
  const id = useId();

  if (field.type === "boolean") {
    return (
      <div className="plugin-field plugin-field--toggle">
        <div className="plugin-field__copy">
          <label className="artist-field-label" htmlFor={id}>
            {field.label}
          </label>
          {field.help ? <p className="plugin-field__help">{field.help}</p> : null}
        </div>
        <PillToggle
          id={id}
          aria-label={field.label}
          checked={value === true}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
        />
      </div>
    );
  }

  return (
    <div className="plugin-field">
      <label className="artist-field-label" htmlFor={id}>
        {field.label}
      </label>
      <FieldControl
        id={id}
        field={field}
        value={value}
        disabled={disabled}
        suggestContext={suggestContext}
        onChange={onChange}
      />
      {field.help ? <p className="plugin-field__help">{field.help}</p> : null}
    </div>
  );
}
