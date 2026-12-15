import { useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { Check, Search } from "../../../components/icons";
import { DotLoader } from "../../../components/DotLoader";
import StatePanel from "../../../components/StatePanel";
import { useAuth } from "../../../contexts/AuthContext";
import { useDebouncedValue } from "../../../hooks/useDebouncedValue";
import { staticPlaylistsClient } from "../../../utils/api/clients/staticPlaylists.ts";
import {
  multipleValues,
  ruleMinimum,
  ruleMaximum,
  ruleValues,
  smartFields,
  smartValueLabel,
  type SmartField,
  type SmartRule,
  type SmartTextField,
} from "../../../../../lib/smartPlaylist.ts";
import { unitFor } from "./ruleDetails.ts";

type Props = { rule: SmartRule; update: (values: Partial<SmartRule>) => void };

type TextProps = Props & { field: SmartTextField };

function useValues(field: SmartTextField, role: SmartRule["role"], search: string) {
  const { user } = useAuth();
  return useInfiniteQuery({
    queryKey: ["smart-values", user?.id, field, role, search],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) =>
      parseResponse(
        staticPlaylistsClient["smart-playlists"].values.$get(
          {
            query: { field, role, q: search, offset: String(pageParam) },
          },
          { init: { signal } },
        ),
      ),
    getNextPageParam: (last, _, offset) => (last.more ? offset + last.values.length : undefined),
    gcTime: 0,
    retry: false,
  });
}

export function LibraryValues({ field, rule, update }: TextProps) {
  const { hasFeature } = useAuth();
  const name = smartFields[field][0];
  if (!hasFeature("smartPlaylistValues"))
    return (
      <input
        className="input"
        aria-label={name}
        placeholder={multipleValues(field) ? "Separate with commas" : name}
        value={rule.value}
        maxLength={180}
        onChange={(event) => update({ value: event.target.value })}
      />
    );

  return <SearchValues field={field} rule={rule} update={update} />;
}

const searchNames: Partial<Record<SmartTextField, string>> = {
  genre: "genres",
  artist: "artists",
  albumArtist: "album artists",
  album: "albums",
  title: "track titles",
  label: "record labels",
  country: "countries",
  format: "file formats",
  language: "languages",
  credits: "names",
  key: "musical keys",
  mood: "moods",
  version: "versions",
};

function SearchValues({ field, rule, update }: TextProps) {
  const [query, setQuery] = useState("");
  const input = query.trim();
  const search = useDebouncedValue(input, 200);
  const results = useValues(field, rule.role, search);
  const loading = search !== input || results.isLoading;
  const values = results.data?.pages.flatMap((page) => page.values) ?? [];
  const name = smartFields[field][0];
  const choose = (value: string) => {
    update({ value });
    setQuery("");
  };
  const prompt = "Search " + (searchNames[field] ?? name.toLowerCase());
  return (
    <>
      <label className="smart-search">
        <Search />
        <input
          type="search"
          aria-label={prompt}
          placeholder={prompt}
          maxLength={180}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
      <div className="smart-results" key={search}>
        {loading && <DotLoader label="Finding choices" />}
        {results.isError && (
          <StatePanel role="alert" title="Couldn’t load choices" onRetry={results.refetch} />
        )}
        {!loading && !results.isError && (
          <ValueOptions field={field} rule={rule} input={input} values={values} choose={choose} />
        )}
        {!loading && results.hasNextPage && (
          <button
            type="button"
            className="btn btn-ghost smart-add"
            disabled={results.isFetchingNextPage}
            onClick={() => results.fetchNextPage()}
          >
            Show more
          </button>
        )}
      </div>
    </>
  );
}

function ValueOptions({
  field,
  rule,
  input,
  values,
  choose,
}: {
  field: SmartTextField;
  rule: SmartRule;
  input: string;
  values: string[];
  choose: (value: string) => void;
}) {
  const multi = multipleValues(field);
  const selected = ruleValues(field, rule.value).filter(Boolean);
  const key = (value: string) =>
    field === "genre" ? value.toLowerCase().replace(/[\s_-]/g, "") : value.toLowerCase();
  const chosen = (value: string) => selected.some((item) => key(item) === key(value));
  const next = (value: string) => {
    if (chosen(value)) return selected.filter((item) => key(item) !== key(value)).join(", ");
    return multi ? [...selected, value].join(", ") : value;
  };
  const visible = input ? values : [...selected, ...values.filter((value) => !chosen(value))];
  const partial = ["contains", "excludes", "starts with"].includes(rule.op);
  const custom = input && !chosen(input) && (partial || !values.length) && !values.includes(input);
  return (
    <>
      {!visible.length && (
        <StatePanel title={input ? "No matches in your Library" : "No values in your Library"} />
      )}
      {custom && (
        <button
          type="button"
          className="smart-option"
          disabled={next(input).length > 180}
          onClick={() => choose(next(input))}
        >
          Use “{input}”
        </button>
      )}
      {visible.map((value) => (
        <button
          type="button"
          key={value}
          className="smart-option"
          aria-pressed={chosen(value)}
          disabled={next(value).length > 180}
          onClick={() => choose(next(value))}
        >
          {smartValueLabel(field, value)}
          {chosen(value) && <Check aria-hidden="true" />}
        </button>
      ))}
    </>
  );
}

const presets: Partial<Record<SmartField, number[]>> = {
  duration: [2, 3, 5, 10],
  plays: [0, 1, 5, 10, 25],
  artistPlays: [1, 10, 25, 100],
  playHour: [0, 6, 12, 18],
  rating: [1, 2, 3, 4, 5],
  bpm: [80, 100, 120, 140],
  loudness: [-20, -14, -10, -6],
  rate: [44.1, 48, 96, 192],
  depth: [16, 24, 32],
  bitrate: [128, 192, 256, 320],
  size: [5, 10, 25, 50],
  top: [3, 5, 10, 20],
  artistListeners: [1000, 10000, 100000],
  albumListeners: [1000, 10000, 100000],
  artistRating: [5, 7, 8, 9],
  albumRating: [5, 7, 8, 9],
  trackNumber: [1, 2, 3, 4],
  discNumber: [1, 2, 3, 4],
};

const decade = Math.floor(new Date().getFullYear() / 10) * 10;
function suggestedNumbers(field: SmartField) {
  const detail = smartFields[field][2];
  if (detail === "days") return [7, 30, 90, 365];
  if (detail === "year") return [decade - 30, decade - 20, decade - 10, decade];
  return presets[field] ?? [];
}

export function NumericValues({ rule, update }: Props) {
  const { field, op, value, to } = rule;
  const [name, , detail] = smartFields[field];
  const between = op === "between";
  const year = detail === "year";
  const choices = suggestedNumbers(field);
  const placeholder = year ? "Year" : "Custom";
  const bounds = { min: ruleMinimum[field] ?? 0, max: ruleMaximum[field], step: "any" };
  return (
    <>
      {(!between || year) && (
        <div className="smart-presets">
          {choices.map((n) => (
            <button
              type="button"
              key={n}
              className="btn btn-sm btn-ghost"
              aria-pressed={value === String(n) && (!between || to === String(n + 9))}
              onClick={() => update({ value: String(n), to: between ? String(n + 9) : undefined })}
            >
              {between ? n + "s" : n}
              {detail === "days" ? " days" : ""}
            </button>
          ))}
        </div>
      )}
      <div className="smart-values">
        <input
          className="input"
          type="number"
          {...bounds}
          aria-label={name}
          value={value}
          placeholder={between ? "From" : placeholder}
          onChange={(event) => update({ value: event.target.value })}
        />
        {between && (
          <>
            to
            <input
              className="input"
              type="number"
              {...bounds}
              aria-label={name + " upper bound"}
              value={to ?? ""}
              placeholder="To"
              onChange={(event) => update({ to: event.target.value })}
            />
          </>
        )}
        {unitFor(rule)}
      </div>
    </>
  );
}
