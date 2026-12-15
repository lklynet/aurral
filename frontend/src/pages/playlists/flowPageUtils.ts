import { parseFlowTimestamp } from "../../utils/playlistStats";
import { normalizeNameKey, reserveUniqueName } from "../../utils/staticPlaylists.ts";
import type { Flow } from "../../utils/playlistStats";
import {
  DEFAULT_FLOW_MIX,
  DEFAULT_FLOW_SIZE,
  FLOW_SOURCES,
  normalizePluginCounts,
  normalizeScheduleDays,
  normalizeScheduleTime,
  normalizeTextList,
  normalizeYearRange,
  splitEvenly,
  splitFlowTotal,
  sumPluginCounts,
  type FlowMix,
  type FlowSource,
} from "../../../../lib/flows.ts";

export interface FlowDraft {
  name?: string;
  counts: FlowMix;
  pluginCounts?: Record<string, number>;
  includeTags?: string;
  excludeTags?: string;
  includeRelatedArtists?: string;
  recentListening?: boolean;
  deepDive?: boolean;
  recordHistory?: boolean;
  autoDownload?: boolean;
  showInLibrary?: boolean;
  yearFrom?: string;
  yearTo?: string;
  scheduleDays?: number[];
  scheduleTime?: string;
}

const NO_TRACKS: FlowMix = {
  discover: 0,
  mix: 0,
  trending: 0,
  focus: 0,
  newReleases: 0,
  plugins: 0,
};

const NEW_FLOW_TEMPLATE = {
  name: "Discover",
  size: DEFAULT_FLOW_SIZE,
  mix: DEFAULT_FLOW_MIX,
};

export const getNextFlowName = (flows: Partial<Flow>[] | null | undefined, baseName = "Discover") =>
  reserveUniqueName(
    new Set(
      (Array.isArray(flows) ? flows : [])
        .map((flow) => normalizeNameKey(flow.name))
        .filter(Boolean),
    ),
    String(baseName || "").trim() || "Discover",
  );

const parseListInput = (value: string | null | undefined) =>
  String(value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

export const YEAR_INPUT_ERROR = "Use a 4-digit year";

const isYearInputValid = (value: unknown) => {
  const text = String(value ?? "").trim();
  if (!text) return true;
  const parsed = Number(text);
  return Number.isFinite(parsed) && Math.trunc(parsed) >= 1000 && Math.trunc(parsed) <= 9999;
};

export const draftYearsInvalid = (draft: FlowDraft) =>
  !isYearInputValid(draft.yearFrom) || !isYearInputValid(draft.yearTo);

const resolveFlowSize = (raw: unknown) => {
  const numeric = Number(raw || 0);
  return Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : DEFAULT_FLOW_SIZE;
};

const formatYearField = (year: number | null) => (year == null ? "" : String(year));

const flowFlagsFromSource = (flow: Partial<Flow> | null | undefined) => ({
  recentListening: flow?.recentListening === true,
  deepDive: flow?.deepDive === true,
  recordHistory: flow?.recordHistory !== false,
  autoDownload: flow?.autoDownload !== false,
  showInLibrary: flow?.showInLibrary === true,
});

const flowListsFromSource = (flow: Partial<Flow> | null | undefined) => ({
  includeTags: normalizeTextList(flow?.tags).join(", "),
  excludeTags: normalizeTextList(flow?.excludeTags).join(", "),
  includeRelatedArtists: normalizeTextList(flow?.relatedArtists).join(", "),
});

// Per-plugin rows own the plugin share. A legacy flow (aggregate weight
// only, no stored per-plugin data) migrates to an even split across the
// installed plugins, so the rows show what the runtime actually plays.
// Either way the aggregate slot is zeroed so flowDraftTotal cannot
// double-count the plugin share.
const pluginCountsForForm = (
  flow: Partial<Flow> | null | undefined,
  counts: FlowMix,
  pluginIds: string[],
) => {
  const stored = normalizePluginCounts(flow?.pluginCounts);
  if (Object.keys(stored).length > 0) {
    counts.plugins = 0;
    return stored;
  }
  if (pluginIds.length > 0 && counts.plugins > 0) {
    const even = splitEvenly(counts.plugins, pluginIds.length);
    const migrated: Record<string, number> = {};
    pluginIds.forEach((id, index) => {
      migrated[id] = even[index] ?? 0;
    });
    counts.plugins = 0;
    return migrated;
  }
  return {};
};

export const flowToForm = (flow: Partial<Flow> | null | undefined, pluginIds: string[] = []) => {
  const scheduleDays = normalizeScheduleDays(flow?.scheduleDays);
  const size = resolveFlowSize(flow?.size);
  const { yearFrom, yearTo } = normalizeYearRange(flow?.yearFrom, flow?.yearTo);
  const counts = splitFlowTotal(flow?.mix, size) ?? { ...NO_TRACKS };
  const pluginCounts = pluginCountsForForm(flow, counts, pluginIds);
  return {
    ...flowFlagsFromSource(flow),
    ...flowListsFromSource(flow),
    name: flow?.name || "",
    counts,
    pluginCounts,
    yearFrom: formatYearField(yearFrom),
    yearTo: formatYearField(yearTo),
    scheduleDays: scheduleDays.length > 0 ? scheduleDays : [new Date().getDay()],
    scheduleTime: normalizeScheduleTime(flow?.scheduleTime),
  };
};

export const flowDraftTotal = (draft: FlowDraft) =>
  FLOW_SOURCES.reduce((total, source) => total + draft.counts[source], 0) +
  sumPluginCounts(draft.pluginCounts);

export const FOCUS_NEEDS_SEEDS =
  "Artists and tags needs an artist, a tag under Filters, or recent listening.";

export const focusNeedsSeeds = (draft: FlowDraft) =>
  draft.counts.focus > 0 &&
  draft.recentListening !== true &&
  parseListInput(draft.includeTags).length === 0 &&
  parseListInput(draft.includeRelatedArtists).length === 0;

export const buildFlowFromForm = (draft: FlowDraft) => {
  const name = String(draft.name ?? "").trim();
  if (!name) {
    throw new Error("Give this flow a name.");
  }
  const size = flowDraftTotal(draft);
  if (size <= 0) {
    throw new Error("Add tracks from at least one source.");
  }
  const scheduleDays = normalizeScheduleDays(draft.scheduleDays);
  if (scheduleDays.length === 0) {
    throw new Error("Pick at least one day to refresh on.");
  }
  if (focusNeedsSeeds(draft)) {
    throw new Error(FOCUS_NEEDS_SEEDS);
  }
  if (draftYearsInvalid(draft)) {
    throw new Error(YEAR_INPUT_ERROR);
  }
  const { yearFrom, yearTo } = normalizeYearRange(draft.yearFrom, draft.yearTo);
  const pluginCounts = normalizePluginCounts(draft.pluginCounts);
  const pluginTotal = sumPluginCounts(pluginCounts);
  // The per-plugin rows own the plugin share; with none set, a legacy
  // aggregate (untouched rows) is preserved as-is.
  const mix = { ...draft.counts };
  if (pluginTotal > 0) mix.plugins = pluginTotal;
  return {
    name,
    size,
    mix,
    pluginCounts,
    tags: parseListInput(draft.includeTags),
    excludeTags: parseListInput(draft.excludeTags),
    relatedArtists: parseListInput(draft.includeRelatedArtists),
    recentListening: draft.recentListening === true,
    deepDive: draft.deepDive === true,
    recordHistory: draft.recordHistory !== false,
    yearFrom,
    yearTo,
    scheduleDays,
    scheduleTime: normalizeScheduleTime(draft.scheduleTime),
  };
};

const normalizeDraftForCompare = (draft: FlowDraft) => {
  const normalizeList = (value: string | null | undefined) =>
    parseListInput(value)
      .map((entry) => entry.toLowerCase())
      .sort((a, b) => a.localeCompare(b))
      .join(", ");
  const { yearFrom, yearTo } = normalizeYearRange(draft.yearFrom, draft.yearTo);
  return {
    name: String(draft.name ?? "").trim(),
    counts: FLOW_SOURCES.map((source) => draft.counts[source]),
    plugins: [
      draft.counts.plugins + sumPluginCounts(draft.pluginCounts),
      ...Object.entries(draft.pluginCounts ?? {})
        .filter(([, value]) => Number(value) > 0)
        .map(([id, value]) => `${id}=${Math.round(Number(value))}`)
        .sort(),
    ],
    includeTags: normalizeList(draft.includeTags),
    excludeTags: normalizeList(draft.excludeTags),
    includeRelatedArtists: normalizeList(draft.includeRelatedArtists),
    recentListening: draft.recentListening === true,
    deepDive: draft.deepDive === true,
    recordHistory: draft.recordHistory !== false,
    autoDownload: draft.autoDownload !== false,
    showInLibrary: draft.showInLibrary === true,
    yearFrom,
    yearTo,
    scheduleDays: normalizeScheduleDays(draft.scheduleDays),
    scheduleTime: normalizeScheduleTime(draft.scheduleTime),
  };
};

export const isFlowDirty = (
  flow: Partial<Flow> | null | undefined,
  draft: FlowDraft,
  pluginIds: string[] = [],
) => {
  const base = normalizeDraftForCompare(flowToForm(flow, pluginIds));
  const next = normalizeDraftForCompare(draft);
  return JSON.stringify(base) !== JSON.stringify(next);
};

export const newBlankFlow = (flows: Partial<Flow>[]) =>
  buildFlowFromForm(
    flowToForm({ ...NEW_FLOW_TEMPLATE, name: getNextFlowName(flows, NEW_FLOW_TEMPLATE.name) }),
  );

type FlowRecipe = {
  mix?: Partial<Record<FlowSource, unknown>> | null;
  relatedArtists?: unknown;
  recentListening?: boolean | null;
  tags?: unknown;
  excludeTags?: unknown;
  yearFrom?: unknown;
  yearTo?: unknown;
};

const listFormat = new Intl.ListFormat("en", { type: "conjunction" });

const SOURCE_ALONE: Record<Exclude<FlowSource, "focus">, string> = {
  discover: "Your recommendations",
  mix: "Artists in your Library",
  trending: "Trending this week",
  newReleases: "New releases you're missing",
  plugins: "Recommendations from your plugins",
};

const SOURCE_SHORT: Record<FlowSource, string> = {
  discover: "Recommendations",
  mix: "Library",
  trending: "Trending",
  focus: "Similar artists",
  newReleases: "New releases",
  plugins: "Plugins",
};

export const draftRecipe = (draft: FlowDraft): FlowRecipe => ({
  // The recipe line reads the aggregate: native counts plus per-plugin picks.
  mix: {
    ...draft.counts,
    plugins: draft.counts.plugins + sumPluginCounts(draft.pluginCounts),
  },
  relatedArtists: parseListInput(draft.includeRelatedArtists),
  recentListening: draft.recentListening,
  tags: parseListInput(draft.includeTags),
  excludeTags: parseListInput(draft.excludeTags),
  yearFrom: draft.yearFrom,
  yearTo: draft.yearTo,
});

function formatFlowSourcePart(sources: FlowSource[], seeds: string[]) {
  const [only, ...others] = sources;
  if (!only) return "";
  if (others.length > 0) {
    return listFormat.format(
      sources.map((source) =>
        source === "focus" && seeds.length === 0 ? "Your tags" : SOURCE_SHORT[source],
      ),
    );
  }
  if (only !== "focus") return SOURCE_ALONE[only];
  return seeds.length > 0 ? `Similar to ${listFormat.format(seeds)}` : "Your tags";
}

function formatFlowYearRange(yearFrom: number | null, yearTo: number | null) {
  if (yearFrom != null && yearTo != null) {
    return yearFrom === yearTo ? String(yearFrom) : `${yearFrom} to ${yearTo}`;
  }
  if (yearFrom != null) return `${yearFrom} and later`;
  if (yearTo != null) return `${yearTo} and earlier`;
  return "";
}

export function describeFlowRecipe(flow: FlowRecipe) {
  const sources = FLOW_SOURCES.filter((source) => Number(flow.mix?.[source] ?? 0) > 0);
  const seeds = [
    ...normalizeTextList(flow.relatedArtists),
    ...(flow.recentListening === true ? ["your recent listening"] : []),
  ];
  const sourcePart = formatFlowSourcePart(sources, seeds);
  const tags = normalizeTextList(flow.tags);
  const excluded = normalizeTextList(flow.excludeTags);
  const { yearFrom, yearTo } = normalizeYearRange(flow.yearFrom, flow.yearTo);
  const years = formatFlowYearRange(yearFrom, yearTo);
  return [
    sourcePart,
    tags.join(", "),
    excluded.length > 0 ? `not ${excluded.join(", ")}` : "",
    years,
  ]
    .filter(Boolean)
    .join(" · ");
}

const weekdayName = (day: number, weekday: "long" | "short" = "long") =>
  new Date(2024, 0, 7 + day).toLocaleDateString("en-US", { weekday });

const formatHour = (scheduleTime: unknown) => {
  const hour = Number(normalizeScheduleTime(scheduleTime).split(":")[0]);
  return `${hour % 12 || 12} ${hour >= 12 ? "PM" : "AM"}`;
};

function describeScheduleDays(days: number[]) {
  const key = days.join("");
  if (key === "0123456") return "Every day";
  if (key === "12345") return "Weekdays";
  if (key === "06") return "Weekends";
  if (days.length === 1) return `${weekdayName(days[0] ?? 0)}s`;
  return days.map((day) => weekdayName(day, "short")).join(", ");
}

export function formatFlowSchedule(scheduleDays: unknown, scheduleTime: unknown) {
  const days = normalizeScheduleDays(scheduleDays);
  if (days.length === 0) return null;
  return `${describeScheduleDays(days)} at ${formatHour(scheduleTime)}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const calendarDaysBetween = (from: number, to: number) =>
  Math.round((new Date(to).setHours(0, 0, 0, 0) - new Date(from).setHours(0, 0, 0, 0)) / DAY_MS);

export function formatFlowFreshness(lastRunAt: number | null | undefined, now = Date.now()) {
  const timestamp = parseFlowTimestamp(lastRunAt);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  const days = calendarDaysBetween(timestamp, now);
  if (days <= 0) return "Refreshed today";
  if (days === 1) return "Refreshed yesterday";
  const date = new Date(timestamp);
  if (days < 7) return `Refreshed ${weekdayName(date.getDay())}`;
  return `Refreshed ${date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() !== new Date(now).getFullYear() && { year: "numeric" }),
  })}`;
}

function describeRefreshDay(today: Date, offset: number) {
  if (offset === 0) return "today";
  if (offset === 1) return "tomorrow";
  return weekdayName((today.getDay() + offset) % 7);
}

export function formatNextRefresh(scheduleDays: unknown, scheduleTime: unknown, now = Date.now()) {
  const days = normalizeScheduleDays(scheduleDays);
  if (days.length === 0) return null;
  const hour = Number(normalizeScheduleTime(scheduleTime).split(":")[0]);
  const today = new Date(now);
  const offset =
    [0, 1, 2, 3, 4, 5, 6, 7].find((ahead) => {
      if (!days.includes((today.getDay() + ahead) % 7)) return false;
      return ahead > 0 || today.getHours() < hour;
    }) ?? 7;
  return `Next refresh ${describeRefreshDay(today, offset)} at ${formatHour(scheduleTime)}`;
}
