import { useMemo, useState } from "react";
import type { InferResponseType } from "hono/client";
import { ExternalLink, Search, X } from "../../components/icons";
import { DotLoader } from "../../components/DotLoader.tsx";
import { Select } from "../../components/Select.tsx";
import Tooltip from "../../components/Tooltip";
import TooltipButton from "../../components/TooltipButton";
import { playbackAction } from "../../components/playbackAction";
import { useTrackPlayback } from "../../hooks/useTrackPlayback";
import { normalizeQueueTrack } from "../../utils/audioQueue";
import { playlistJobsClient } from "../../utils/api/clients/playlistJobs.ts";
import { getManualSearchPreviewUrl } from "../../utils/api/playlistUrls.ts";

const jobRoutes = playlistJobsClient.jobs[":jobId"];
const manualSearch = jobRoutes["manual-search"];

export type ManualSearchResponse = InferResponseType<typeof manualSearch.$post, 200>;
export type ManualClient = InferResponseType<
  typeof manualSearch.sources.$get,
  200
>["sources"][number];
export type ManualSearchResult = ManualSearchResponse["results"][number];

type SortMode = "best" | "quality" | "duration" | "seeders" | "speed" | "size";

const YOUTUBE_LINK_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"]);
const DEEZER_LINK_HOSTS = new Set(["deezer.com", "www.deezer.com", "m.deezer.com"]);

function externalLinkLabel(url: string) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === "music.youtube.com") return "Open on YouTube Music";
    if (YOUTUBE_LINK_HOSTS.has(host)) return "Open on YouTube";
    if (DEEZER_LINK_HOSTS.has(host)) return "Open on Deezer";
  } catch {
    return "Open source";
  }
  return "Open source";
}

function ResultPreviewButton({
  jobId,
  sessionId,
  result,
  fallbackArtist,
}: {
  jobId: string;
  sessionId: string;
  result: ManualSearchResult;
  fallbackArtist: string;
}) {
  const { playback } = useTrackPlayback();
  const control = playback(
    normalizeQueueTrack({
      id: `manual-result:${sessionId}:${result.id}`,
      src: getManualSearchPreviewUrl(jobId, sessionId, result.id),
      title: result.title,
      artist: result.subtitle || fallbackArtist || "Artist",
      album: "",
      isPreview: true,
    }),
  );
  if (!control.onPlay) return null;
  const { Icon, label } = playbackAction(control);
  return (
    <TooltipButton
      label={label}
      className="btn btn-ghost btn-icon manual-search-result__icon-btn"
      onClick={control.onPlay}
      aria-pressed={control.playing}
    >
      {control.loading ? <DotLoader size="sm" label={null} /> : <Icon aria-hidden="true" />}
    </TooltipButton>
  );
}

function buildSortOptions(
  results: ManualSearchResult[],
  expectedDurationMs: number | null,
): { value: SortMode; label: string }[] {
  const options: { value: SortMode; label: string }[] = [{ value: "best", label: "Best match" }];
  const qualityRanks = new Set(
    results.map((entry) => entry.qualityRank).filter((rank) => rank > 0),
  );
  if (qualityRanks.size > 1) options.push({ value: "quality", label: "Highest quality" });
  if (expectedDurationMs && results.some((entry) => entry.durationMs != null)) {
    options.push({ value: "duration", label: "Closest length" });
  }
  if (results.some((entry) => entry.seeders != null)) {
    options.push({ value: "seeders", label: "Most seeders" });
  }
  if (results.some((entry) => entry.speedBytes != null || entry.freeSlot != null)) {
    options.push({ value: "speed", label: "Fastest peer" });
  }
  if (results.some((entry) => entry.sizeBytes != null)) {
    options.push({ value: "size", label: "Largest size" });
  }
  return options;
}

function compareByDuration(
  left: ManualSearchResult,
  right: ManualSearchResult,
  expectedDurationMs: number | null,
) {
  if (!expectedDurationMs) return 0;
  const leftDiff =
    left.durationMs != null ? Math.abs(left.durationMs - expectedDurationMs) : Infinity;
  const rightDiff =
    right.durationMs != null ? Math.abs(right.durationMs - expectedDurationMs) : Infinity;
  return leftDiff - rightDiff;
}

function compareBySpeed(left: ManualSearchResult, right: ManualSearchResult) {
  const slotDiff = Number(right.freeSlot === true) - Number(left.freeSlot === true);
  return slotDiff !== 0 ? slotDiff : (right.speedBytes ?? 0) - (left.speedBytes ?? 0);
}

function sortResults(
  results: ManualSearchResult[],
  sortBy: SortMode,
  expectedDurationMs: number | null,
) {
  if (sortBy === "best") return results;
  const comparators: Record<
    Exclude<SortMode, "best">,
    (left: ManualSearchResult, right: ManualSearchResult) => number
  > = {
    quality: (left, right) => right.qualityRank - left.qualityRank,
    duration: (left, right) => compareByDuration(left, right, expectedDurationMs),
    seeders: (left, right) => (right.seeders ?? -1) - (left.seeders ?? -1),
    speed: compareBySpeed,
    size: (left, right) => (right.sizeBytes ?? 0) - (left.sizeBytes ?? 0),
  };
  return results.slice().sort(comparators[sortBy]);
}

function filterResults(results: ManualSearchResult[], filterText: string) {
  const terms = filterText.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return results;
  return results.filter((entry) => {
    const haystack = [entry.title, entry.subtitle, ...entry.details, entry.format, entry.indexer]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

function formatResultCountLabel(
  visibleCount: number,
  loadedCount: number,
  totalFound: number,
  isFiltered: boolean,
) {
  const plural = loadedCount === 1 ? "" : "s";
  if (isFiltered) return `${visibleCount} of ${loadedCount} result${plural}`;
  if (totalFound > loadedCount) return `Showing top ${loadedCount} of ${totalFound} results`;
  return `${loadedCount} result${plural}`;
}

function ManualClientsStatus({
  loadingSources,
  error,
  sourcesCount,
  hasSearch,
  resultsCount,
  albumFillCount,
}: {
  loadingSources: boolean;
  error: string;
  sourcesCount: number;
  hasSearch: boolean;
  resultsCount: number;
  albumFillCount: number;
}) {
  return (
    <>
      {albumFillCount > 0 ? (
        <p className="manual-search-modal__hint">
          Picking an album release here also fills {albumFillCount} other missing track
          {albumFillCount === 1 ? "" : "s"} on this album.
        </p>
      ) : null}
      {loadingSources ? (
        <div className="manual-search-modal__loading">
          <DotLoader size="lg" label="Loading clients" />
        </div>
      ) : null}
      {!loadingSources && !error && sourcesCount === 0 ? (
        <p className="manual-search-modal__empty">
          Set up a download client in Settings → Downloads.
        </p>
      ) : null}
      {error ? (
        <p className="artist-error-text" role="alert">
          {error}
        </p>
      ) : null}
      {hasSearch && resultsCount === 0 ? (
        <p className="manual-search-modal__empty">
          No results from this client. Try fewer words, a different spelling, or another client.
        </p>
      ) : null}
    </>
  );
}

function ResultRow({
  jobId,
  sessionId,
  result,
  selected,
  expectedDurationMs,
  fallbackArtist,
  onSelect,
}: {
  jobId: string;
  sessionId: string;
  result: ManualSearchResult;
  selected: boolean;
  expectedDurationMs: number | null;
  fallbackArtist: string;
  onSelect: () => void;
}) {
  const closeDuration =
    expectedDurationMs != null &&
    result.durationMs != null &&
    Math.abs(result.durationMs - expectedDurationMs) <= 4000;
  const hasActions = Boolean(result.previewable || result.externalUrl);

  return (
    <div className={`manual-search-result${selected ? " is-selected" : ""}`}>
      <label className="manual-search-result__pick">
        <input
          type="radio"
          name="manual-search-result"
          value={result.id}
          checked={selected}
          onChange={onSelect}
        />
        <span className="manual-search-result__content">
          <strong>{result.title}</strong>
          {result.subtitle ? <span>{result.subtitle}</span> : null}
          {result.details.length ? (
            <small>
              {result.details.join(" · ")}
              {closeDuration ? (
                <span className="manual-search-result__match"> · Length match</span>
              ) : null}
            </small>
          ) : null}
        </span>
      </label>
      {hasActions ? (
        <div className="manual-search-result__actions">
          {result.previewable ? (
            <ResultPreviewButton
              jobId={jobId}
              sessionId={sessionId}
              result={result}
              fallbackArtist={fallbackArtist}
            />
          ) : null}
          {result.externalUrl ? (
            <Tooltip content={externalLinkLabel(result.externalUrl)}>
              <a
                href={result.externalUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-ghost btn-icon manual-search-result__icon-btn"
                aria-label={externalLinkLabel(result.externalUrl)}
              >
                <ExternalLink aria-hidden="true" />
              </a>
            </Tooltip>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ManualClientsControls({
  sourceId,
  sources,
  clientInput,
  input,
  searching,
  busy,
  onSelectSourceId,
  onChangeInput,
  onRunSearch,
}: {
  sourceId: string;
  sources: ManualClient[];
  clientInput: ManualClient["input"];
  input: string;
  searching: boolean;
  busy: boolean;
  onSelectSourceId: (id: string) => void;
  onChangeInput: (value: string) => void;
  onRunSearch: () => void;
}) {
  const searchButton = (
    <button
      type="submit"
      className="btn btn-secondary btn-sm manual-search-modal__action"
      disabled={!sourceId || busy}
    >
      {searching ? (
        <DotLoader size="sm" label={null} />
      ) : (
        <Search className="artist-icon-sm" aria-hidden="true" />
      )}
      Search
    </button>
  );
  const sourceSelect = (
    <Select
      id="manual-search-source"
      className="input input--tall"
      value={sourceId}
      onChange={onSelectSourceId}
      disabled={busy}
      options={sources.map((entry) => ({ value: entry.id, label: entry.label }))}
    />
  );

  return (
    <form
      className="manual-search-modal__controls"
      onSubmit={(event) => {
        event.preventDefault();
        onRunSearch();
      }}
    >
      <label className="artist-field-label" htmlFor="manual-search-source">
        Download client
      </label>
      {clientInput ? (
        <>
          {sourceSelect}
          <label className="artist-field-label" htmlFor="manual-search-input">
            {clientInput.label}
          </label>
          <div className="manual-search-modal__source-row">
            <div className="manual-search-modal__input-wrap">
              <input
                id="manual-search-input"
                type="text"
                className="input input--tall"
                value={input}
                onChange={(event) => onChangeInput(event.target.value)}
                placeholder={clientInput.placeholder}
                maxLength={2000}
                disabled={busy}
              />
              {input && !busy ? (
                <TooltipButton
                  label="Clear query"
                  className="btn btn-ghost btn-icon manual-search-modal__clear"
                  onClick={() => onChangeInput("")}
                >
                  <X aria-hidden="true" />
                </TooltipButton>
              ) : null}
            </div>
            {searchButton}
          </div>
        </>
      ) : (
        <div className="manual-search-modal__source-row">
          {sourceSelect}
          {searchButton}
        </div>
      )}
    </form>
  );
}

function ManualResultsToolbar({
  filterText,
  sortOptions,
  activeSort,
  onChangeFilter,
  onChangeSort,
}: {
  filterText: string;
  sortOptions: { value: SortMode; label: string }[];
  activeSort: SortMode;
  onChangeFilter: (value: string) => void;
  onChangeSort: (value: SortMode) => void;
}) {
  return (
    <div className="manual-search-results__toolbar">
      <label className="manual-search-results__filter">
        <Search aria-hidden="true" />
        <input
          type="search"
          value={filterText}
          onChange={(event) => onChangeFilter(event.target.value)}
          placeholder="Filter results"
          aria-label="Filter search results"
          onKeyDown={(event) => {
            if (event.key === "Escape" && filterText) {
              event.preventDefault();
              event.stopPropagation();
              onChangeFilter("");
            }
          }}
        />
        {filterText ? (
          <TooltipButton
            label="Clear filter"
            className="btn btn-ghost btn-icon"
            onClick={() => onChangeFilter("")}
          >
            <X aria-hidden="true" />
          </TooltipButton>
        ) : null}
      </label>
      {sortOptions.length > 1 ? (
        <Select
          aria-label="Sort results"
          className="input manual-search-results__sort"
          value={activeSort}
          onChange={onChangeSort}
          options={sortOptions}
        />
      ) : null}
    </div>
  );
}

function ManualResultsSection({
  jobId,
  sessionId,
  fallbackArtist,
  expectedDurationMs,
  results,
  totalFound,
  selectedId,
  onSelectResult,
}: {
  jobId: string;
  sessionId: string;
  fallbackArtist: string;
  expectedDurationMs: number | null;
  results: ManualSearchResult[];
  totalFound: number;
  selectedId: string;
  onSelectResult: (id: string) => void;
}) {
  const [filterText, setFilterText] = useState("");
  const [sortBy, setSortBy] = useState<SortMode>("best");
  const [prevSessionId, setPrevSessionId] = useState(sessionId);
  if (prevSessionId !== sessionId) {
    setPrevSessionId(sessionId);
    setFilterText("");
    setSortBy("best");
  }

  const sortOptions = useMemo(
    () => buildSortOptions(results, expectedDurationMs),
    [results, expectedDurationMs],
  );
  const activeSort: SortMode = sortOptions.some((opt) => opt.value === sortBy) ? sortBy : "best";
  const visibleResults = useMemo(
    () => sortResults(filterResults(results, filterText), activeSort, expectedDurationMs),
    [results, filterText, activeSort, expectedDurationMs],
  );
  const countLabel = formatResultCountLabel(
    visibleResults.length,
    results.length,
    totalFound,
    Boolean(filterText.trim()),
  );

  return (
    <fieldset className="manual-search-results">
      <div className="manual-search-results__header">
        <legend>{countLabel}</legend>
        {results.length > 1 ? (
          <ManualResultsToolbar
            filterText={filterText}
            sortOptions={sortOptions}
            activeSort={activeSort}
            onChangeFilter={setFilterText}
            onChangeSort={setSortBy}
          />
        ) : null}
      </div>
      {visibleResults.length === 0 ? (
        <p className="manual-search-modal__empty">No results match that filter.</p>
      ) : (
        <div className="manual-search-results__list">
          {visibleResults.map((result) => (
            <ResultRow
              key={result.id}
              jobId={jobId}
              sessionId={sessionId}
              result={result}
              selected={selectedId === result.id}
              expectedDurationMs={expectedDurationMs}
              fallbackArtist={fallbackArtist}
              onSelect={() => onSelectResult(result.id)}
            />
          ))}
        </div>
      )}
    </fieldset>
  );
}

export function ManualSearchClientsPanel({
  jobId,
  fallbackArtist,
  expectedDurationMs,
  albumMissingCount,
  sourceId,
  sources,
  input,
  loadingSources,
  searching,
  busy,
  error,
  search,
  selectedId,
  onSelectSourceId,
  onChangeInput,
  onRunSearch,
  onSelectResult,
}: {
  jobId: string;
  fallbackArtist: string;
  expectedDurationMs: number | null;
  albumMissingCount: number;
  sourceId: string;
  sources: ManualClient[];
  input: string;
  loadingSources: boolean;
  searching: boolean;
  busy: boolean;
  error: string;
  search: ManualSearchResponse | null;
  selectedId: string;
  onSelectSourceId: (id: string) => void;
  onChangeInput: (value: string) => void;
  onRunSearch: () => void;
  onSelectResult: (id: string) => void;
}) {
  const results = useMemo(() => search?.results ?? [], [search]);
  const activeClient = sources.find((entry) => entry.id === sourceId);

  return (
    <>
      <ManualClientsControls
        sourceId={sourceId}
        sources={sources}
        clientInput={activeClient?.input ?? null}
        input={input}
        searching={searching}
        busy={busy}
        onSelectSourceId={onSelectSourceId}
        onChangeInput={onChangeInput}
        onRunSearch={onRunSearch}
      />
      <ManualClientsStatus
        loadingSources={loadingSources}
        error={error}
        sourcesCount={sources.length}
        hasSearch={Boolean(search)}
        resultsCount={results.length}
        albumFillCount={activeClient?.kind === "album" ? albumMissingCount : 0}
      />
      {results.length > 0 && search ? (
        <ManualResultsSection
          jobId={jobId}
          sessionId={search.sessionId}
          fallbackArtist={fallbackArtist}
          expectedDurationMs={expectedDurationMs}
          results={results}
          totalFound={search.totalFound}
          selectedId={selectedId}
          onSelectResult={onSelectResult}
        />
      ) : null}
    </>
  );
}
