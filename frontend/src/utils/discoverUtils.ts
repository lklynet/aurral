import type { InferResponseType } from "hono/client";
import type { discoveryClient } from "./api/clients/discovery.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import { unknownList } from "../../../lib/unknownList.ts";
import { serverScoped } from "./server.ts";

export type DiscoverResponse = InferResponseType<typeof discoveryClient.$get, 200>;
export type DiscoverArtist = DiscoverResponse["recommendations"][number];
type DiscoverSeed = DiscoverResponse["basedOn"][number];
type DiscoverUserId = number | string | null | undefined;

export function discoverGenres(genres: string[], selected: string) {
  if (!selected) return genres;
  const key = selected.toLowerCase();
  return [selected, ...genres.filter((genre) => genre.toLowerCase() !== key)];
}

export const TAG_COLORS = [
  "#845336",
  "#57553c",
  "#a17e3e",
  "#43454f",
  "#604848",
  "#5c6652",
  "#a18b62",
  "#8c4f4a",
  "#898471",
  "#c8b491",
  "#65788f",
  "#755e4a",
  "#718062",
  "#bc9d66",
];

export const DISCOVER_NEARBY_MODE_KEY = "discoverNearbyMode";
export const DISCOVER_NEARBY_ZIP_KEY = "discoverNearbyZip";
export const DISCOVER_NEARBY_COUNTRY_KEY = "discoverNearbyCountry";

const getDiscoveryCacheStorageKey = (userId: string | number) =>
  serverScoped(`discoverData:${userId}`);

const isString = (value: unknown) => typeof value === "string";
const textOrNull = (value: unknown) => (typeof value === "string" && value ? value : null);

const isDiscoverArtist = (entry: unknown): entry is DiscoverArtist =>
  isRecord(entry) &&
  typeof entry.name === "string" &&
  Array.isArray(entry.tags) &&
  Array.isArray(entry.matchedTags) &&
  (entry.id === null || typeof entry.id === "string");

const isDiscoverSeed = (entry: unknown): entry is DiscoverSeed =>
  isRecord(entry) &&
  (entry.name === undefined || typeof entry.name === "string") &&
  (entry.id == null || typeof entry.id === "string");

export type NearbyLocationMode = "ip" | "zip";

export const readStoredNearbyLocation = (): {
  mode: NearbyLocationMode;
  zip: string;
  country: string;
} => {
  try {
    const storedMode = localStorage.getItem(DISCOVER_NEARBY_MODE_KEY);
    const storedZip = localStorage.getItem(DISCOVER_NEARBY_ZIP_KEY) || "";
    const storedCountry = localStorage.getItem(DISCOVER_NEARBY_COUNTRY_KEY) || "";
    const mode = storedMode === "zip" || storedMode === "ip" ? storedMode : "ip";
    return { mode, zip: storedZip, country: storedCountry };
  } catch {
    return { mode: "ip", zip: "", country: "" };
  }
};

export const writeStoredNearbyLocation = ({
  mode,
  zip,
  country,
}: { mode?: string; zip?: string; country?: string } = {}) => {
  try {
    if (mode === "zip" || mode === "ip") {
      localStorage.setItem(DISCOVER_NEARBY_MODE_KEY, mode);
    }
    if (typeof zip === "string") {
      localStorage.setItem(DISCOVER_NEARBY_ZIP_KEY, zip);
    }
    if (typeof country === "string") {
      localStorage.setItem(DISCOVER_NEARBY_COUNTRY_KEY, country);
    }
  } catch {}
};

export const normalizeDiscoveryData = (value: unknown) => {
  if (!isRecord(value)) return null;
  return {
    recommendations: unknownList(value.recommendations).filter(isDiscoverArtist),
    globalTop: unknownList(value.globalTop).filter(isDiscoverArtist),
    basedOn: unknownList(value.basedOn).filter(isDiscoverSeed),
    topTags: unknownList(value.topTags).filter(isString),
    topGenres: unknownList(value.topGenres).filter(isString),
    provider: textOrNull(value.provider),
    lastUpdated: textOrNull(value.lastUpdated),
    recommendationQuality:
      value.recommendationQuality === "initial" ||
      value.recommendationQuality === "enriching" ||
      value.recommendationQuality === "enriched"
        ? value.recommendationQuality
        : null,
    isEnriching: value.isEnriching === true,
    discoveryRunId: textOrNull(value.discoveryRunId),
    enrichmentStartedAt: textOrNull(value.enrichmentStartedAt),
    enrichmentCompletedAt: textOrNull(value.enrichmentCompletedAt),
    enrichmentProgressMessage: textOrNull(value.enrichmentProgressMessage),
    configured: typeof value.configured === "boolean" ? value.configured : true,
  };
};

export type DiscoverData = NonNullable<ReturnType<typeof normalizeDiscoveryData>>;

export const readStoredDiscoveryData = (userId: DiscoverUserId) => {
  if (userId == null) return null;
  try {
    const stored = localStorage.getItem(getDiscoveryCacheStorageKey(userId));
    return stored ? normalizeDiscoveryData(JSON.parse(stored)) : null;
  } catch {
    return null;
  }
};

export const writeStoredDiscoveryData = (value: DiscoverData, userId: DiscoverUserId) => {
  if (userId == null) return;
  try {
    localStorage.setItem(getDiscoveryCacheStorageKey(userId), JSON.stringify(value));
  } catch {
    console.warn("Failed to save Discover recommendations");
  }
};
