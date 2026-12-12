import type Database from "better-sqlite3";
import * as v from "valibot";
import { db, dbHelpers } from "../../config/db-sqlite.ts";
import type { DiscoveryCacheRow } from "../rows.ts";
import {
  discoveryRecommendationSchema,
  type DiscoveryRecommendation,
} from "../../services/discovery/recommendationPipeline.ts";
import { lenient, listOf } from "./storedSchemas.ts";

const text = lenient(v.string());
const nullableText = lenient(v.nullable(v.string()));
const count = lenient(v.number());

const metadataSchema = v.looseObject({
  recommendationQuality: nullableText,
  isEnriching: lenient(v.boolean()),
  discoveryRunId: nullableText,
  enrichmentStartedAt: nullableText,
  enrichmentCompletedAt: nullableText,
  enrichmentProgressMessage: nullableText,
  lastRunStartedAt: count,
  listeningThrough: count,
  refreshRequestedAt: count,
  refreshStartedAt: count,
  refreshFinishedAt: count,
  refreshPhase: nullableText,
  refreshProgress: lenient(v.nullable(v.number())),
  refreshMessage: nullableText,
  refreshError: nullableText,
});

export type DiscoveryMetadata = v.InferOutput<typeof metadataSchema>;

const basedOnSchema = v.looseObject({
  id: nullableText,
  name: text,
  artistName: text,
  source: text,
  profileBucket: nullableText,
});

export type DiscoveryBasedOn = v.InferOutput<typeof basedOnSchema>;

const recommendationsSchema = listOf(discoveryRecommendationSchema);

export interface DiscoveryCache {
  recommendations: DiscoveryRecommendation[];
  globalTop: DiscoveryRecommendation[];
  basedOn: DiscoveryBasedOn[];
  topTags: unknown[];
  topGenres: unknown[];
  provider: string | null;
  lastUpdated: string | null;
  metadata: DiscoveryMetadata;
  recommendationQuality: string | null;
  isEnriching: boolean;
  discoveryRunId: string | null;
  enrichmentStartedAt: string | null;
  enrichmentCompletedAt: string | null;
  enrichmentProgressMessage: string | null;
}

export interface DiscoveryCacheUpdate extends DiscoveryMetadata {
  recommendations?: DiscoveryRecommendation[] | null;
  globalTop?: DiscoveryRecommendation[] | null;
  basedOn?: DiscoveryBasedOn[] | null;
  topTags?: unknown[] | null;
  topGenres?: unknown[] | null;
  provider?: string | null;
  lastUpdated?: string | null;
  metadata?: DiscoveryMetadata;
}

export interface DiscoveryRefreshSource {
  metadata: DiscoveryMetadata;
  lastUpdated: string | null;
}

export interface DiscoveryCacheOps {
  getDiscoveryBasedOn: (cacheNamespace: string) => DiscoveryBasedOn[];
  getDiscoveryRefreshSource: (cacheNamespace?: string | null) => DiscoveryRefreshSource;
  getDiscoveryCache: (cacheNamespace?: string | null) => DiscoveryCache;
  updateDiscoveryCache: (discovery: DiscoveryCacheUpdate, cacheNamespace?: string | null) => void;
  invalidateDiscoveryCache: (cacheNamespace: string) => void;
  deleteDiscoveryCacheByPrefix: (prefix: string) => Database.RunResult;
}

const getDiscoveryCacheStmt = db.prepare<
  [string],
  Pick<DiscoveryCacheRow, "value" | "last_updated">
>("SELECT value, last_updated FROM discovery_cache WHERE key = ?");
const upsertDiscoveryCacheStmt = db.prepare<[string, string | null, string]>(
  "INSERT OR REPLACE INTO discovery_cache (key, value, last_updated) VALUES (?, ?, ?)",
);
const getDiscoveryCacheUpdatedAtStmt = db.prepare<
  [string],
  Pick<DiscoveryCacheRow, "last_updated">
>("SELECT last_updated FROM discovery_cache WHERE key = ?");
const DISCOVERY_METADATA_FIELDS = [
  "recommendationQuality",
  "isEnriching",
  "discoveryRunId",
  "enrichmentStartedAt",
  "enrichmentCompletedAt",
  "enrichmentProgressMessage",
];

const discoveryUserCache = new Map<string, { at: number; value: DiscoveryCache }>();
const DISCOVERY_USER_CACHE_TTL_MS = 10_000;

function pruneDiscoveryUserCache() {
  const now = Date.now();
  for (const [key, entry] of discoveryUserCache) {
    if (now - entry.at >= DISCOVERY_USER_CACHE_TTL_MS) {
      discoveryUserCache.delete(key);
    }
  }
}

function readUpdatedAt(key: string) {
  return getDiscoveryCacheUpdatedAtStmt.get(key)?.last_updated || null;
}

function readLastUpdated(cacheNamespace: string | null | undefined, prefix: string) {
  return cacheNamespace
    ? getDiscoveryCacheStmt.get(`${prefix}lastUpdated`)?.value ||
        readUpdatedAt(`${prefix}recommendations`)
    : readUpdatedAt(`${prefix}recommendations`) || readUpdatedAt(`${prefix}globalTop`);
}

const readCached = <Schema extends v.GenericSchema>(key: string, schema: Schema) =>
  dbHelpers.readJSON(schema, getDiscoveryCacheStmt.get(key)?.value, `discovery cache ${key}`);

const readMetadata = (prefix: string): DiscoveryMetadata =>
  readCached(`${prefix}metadata`, metadataSchema) ?? {};

const readBasedOn = (prefix: string) => readCached(`${prefix}basedOn`, listOf(basedOnSchema)) ?? [];

export const discoveryOps: DiscoveryCacheOps = {
  getDiscoveryBasedOn(cacheNamespace) {
    return readBasedOn(`${cacheNamespace}:`);
  },

  getDiscoveryRefreshSource(cacheNamespace = null) {
    const prefix = cacheNamespace ? `${cacheNamespace}:` : "";
    return {
      metadata: readMetadata(prefix),
      lastUpdated: readLastUpdated(cacheNamespace, prefix),
    };
  },

  getDiscoveryCache(cacheNamespace = null) {
    const prefix = cacheNamespace ? `${cacheNamespace}:` : "";

    if (cacheNamespace) {
      pruneDiscoveryUserCache();
      const cached = discoveryUserCache.get(cacheNamespace);
      if (cached) return cached.value;
    }

    const metadata = readMetadata(prefix);
    const orEmpty = <T>(list: T[] | null) => list ?? [];
    const buildMetadataSummary = () => ({
      recommendationQuality: metadata.recommendationQuality || null,
      isEnriching: metadata.isEnriching === true,
      discoveryRunId: metadata.discoveryRunId || null,
      enrichmentStartedAt: metadata.enrichmentStartedAt || null,
      enrichmentCompletedAt: metadata.enrichmentCompletedAt || null,
      enrichmentProgressMessage: metadata.enrichmentProgressMessage || null,
    });
    const result = {
      recommendations: orEmpty(readCached(`${prefix}recommendations`, recommendationsSchema)),
      globalTop: orEmpty(readCached(`${prefix}globalTop`, recommendationsSchema)),
      basedOn: readBasedOn(prefix),
      topTags: orEmpty(readCached(`${prefix}topTags`, v.array(v.unknown()))),
      topGenres: orEmpty(readCached(`${prefix}topGenres`, v.array(v.unknown()))),
      provider: getDiscoveryCacheStmt.get(`${prefix}provider`)?.value || null,
      lastUpdated: readLastUpdated(cacheNamespace, prefix),
      metadata,
      ...buildMetadataSummary(),
    };

    if (cacheNamespace) {
      discoveryUserCache.set(cacheNamespace, { at: Date.now(), value: result });
    }

    return result;
  },

  updateDiscoveryCache(discovery, cacheNamespace = null) {
    const now = new Date().toISOString();
    const prefix = cacheNamespace ? `${cacheNamespace}:` : "";
    if (cacheNamespace) discoveryUserCache.delete(cacheNamespace);
    const jsonFields = [
      ["recommendations", discovery.recommendations],
      ["globalTop", discovery.globalTop],
      ["basedOn", discovery.basedOn],
      ["topTags", discovery.topTags],
      ["topGenres", discovery.topGenres],
    ] as const;
    const writeMetadata = () => {
      const metadataObj =
        discovery.metadata && typeof discovery.metadata === "object" ? discovery.metadata : null;
      const hasFieldUpdate = DISCOVERY_METADATA_FIELDS.some((field) =>
        Object.prototype.hasOwnProperty.call(discovery, field),
      );
      if (!metadataObj && !hasFieldUpdate) return;
      const nextMetadata = { ...readMetadata(prefix), ...metadataObj };
      for (const field of DISCOVERY_METADATA_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(discovery, field)) {
          nextMetadata[field] = discovery[field];
        }
      }
      upsertDiscoveryCacheStmt.run(`${prefix}metadata`, dbHelpers.stringifyJSON(nextMetadata), now);
    };
    const updateFn = db.transaction(() => {
      for (const [key, value] of jsonFields) {
        if (value)
          upsertDiscoveryCacheStmt.run(`${prefix}${key}`, dbHelpers.stringifyJSON(value), now);
      }
      if (discovery.provider) {
        upsertDiscoveryCacheStmt.run(`${prefix}provider`, discovery.provider, now);
      }
      writeMetadata();
      if (cacheNamespace && discovery.recommendations) {
        upsertDiscoveryCacheStmt.run(`${prefix}lastUpdated`, now, now);
      }
    });
    updateFn();
  },

  invalidateDiscoveryCache(cacheNamespace) {
    discoveryUserCache.delete(cacheNamespace);
  },

  deleteDiscoveryCacheByPrefix(prefix) {
    for (const namespace of discoveryUserCache.keys()) {
      if (`${namespace}:`.startsWith(prefix)) discoveryUserCache.delete(namespace);
    }
    return db.prepare<[string]>("DELETE FROM discovery_cache WHERE key LIKE ?").run(`${prefix}%`);
  },
};
