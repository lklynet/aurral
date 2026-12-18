import type { toNormalizedArtistAlbum } from "./providers/metadataMappers.ts";
import {
  getArtistByMbid,
  getCachedArtistByMbid,
  listArtistAlbums,
} from "./providers/metadataProvider.ts";

const RELEASE_TYPES = ["album", "ep", "single"];
const EXTRA_RELEASE_TYPES = [
  "live",
  "compilation",
  "soundtrack",
  "remix",
  "demo",
  "dj-mix",
  "mixtape/street",
];
const CATALOG_SCOPES = new Set(["none", "all", "since", "latest"]);
const EDITIONS = new Set(["standard", "expanded"]);
const MAX_LATEST_RELEASES = 10;
const MAX_TOP_TRACKS = 50;

type ReleaseClassification = Pick<
  ReturnType<typeof toNormalizedArtistAlbum>,
  "type" | "typeKnown" | "secondaryTypes" | "releaseStatuses"
>;
type MonitoredRelease = ReleaseClassification & { id: string; firstReleaseDate: string | null };

export type MonitorRules = {
  catalog: "none" | "all" | "since" | "latest";
  sinceYear: number | null;
  latestCount: number;
  newReleases: boolean;
  types: readonly string[];
  extraTypes: readonly string[];
  edition: "standard" | "expanded";
  topTracks: number;
};

type StoredArtistMonitoring = {
  default?: unknown;
  rules?: unknown;
  catalogAt?: unknown;
  newSince?: unknown;
};

export const FACTORY_MONITOR_RULES: MonitorRules = Object.freeze({
  catalog: "all",
  sinceYear: null,
  latestCount: 1,
  newReleases: true,
  types: Object.freeze(["album", "ep"]),
  extraTypes: Object.freeze([]),
  edition: "standard",
  topTracks: 0,
});

export const AURRAL_ALBUM_CONDITION = `management.entity_kind = 'album'`;

export const monitoredTrackCondition = (linkAlias: string) => `${linkAlias}.monitored = 1`;

export const monitoredTrackAnywhereCondition = (trackAlias: string) => `EXISTS (
  SELECT 1 FROM library_album_tracks AS monitored_link
  WHERE monitored_link.track_id = ${trackAlias}.id AND monitored_link.monitored = 1
)`;

export const monitoredMediaCondition = (mediaAlias: string) => `EXISTS (
  SELECT 1 FROM library_album_tracks AS monitored_link
  WHERE monitored_link.track_id = ${mediaAlias}.track_id
    AND (${mediaAlias}.album_id = monitored_link.album_id OR ${mediaAlias}.album_id IS NULL)
    AND monitored_link.monitored = 1
)`;

type InvalidRulesMessage =
  | "Monitoring rules must be an object"
  | "Choose None, Everything, Since a year, or Latest for the back catalogue"
  | `Choose a year between 1900 and ${number}`
  | `Latest must be between 1 and ${number} releases`
  | "New releases must be on or off"
  | "Choose at least one of Album, EP, or Single"
  | "Unknown release type"
  | "Choose Standard or Expanded for the edition"
  | `Top tracks must be between 0 and ${number}`
  | "Choose a back catalogue, new releases, or top tracks to monitor";

type MonitorRulesError = {
  error: InvalidRulesMessage;
  statusCode: number;
  code: "invalid_monitor_rules";
};

export type MonitorRulesResult = { rules: MonitorRules } | MonitorRulesError;

const invalidRules = (message: InvalidRulesMessage): MonitorRulesError => ({
  error: message,
  statusCode: 400,
  code: "invalid_monitor_rules",
});

const lower = (value: unknown) =>
  String(value ?? "")
    .trim()
    .toLowerCase();

const isWholeNumber = (value: number, min: number, max: number) =>
  Number.isInteger(value) && value >= min && value <= max;

const pickTypes = (value: unknown, allowed: readonly string[]) =>
  Array.isArray(value) && value.every((entry) => allowed.includes(lower(entry)))
    ? allowed.filter((type) => value.some((entry) => lower(entry) === type))
    : null;

function validateCatalogSettings(
  input: MonitorRules,
):
  | { catalog: MonitorRules["catalog"]; sinceYear: number | null; latestCount: number }
  | MonitorRulesError {
  if (!CATALOG_SCOPES.has(input.catalog)) {
    return invalidRules("Choose None, Everything, Since a year, or Latest for the back catalogue");
  }
  const lastYear = new Date().getUTCFullYear() + 1;
  let sinceYear: number | null = null;
  if (input.catalog === "since") {
    const parsedYear = Number(input.sinceYear);
    if (!isWholeNumber(parsedYear, 1900, lastYear)) {
      return invalidRules(`Choose a year between 1900 and ${lastYear}`);
    }
    sinceYear = parsedYear;
  }
  const latestCount = Number(input.latestCount);
  if (!isWholeNumber(latestCount, 1, MAX_LATEST_RELEASES)) {
    return invalidRules(`Latest must be between 1 and ${MAX_LATEST_RELEASES} releases`);
  }
  return { catalog: input.catalog, sinceYear, latestCount };
}

function validateReleaseTypesAndEdition(input: MonitorRules):
  | {
      types: readonly string[];
      extraTypes: readonly string[];
      edition: MonitorRules["edition"];
      topTracks: number;
    }
  | MonitorRulesError {
  const types = pickTypes(input.types, RELEASE_TYPES);
  if (!types?.length) return invalidRules("Choose at least one of Album, EP, or Single");
  const extraTypes = pickTypes(input.extraTypes, EXTRA_RELEASE_TYPES);
  if (!extraTypes) return invalidRules("Unknown release type");
  if (!EDITIONS.has(input.edition)) {
    return invalidRules("Choose Standard or Expanded for the edition");
  }
  const topTracks = Number(input.topTracks);
  if (!isWholeNumber(topTracks, 0, MAX_TOP_TRACKS)) {
    return invalidRules(`Top tracks must be between 0 and ${MAX_TOP_TRACKS}`);
  }
  return { types, extraTypes, edition: input.edition, topTracks };
}

export function normalizeMonitorRules(value: unknown): MonitorRulesResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return invalidRules("Monitoring rules must be an object");
  }
  const input = { ...FACTORY_MONITOR_RULES, ...value };
  const catalogSettings = validateCatalogSettings(input);
  if ("error" in catalogSettings) return catalogSettings;
  if (typeof input.newReleases !== "boolean") return invalidRules("New releases must be on or off");
  const releaseSettings = validateReleaseTypesAndEdition(input);
  if ("error" in releaseSettings) return releaseSettings;
  if (catalogSettings.catalog === "none" && !input.newReleases && releaseSettings.topTracks === 0) {
    return invalidRules("Choose a back catalogue, new releases, or top tracks to monitor");
  }
  return {
    rules: {
      ...catalogSettings,
      newReleases: input.newReleases,
      ...releaseSettings,
    },
  };
}

export const storedRules = (value: unknown): MonitorRules => {
  const normalized = normalizeMonitorRules(value);
  return "rules" in normalized ? normalized.rules : { ...FACTORY_MONITOR_RULES };
};

const sameRules = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

export function releaseMatchesRules(release: ReleaseClassification, rules: MonitorRules) {
  return (
    release.typeKnown &&
    release.releaseStatuses.includes("Official") &&
    rules.types.includes(lower(release.type)) &&
    release.secondaryTypes.every((type) => rules.extraTypes.includes(lower(type)))
  );
}

export const isStudioAlbum = (release: MonitoredRelease) =>
  lower(release.type) === "album" && release.secondaryTypes.length === 0;

const releaseDate = (release: MonitoredRelease) => String(release.firstReleaseDate || "").trim();

const isoDay = (timestamp: number) => new Date(Number(timestamp) || 0).toISOString().slice(0, 10);

// The back catalogue is what was out when the rules were saved, so "Latest 3"
// stays three releases. New releases are those dated after monitoring of new
// releases began.
export function selectMonitoredReleases<Release extends MonitoredRelease>(
  releases: Release[],
  rules: MonitorRules,
  { catalogAt, newSince }: { catalogAt: number; newSince: number },
) {
  const matching = releases.filter((release) => releaseMatchesRules(release, rules));
  const dated = matching
    .filter(releaseDate)
    .sort((left, right) => releaseDate(left).localeCompare(releaseDate(right)));
  const catalogDay = isoDay(catalogAt);
  const released = dated.filter((release) => releaseDate(release) <= catalogDay);
  const catalog = {
    all: () => [...released, ...matching.filter((release) => !releaseDate(release))],
    since: () => {
      const sinceYear = rules.sinceYear;
      return sinceYear == null
        ? []
        : released.filter((release) => Number(releaseDate(release).slice(0, 4)) >= sinceYear);
    },
    latest: () => released.slice(-rules.latestCount),
    none: () => [],
  }[rules.catalog]();
  const newDay = isoDay(newSince);
  const fresh = rules.newReleases ? dated.filter((release) => releaseDate(release) > newDay) : [];
  const selected = new Map([...catalog, ...fresh].map((release) => [release.id, release] as const));
  return [...selected.values()].sort(
    (left, right) =>
      Number(isStudioAlbum(right)) - Number(isStudioAlbum(left)) ||
      (releaseDate(left) || "9999").localeCompare(releaseDate(right) || "9999"),
  );
}

type MonitoringDefaults = {
  rules: MonitorRules;
  updatedAt: number;
  newReleasesSince: number;
};

export const DEFAULT_MONITORING: MonitoringDefaults = Object.freeze({
  rules: FACTORY_MONITOR_RULES,
  updatedAt: 0,
  newReleasesSince: 0,
});

// An artist that uses the default follows later changes to it from the
// moment of each change, the same as if its own rules had been saved then.
export function resolveArtistMonitoring(
  stored: StoredArtistMonitoring | null | undefined,
  defaults: MonitoringDefaults = DEFAULT_MONITORING,
) {
  if (!stored || typeof stored !== "object") return null;
  const catalogAt = Number(stored.catalogAt) || 0;
  const newSince = Number(stored.newSince) || 0;
  if (stored.default === true) {
    return {
      useDefault: true,
      rules: defaults.rules,
      catalogAt: Math.max(catalogAt, Number(defaults.updatedAt) || 0),
      newSince: Math.max(newSince, Number(defaults.newReleasesSince) || 0),
    };
  }
  return { useDefault: false, rules: storedRules(stored.rules), catalogAt, newSince };
}

type ResolvedArtistMonitoring = NonNullable<ReturnType<typeof resolveArtistMonitoring>>;

type ArtistMonitoringRequest =
  | { useDefault: true; rules?: null }
  | { useDefault: false; rules: MonitorRules };

export const monitoringToken = (effective: unknown) =>
  effective ? JSON.stringify(effective) : null;

export function nextArtistMonitoring(
  previous: ResolvedArtistMonitoring | null | undefined,
  { useDefault, rules }: ArtistMonitoringRequest,
  defaults: MonitoringDefaults,
  now = Date.now(),
) {
  const nextRules = useDefault ? defaults.rules : rules;
  const unchanged = previous && sameRules(previous.rules, nextRules);
  const keepNewSince = previous?.rules.newReleases && nextRules.newReleases;
  return {
    default: useDefault,
    ...(!useDefault && { rules: nextRules }),
    catalogAt: unchanged ? previous.catalogAt : now,
    newSince: unchanged || keepNewSince ? previous.newSince : now,
  };
}

export function nextMonitoringDefaults(
  previous: MonitoringDefaults,
  rules: MonitorRules,
  now = Date.now(),
) {
  if (sameRules(previous.rules, rules)) return previous;
  return {
    rules,
    updatedAt: now,
    newReleasesSince:
      previous.rules.newReleases && rules.newReleases ? previous.newReleasesSince : now,
  };
}

export function legacyMonitorMode(effective: { rules: MonitorRules } | null | undefined) {
  if (!effective?.rules.newReleases) return "none";
  if (effective.rules.catalog === "all") return "all";
  return effective.rules.catalog === "latest" ? "latest" : "future";
}

export async function listArtistReleases(artistMbid: string, rules: MonitorRules) {
  return listArtistAlbums(artistMbid, {
    only: (release) => releaseMatchesRules(release, rules),
  });
}

export async function refreshArtistMissingReleases(artistMbid: string, announced: string[]) {
  const artist = await getCachedArtistByMbid(artistMbid);
  if (!artist) return;
  const listed = new Set([...artist.albums, ...artist.appearsOn].map((album) => album.id));
  if (announced.every((releaseGroupMbid) => listed.has(releaseGroupMbid))) return;
  await getArtistByMbid(artistMbid, { forceRefresh: true }).catch(() => {});
}
