import "./CommaTokenInput.css";
import { useEffect, useRef, useCallback, useMemo, useState } from "react";
import { parseResponse } from "hono/client";
import { discoveryClient } from "../../../utils/api/clients/discovery.ts";
import { searchUnified } from "../../../utils/api/endpoints/search.ts";
import { getTagColor } from "../../ArtistDetails/utils";
import { useDebouncedTask } from "../../../hooks/useDebouncedTask";

import { Search } from "../../../components/icons";
import { DotLoader } from "../../../components/DotLoader";

interface FocusSuggestion {
  label: string;
  meta: string;
}

interface FocusSuggestionObject {
  label?: unknown;
  name?: unknown;
  title?: unknown;
  meta?: unknown;
  sourceLabel?: unknown;
}

type FocusEntry = string | number | FocusSuggestionObject | null | undefined;

const FLOW_FOCUS_SUGGESTION_DEBOUNCE_MS = 250;
const FLOW_FOCUS_SUGGESTION_LIMIT = 8;

function getCommaTokenInputState(
  value: string | null | undefined,
  options: { commitAll?: boolean } = {},
) {
  const raw = String(value ?? "");
  const endsWithComma = raw.endsWith(",");
  const commitAll = options.commitAll === true;
  const parts = raw.split(",");
  const committedParts = dedupeTokenEntries(parts.slice(0, -1));
  if (endsWithComma || commitAll) {
    return {
      committed: dedupeTokenEntries(parts),
      pending: "",
    };
  }
  const pending = String(parts[parts.length - 1] ?? "").replace(/^\s+/, "");
  return {
    committed: committedParts,
    pending,
  };
}

function dedupeTokenEntries(entries: string[]) {
  const seen = new Set();
  return entries
    .map((entry) => String(entry || "").trim())
    .filter(Boolean)
    .filter((entry) => {
      const key = entry.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function buildCommaTokenInputValue(committed: string[], pending: string | null | undefined) {
  const safeCommitted = dedupeTokenEntries(committed);
  const rawPending = String(pending ?? "").replace(/^\s+/, "");
  const normalizedPending = rawPending.trim();
  if (safeCommitted.length === 0) return rawPending.replace(/^\s+/, "");
  if (!normalizedPending) return `${safeCommitted.join(", ")}, `;
  return `${safeCommitted.join(", ")}, ${rawPending}`;
}

function firstNonEmptyValue(values: unknown[]) {
  const match = values.find((value) => Boolean(value));
  return match == null ? "" : String(match).trim();
}

function normalizeFocusSuggestion(entry: FocusEntry, fallbackMeta = ""): FocusSuggestion | null {
  if (typeof entry === "string" || typeof entry === "number") {
    const label = String(entry).trim();
    return label ? { label, meta: fallbackMeta } : null;
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const label = firstNonEmptyValue([entry.label, entry.name, entry.title]);
  if (!label) return null;
  return {
    label,
    meta: firstNonEmptyValue([entry.meta, entry.sourceLabel, fallbackMeta]),
  };
}

function dedupeFocusSuggestions(
  entries: FocusEntry[] | null | undefined,
  existingEntries: string[] = [],
) {
  const seen = new Set(
    (Array.isArray(existingEntries) ? existingEntries : [])
      .map((entry) =>
        String(entry || "")
          .trim()
          .toLowerCase(),
      )
      .filter(Boolean),
  );
  const out = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const normalized = normalizeFocusSuggestion(entry);
    const key = normalized?.label.toLowerCase();
    if (!normalized || !key || seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

export async function fetchFlowTagSuggestions(query: string, existingEntries: string[] = []) {
  const prefix = query.startsWith("-") ? "-" : "";
  const data = await parseResponse(
    discoveryClient.tags.$get({
      query: {
        q: query.slice(prefix.length).trim() || undefined,
        limit: String(FLOW_FOCUS_SUGGESTION_LIMIT),
      },
    }),
  );
  return dedupeFocusSuggestions(
    data.tags.map((tag) => ({
      label: `${prefix}${tag}`,
      meta: "Tag",
    })),
    existingEntries,
  );
}

export async function fetchGenreSuggestions(query: string, existingEntries: string[] = []) {
  const data = await parseResponse(
    discoveryClient.tags.$get({
      query: { q: query, limit: String(FLOW_FOCUS_SUGGESTION_LIMIT), genres: "1" },
    }),
  );
  return dedupeFocusSuggestions(data.tags, existingEntries);
}

export function suggestFromList(list: string[]) {
  return async (query: string, existingEntries: string[] = []) => {
    const typed = query.trim().toLowerCase();
    return dedupeFocusSuggestions(
      list.filter((entry) => entry.toLowerCase().includes(typed)),
      existingEntries,
    ).slice(0, FLOW_FOCUS_SUGGESTION_LIMIT);
  };
}

export async function fetchFlowArtistSuggestions(query: string, existingEntries: string[] = []) {
  const data = await searchUnified(query, { limit: FLOW_FOCUS_SUGGESTION_LIMIT });
  const artists = [data.top, ...data.artists].filter(
    (item): item is (typeof data.artists)[number] => item?.type === "artist",
  );
  return dedupeFocusSuggestions(
    artists.map((artist) => ({
      label: artist.name,
      meta: artist.source === "metadata" ? "Metadata" : "Artist",
    })),
    existingEntries,
  );
}

function TokenSuggestionsDropdown({
  isFocused,
  loadingSuggestions,
  suggestions,
  suggestionLabel,
  highlightedIndex,
  onHighlight,
  onSelect,
}: {
  isFocused: boolean;
  loadingSuggestions: boolean;
  suggestions: FocusSuggestion[];
  suggestionLabel: string;
  highlightedIndex: number;
  onHighlight: (index: number) => void;
  onSelect: (suggestion: FocusSuggestion) => void;
}) {
  if (!isFocused || (!loadingSuggestions && suggestions.length === 0)) return null;
  return (
    <div className="flow-page__token-suggestions" role="listbox" aria-label={suggestionLabel}>
      {loadingSuggestions && suggestions.length === 0 ? (
        <div className="flow-page__token-suggestion flow-page__token-suggestion--loading">
          <DotLoader size="sm" label={null} />
          Searching
        </div>
      ) : null}
      {suggestions.map((suggestion, index) => (
        <button
          key={`${suggestion.label}-${index}`}
          type="button"
          role="option"
          aria-selected={highlightedIndex === index}
          className={`flow-page__token-suggestion${highlightedIndex === index ? " is-highlighted" : ""}`}
          onMouseEnter={() => onHighlight(index)}
          onMouseDown={(event) => {
            event.preventDefault();
            onSelect(suggestion);
          }}
        >
          <span className="flow-page__token-suggestion-main">
            <Search className="artist-icon-sm" />
            <span className="flow-page__token-suggestion-label">{suggestion.label}</span>
          </span>
          {suggestion.meta ? (
            <span className="flow-page__token-suggestion-meta">{suggestion.meta}</span>
          ) : null}
        </button>
      ))}
    </div>
  );
}

function TokenChipsDisplay({
  committed,
  pending,
  placeholder,
}: {
  committed: string[];
  pending: string;
  placeholder?: string;
}) {
  return (
    <div className="flow-page__token-input-chips">
      {committed.map((entry) => (
        <span
          key={`${placeholder}-${entry}`}
          className="flow-page__token-chip"
          style={{ backgroundColor: getTagColor(entry) }}
        >
          {entry}
        </span>
      ))}
      {committed.length === 0 ? (
        <span className="flow-page__token-placeholder">{placeholder}</span>
      ) : null}
      {pending ? <span className="flow-page__token-pending">{pending}</span> : null}
    </div>
  );
}

export function CommaTokenInput({
  value,
  placeholder,
  onChange,
  onCommit,
  fetchSuggestions,
  suggestionLabel = "suggestions",
}: {
  value?: string | null;
  placeholder?: string;
  onChange: (value: string) => void;
  onCommit?: (tags: string[]) => void;
  fetchSuggestions?: (query: string, existingEntries: string[]) => Promise<FocusSuggestion[]>;
  suggestionLabel?: string;
}) {
  const [isFocused, setIsFocused] = useState(false);
  const [suggestions, setSuggestions] = useState<FocusSuggestion[]>([]);
  const [loadingSuggestions, setLoadingSuggestions] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const inputRef = useRef<HTMLInputElement>(null);
  const { schedule: scheduleSuggest, cancel: cancelSuggest } = useDebouncedTask();
  const { committed, pending } = useMemo(
    () =>
      getCommaTokenInputState(value, {
        commitAll: !isFocused,
      }),
    [isFocused, value],
  );
  const rawValue = String(value ?? "");

  const commitNormalizedValue = useCallback(() => {
    const nextCommitted = getCommaTokenInputState(rawValue, {
      commitAll: true,
    }).committed;
    onChange(buildCommaTokenInputValue(nextCommitted, ""));
    return nextCommitted;
  }, [onChange, rawValue]);

  const startEditing = () => {
    if (isFocused) return;
    setIsFocused(true);
    commitNormalizedValue();
  };

  const closeSuggestions = useCallback(() => {
    setSuggestions([]);
    setLoadingSuggestions(false);
    setHighlightedIndex(-1);
  }, []);

  const selectSuggestion = useCallback(
    (suggestion: FocusSuggestion) => {
      const normalized = normalizeFocusSuggestion(suggestion);
      if (!normalized) return;
      const nextCommitted = [...committed, normalized.label];
      onChange(buildCommaTokenInputValue(nextCommitted, ""));
      closeSuggestions();
      window.setTimeout(() => inputRef.current?.focus(), 0);
    },
    [closeSuggestions, committed, onChange],
  );

  useEffect(() => {
    if (!isFocused) return;
    inputRef.current?.focus();
  }, [isFocused]);

  const query = pending.trim();
  const canSuggest = isFocused && typeof fetchSuggestions === "function" && query.length >= 2;
  const [prevCanSuggest, setPrevCanSuggest] = useState(canSuggest);
  if (prevCanSuggest !== canSuggest) {
    setPrevCanSuggest(canSuggest);
    if (!canSuggest) {
      setSuggestions([]);
      setLoadingSuggestions(false);
      setHighlightedIndex(-1);
    }
  }

  useEffect(() => {
    if (!canSuggest) {
      cancelSuggest();
      return;
    }

    scheduleSuggest(async (isCurrent: () => boolean) => {
      setLoadingSuggestions(true);
      try {
        const nextSuggestions = await fetchSuggestions(query, committed);
        if (!isCurrent()) return;
        setSuggestions(dedupeFocusSuggestions(nextSuggestions, committed));
        setHighlightedIndex(-1);
      } catch {
        if (isCurrent()) {
          setSuggestions([]);
          setHighlightedIndex(-1);
        }
      } finally {
        if (isCurrent()) {
          setLoadingSuggestions(false);
        }
      }
    }, FLOW_FOCUS_SUGGESTION_DEBOUNCE_MS);

    return cancelSuggest;
  }, [canSuggest, committed, fetchSuggestions, query, scheduleSuggest, cancelSuggest]);

  return (
    <div
      className={`flow-page__token-input${isFocused ? " is-focused" : ""}`}
      onClick={startEditing}
    >
      {isFocused ? (
        <input
          ref={inputRef}
          type="text"
          className="flow-page__token-input-field"
          placeholder={placeholder}
          value={rawValue}
          aria-label={suggestionLabel}
          aria-expanded={suggestions.length > 0 || loadingSuggestions}
          aria-haspopup="listbox"
          onFocus={() => setIsFocused(true)}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" && suggestions.length > 0) {
              event.preventDefault();
              setHighlightedIndex((index) => (index < suggestions.length - 1 ? index + 1 : 0));
              return;
            }
            if (event.key === "ArrowUp" && suggestions.length > 0) {
              event.preventDefault();
              setHighlightedIndex((index) => (index > 0 ? index - 1 : suggestions.length - 1));
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              if (suggestions.length > 0 || loadingSuggestions) event.stopPropagation();
              closeSuggestions();
              return;
            }
            if (event.key === "Enter") {
              event.preventDefault();
              if (highlightedIndex >= 0 && suggestions[highlightedIndex]) {
                selectSuggestion(suggestions[highlightedIndex]);
                return;
              }
              commitNormalizedValue();
              inputRef.current?.blur();
            }
          }}
          onBlur={() => {
            setIsFocused(false);
            closeSuggestions();
            onCommit?.(commitNormalizedValue());
          }}
        />
      ) : (
        <TokenChipsDisplay committed={committed} pending={pending} placeholder={placeholder} />
      )}
      <TokenSuggestionsDropdown
        isFocused={isFocused}
        loadingSuggestions={loadingSuggestions}
        suggestions={suggestions}
        suggestionLabel={suggestionLabel}
        highlightedIndex={highlightedIndex}
        onHighlight={setHighlightedIndex}
        onSelect={selectSuggestion}
      />
    </div>
  );
}
