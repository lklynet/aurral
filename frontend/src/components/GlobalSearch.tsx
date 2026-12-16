import {
  useState,
  useEffect,
  useRef,
  useCallback,
  useMemo,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { parseResponse } from "hono/client";
import { useNavigate, useLocation } from "react-router";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { discoveryClient } from "../utils/api/clients/discovery.ts";
import {
  librarySearchQuery,
  unifiedSearchQuery,
  LIBRARY_SEARCH_LIMIT,
} from "../utils/api/endpoints/search.ts";
import {
  buildSearchSections,
  getSearchResultKey,
  getSearchResultLabel,
  navigateFromSearchResult,
  type SearchItem,
} from "../utils/searchNavigation";
import { addRecentSearch, clearRecentSearches, readRecentSearches } from "../utils/recentSearches";
import { SUGGEST_LIMIT, TAG_SUGGESTIONS_LIMIT, isEditableTarget } from "../utils/globalSearchUtils";
import { useDebouncedValue } from "../hooks/useDebouncedValue";
import { Clock, Search, ArrowRight, X } from "./icons";
import { DotLoader } from "./DotLoader";
import type { Suggestion } from "./SearchSuggestions";

type SuggestionList = typeof import("./SearchSuggestions").default;
const CATALOG_DELAY_MS = 165;
const SHORT_QUERY_DELAY_MS = 60;
type SuggestionRow = Suggestion | { query: string; key: string };

function uniqueTags(tags: string[]) {
  const seen = new Set<string>();
  return tags.filter((tag) => {
    const key = String(tag || "")
      .trim()
      .toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function useMusicSuggestions(text: string, settled: string, highlightedKey: string | null) {
  const shortQuery = useDebouncedValue(text.length === 2 ? text : "", SHORT_QUERY_DELAY_MS);
  const library = useQuery({
    ...librarySearchQuery(text, LIBRARY_SEARCH_LIMIT),
    enabled: text.length > 2 || Boolean(text && text === shortQuery),
    placeholderData: keepPreviousData,
    retry: false,
  });
  const catalog = useQuery({
    ...unifiedSearchQuery(text, SUGGEST_LIMIT),
    enabled: Boolean(text && text === settled),
    placeholderData: keepPreviousData,
    retry: false,
  });
  const ranked = useMemo(
    () =>
      text
        ? buildSearchSections<SearchItem>({
            query: text,
            library: library.data,
            catalog: catalog.data,
          }).ranked.filter((item) => item.type !== "label")
        : [],
    [text, library.data, catalog.data],
  );
  const items = useMemo(() => {
    const matches = ranked.map((item, index) => ({
      key: String(getSearchResultKey(item, index)),
      item,
    }));
    const shown = matches.slice(0, SUGGEST_LIMIT);
    const selected = matches.find((row) => row.key === highlightedKey);
    if (selected && !shown.includes(selected)) shown[SUGGEST_LIMIT - 1] = selected;
    return shown;
  }, [ranked, highlightedKey]);
  return {
    kind: "music" as const,
    rows: items,
    loading: catalog.isFetching,
    unavailable: catalog.isError || (catalog.isFetched && catalog.data?.status === "unavailable"),
    ready: items.length > 0 || catalog.isFetched,
  };
}

function useSuggestions(query: string, recent: string[], highlightedKey: string | null) {
  const tag = query.startsWith("#");
  const text = query.length >= 2 && !tag ? query : "";
  const tagText = tag ? query.slice(1).trim() : "";
  const settled = useDebouncedValue(query, CATALOG_DELAY_MS);
  const music = useMusicSuggestions(text, settled, highlightedKey);
  const tags = useQuery({
    queryKey: ["search", "tags", tagText, TAG_SUGGESTIONS_LIMIT],
    queryFn: ({ signal }) =>
      parseResponse(
        discoveryClient.tags.$get(
          { query: { q: tagText, limit: String(TAG_SUGGESTIONS_LIMIT) } },
          { init: { signal } },
        ),
      ),
    enabled: tagText.length >= 2 && query === settled,
    staleTime: 60000,
  });
  if (text) return music;
  if (tag)
    return {
      kind: "tags" as const,
      rows: uniqueTags(tags.data?.tags ?? []).map((name) => ({ key: name, query: "#" + name })),
      loading: tags.isFetching,
    };
  return {
    kind: "recent" as const,
    rows: recent.map((query) => ({ key: query, query })),
    loading: false,
  };
}

type Suggestions = ReturnType<typeof useSuggestions>;

function SuggestionPanel({
  SearchSuggestions,
  suggestions,
  query,
  highlightedKey,
  onSelect,
  onClear,
  rememberSearch,
}: {
  SearchSuggestions?: SuggestionList;
  suggestions: Suggestions;
  query: string;
  highlightedKey: string | null;
  onSelect: (row: SuggestionRow) => void;
  onClear: () => void;
  rememberSearch: (query: string) => void;
}) {
  if (suggestions.kind === "music") {
    if (!suggestions.ready || !SearchSuggestions) return null;
    return (
      <div
        className="global-search__suggestions global-search__matches"
        onClickCapture={(event) => {
          if (event.target instanceof Element && event.target.closest("a[href]"))
            rememberSearch(query);
        }}
      >
        <SearchSuggestions rows={suggestions.rows} query={query} highlightedKey={highlightedKey} />
        {suggestions.unavailable && (
          <div className="global-search__suggestion" role="status">
            Couldn’t load catalog results.
          </div>
        )}
        <button type="submit" className="global-search__suggestion global-search__all">
          <span>See all results for “{query}”</span>
          <ArrowRight aria-hidden="true" />
        </button>
      </div>
    );
  }
  if (!suggestions.rows.length) return null;
  const recent = suggestions.kind === "recent";
  return (
    <div className="global-search__suggestions global-search__suggestions--recent">
      {recent && (
        <div className="global-search__recent-header">
          <span className="global-search__recent-label">Recent searches</span>
          <button
            type="button"
            className="global-search__recent-clear"
            onMouseDown={(event) => event.preventDefault()}
            onClick={onClear}
          >
            Clear
          </button>
        </div>
      )}
      {suggestions.rows.map((row) => (
        <button
          key={row.key}
          type="button"
          onClick={() => onSelect(row)}
          className={`global-search__suggestion global-search__suggestion--recent${row.key === highlightedKey ? " is-highlighted" : ""}`}
        >
          {recent && <Clock className="global-search__recent-icon" aria-hidden="true" />}
          <span className="global-search__recent-query">{row.query}</span>
        </button>
      ))}
    </div>
  );
}

function activeSuggestionLabel(row: SuggestionRow | undefined) {
  if (!row) return "";
  return "query" in row ? row.query : getSearchResultLabel(row.item);
}

function queryFromRoute(pathname: string, search: string) {
  const params = new URLSearchParams(search);
  return pathname === "/search" && !params.has("type") ? (params.get("q") ?? "") : "";
}

function useResetOnRoute(routeKey: string, onReset: () => void) {
  const [prevRouteKey, setPrevRouteKey] = useState(routeKey);
  if (prevRouteKey !== routeKey) {
    setPrevRouteKey(routeKey);
    onReset();
  }
}

function GlobalSearch() {
  const [suggestionList, setSuggestionList] = useState<SuggestionList>();
  const loadSuggestions = async () => {
    if (suggestionList) return;
    const { default: List } = await import("./SearchSuggestions");
    setSuggestionList(() => List);
  };
  const [draft, setDraft] = useState<string | null>(null);
  const suggestionsOpen = draft !== null;
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null);
  const [recentSearches, setRecentSearches] = useState(() => readRecentSearches());
  const searchContainerRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const location = useLocation();
  const routeQuery = queryFromRoute(location.pathname, location.search);
  const searchQuery = draft ?? routeQuery;
  const trimmedQuery = searchQuery.trim();
  const suggestions = useSuggestions(
    suggestionsOpen ? trimmedQuery : "",
    recentSearches,
    highlightedKey,
  );
  const suggestionKeyboardRows = suggestions.rows;
  const suggestionIndex = suggestionKeyboardRows.findIndex((row) => row.key === highlightedKey);

  const rememberSearch = useCallback((rawQuery: string) => {
    const next = addRecentSearch(rawQuery);
    setRecentSearches(next);
  }, []);

  const closeAutocomplete = useCallback(() => {
    setDraft(null);
    setHighlightedKey(null);
  }, []);

  const routeKey = `${location.pathname}${location.search}`;
  useResetOnRoute(routeKey, closeAutocomplete);

  useEffect(() => {
    inputRef.current?.blur();
  }, [routeKey]);

  const cancelSearch = () => {
    closeAutocomplete();
    inputRef.current?.blur();
  };

  useEffect(() => {
    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
        return;
      }
      if (isEditableTarget(event.target) || document.querySelector("[aria-modal='true']")) return;
      event.preventDefault();
      inputRef.current?.focus();
      inputRef.current?.select();
    };

    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, []);

  useEffect(() => {
    const handleOutside = (event: Event) => {
      if (
        searchContainerRef.current &&
        event.target instanceof Element &&
        !event.composedPath().includes(searchContainerRef.current) &&
        !event.target.closest('[role="menu"], [role="dialog"]')
      ) {
        closeAutocomplete();
      }
    };
    document.addEventListener("click", handleOutside);
    document.addEventListener("focusin", handleOutside);
    return () => {
      document.removeEventListener("click", handleOutside);
      document.removeEventListener("focusin", handleOutside);
    };
  }, [closeAutocomplete]);

  const navigateToSearch = useCallback(
    (rawQuery: string) => {
      const trimmed = String(rawQuery || "").trim();
      if (!trimmed) return;
      inputRef.current?.blur();
      rememberSearch(trimmed);
      if (trimmed.startsWith("#")) {
        navigate(`/search?q=${encodeURIComponent(trimmed.slice(1))}&type=tag`);
      } else {
        navigate(`/search?q=${encodeURIComponent(trimmed)}`);
      }
      closeAutocomplete();
    },
    [navigate, closeAutocomplete, rememberSearch],
  );

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    navigateToSearch(searchQuery);
  };

  const handleSuggestionSelect = useCallback(
    (selection: SuggestionRow) => {
      if ("query" in selection) {
        navigateToSearch(selection.query);
        return;
      }
      const query = searchQuery.trim();
      inputRef.current?.blur();
      rememberSearch(query);
      navigateFromSearchResult(navigate, selection.item, { query });
      closeAutocomplete();
    },
    [navigate, navigateToSearch, rememberSearch, searchQuery, closeAutocomplete],
  );

  useEffect(() => {
    if (highlightedKey)
      searchContainerRef.current
        ?.querySelector(".is-highlighted")
        ?.scrollIntoView({ block: "nearest" });
  }, [highlightedKey, suggestionIndex]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      cancelSearch();
      return;
    }
    if (!suggestionsOpen || suggestionKeyboardRows.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const nextIndex =
        event.key === "ArrowDown"
          ? Math.min(suggestionIndex + 1, suggestionKeyboardRows.length - 1)
          : suggestionIndex - 1;
      setHighlightedKey(suggestionKeyboardRows[nextIndex]?.key ?? null);
      return;
    }
    if (event.key === "Enter") {
      const row = suggestionKeyboardRows[suggestionIndex];
      if (!row) return;
      event.preventDefault();
      handleSuggestionSelect(row);
    }
  };

  const emptySearchPlaceholder = suggestionsOpen ? (
    <span className="global-search__scope-label--full">Search music, artists, or #rock</span>
  ) : (
    <>
      <span className="global-search__scope-label--short">Search</span>
      <span className="global-search__scope-label--full">Type</span>
      <span className="global-search__key">/</span>
      <span className="global-search__scope-label--full">to search</span>
    </>
  );

  return (
    <form
      ref={searchContainerRef}
      role="search"
      onSubmit={handleSubmit}
      className={`global-search${suggestionsOpen ? " is-active" : ""}${routeQuery ? " has-query" : ""}`}
    >
      <div className="global-search__box global-search__box--unified">
        <div className="global-search__input-wrap global-search__input-wrap--unified">
          <Search className="global-search__icon" />
          <input
            ref={inputRef}
            type="text"
            value={searchQuery}
            onChange={(event) => {
              setDraft(event.target.value);
              setHighlightedKey(null);
            }}
            onPointerEnter={() => void loadSuggestions()}
            onFocus={() => {
              void loadSuggestions();
              setDraft(searchQuery);
              setHighlightedKey(null);
            }}
            onKeyDown={handleKeyDown}
            placeholder=""
            aria-label="Search music, artists, or tags"
            className="global-search__input"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="search"
          />
          {!searchQuery && (
            <div className="global-search__placeholder">{emptySearchPlaceholder}</div>
          )}
          {searchQuery && (
            <button
              aria-label="Clear search"
              className="global-search__clear"
              type="button"
              onClick={() => {
                inputRef.current?.focus();
                setDraft("");
                setHighlightedKey(null);
              }}
            >
              <X aria-hidden="true" />
            </button>
          )}
          {suggestions.loading && !suggestionKeyboardRows.length && (
            <div className="global-search__loader">
              <DotLoader size="md" label={null} />
            </div>
          )}
        </div>
      </div>

      {suggestionsOpen ? (
        <button type="button" className="global-search__cancel" onClick={cancelSearch}>
          Cancel
        </button>
      ) : null}

      <span className="sr-only" role="status">
        {activeSuggestionLabel(suggestionKeyboardRows[suggestionIndex])}
      </span>
      <div className="global-search__panel">
        {suggestionsOpen && (
          <SuggestionPanel
            SearchSuggestions={suggestionList}
            suggestions={suggestions}
            query={trimmedQuery}
            highlightedKey={highlightedKey}
            onSelect={handleSuggestionSelect}
            rememberSearch={rememberSearch}
            onClear={() => {
              setRecentSearches(clearRecentSearches());
              setHighlightedKey(null);
            }}
          />
        )}
      </div>
    </form>
  );
}

export default GlobalSearch;
