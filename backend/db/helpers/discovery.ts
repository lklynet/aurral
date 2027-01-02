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
  fromTasteMap: lenient(v.boolean()),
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

const listenHistoryArtistSchema = v.object({
  artistName: v.string(),
  mbid: v.nullable(v.string()),
  playcount: v.number(),
});
const linkedHistorySchema = v.object({
  provider: v.picklist(["listenbrainz", "koito"]),
  account: v.string(),
  month: listOf(listenHistoryArtistSchema),
  allTime: listOf(listenHistoryArtistSchema),
});

export type ListenHistoryArtist = v.InferOutput<typeof listenHistoryArtistSchema>;
/** What a linked account last said someone played. */
export type LinkedHistory = v.InferOutput<typeof linkedHistorySchema>;

const recommendationsSchema = listOf(discoveryRecommendationSchema);

export interface DiscoveryCache {
  recommendations: DiscoveryRecommendation[];
  /** Only a listener's own picks have these. */
  recentPicks?: DiscoveryRecommendation[];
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
  recentPicks?: DiscoveryRecommendation[] | null;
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
  getDiscoverySeedSource: (
    cacheNamespace: string,
  ) => DiscoveryRefreshSource & { basedOn: DiscoveryBasedOn[] };
  getDiscoveryCache: (cacheNamespace?: string | null) => DiscoveryCache;
  updateDiscoveryCache: (discovery: DiscoveryCacheUpdate, cacheNamespace?: string | null) => void;
  getLinkedHistory: (cacheNamespace: string) => LinkedHistory[];
  saveLinkedHistory: (cacheNamespace: string, history: LinkedHistory[]) => void;
  invalidateDiscoveryCache: (cacheNamespace: string) => void;
  deleteDiscoveryCacheByPrefix: (prefix: string) => Database.RunResult;
}

const getDiscoveryCacheStmt = db.prepare<
  [string],
  Pick<DiscoveryCacheRow, "value" | "last_updated">
>("SELECT value, last_updated FROM discovery_cache WHERE key = ?");
const getDiscoveryCacheBatchStmt = db.prepare<
  [string],
  Pick<DiscoveryCacheRow, "key" | "value" | "last_updated">
>(
  "SELECT key, value, last_updated FROM discovery_cache WHERE key IN (SELECT value FROM json_each(?))",
);
const upsertDiscoveryCacheStmt = db.prepare<[string, string | null, string]>(
  "INSERT OR REPLACE INTO discovery_cache (key, value, last_updated) VALUES (?, ?, ?)",
);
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

type DiscoveryCacheEntry = Pick<DiscoveryCacheRow, "key" | "value" | "last_updated">;

function readCacheBatch(keys: string[]) {
  const entries = new Map<string, DiscoveryCacheEntry>();
  for (const row of getDiscoveryCacheBatchStmt.all(JSON.stringify(keys))) {
    if (row.key) entries.set(row.key, row);
  }
  return entries;
}

function readBatchLastUpdated(
  entries: Map<string, DiscoveryCacheEntry>,
  cacheNamespace: string | null | undefined,
  prefix: string,
) {
  return cacheNamespace
    ? entries.get(`${prefix}lastUpdated`)?.value ||
        entries.get(`${prefix}recommendations`)?.last_updated ||
        null
    : entries.get(`${prefix}recommendations`)?.last_updated ||
        entries.get(`${prefix}globalTop`)?.last_updated ||
        null;
}

const parseCached = <Schema extends v.GenericSchema>(
  key: string,
  value: string | null | undefined,
  schema: Schema,
) => dbHelpers.readJSON(schema, value, `discovery cache ${key}`);

const readCached = <Schema extends v.GenericSchema>(key: string, schema: Schema) =>
  parseCached(key, getDiscoveryCacheStmt.get(key)?.value, schema);

const readMetadata = (prefix: string): DiscoveryMetadata =>
  readCached(`${prefix}metadata`, metadataSchema) ?? {};
const readBasedOn = (prefix: string) => readCached(`${prefix}basedOn`, listOf(basedOnSchema)) ?? [];

const getDiscoverySourceStmt = db.prepare<
  [string, string | null, string, string | null, string | null],
  { metadata: string | null; lastUpdated: string | null; basedOn: string | null }
>(`
  SELECT (SELECT value FROM discovery_cache WHERE key = ?) AS metadata,
         COALESCE(
           NULLIF((SELECT value FROM discovery_cache WHERE key = ?), ''),
           NULLIF((SELECT last_updated FROM discovery_cache WHERE key = ?), ''),
           NULLIF((SELECT last_updated FROM discovery_cache WHERE key = ?), '')
         ) AS lastUpdated,
         (SELECT value FROM discovery_cache WHERE key = ?) AS basedOn
`);

function readDiscoverySource(cacheNamespace: string | null, includeSeeds = false) {
  const prefix = cacheNamespace ? `${cacheNamespace}:` : "";
  const row = getDiscoverySourceStmt.get(
    `${prefix}metadata`,
    cacheNamespace ? `${prefix}lastUpdated` : null,
    `${prefix}recommendations`,
    cacheNamespace ? null : "globalTop",
    includeSeeds ? `${prefix}basedOn` : null,
  );
  return {
    metadata: parseCached(`${prefix}metadata`, row?.metadata, metadataSchema) ?? {},
    lastUpdated: row?.lastUpdated ?? null,
    basedOn: row?.basedOn,
  };
}

export const discoveryOps: DiscoveryCacheOps = {
  getDiscoveryBasedOn(cacheNamespace) {
    return readBasedOn(`${cacheNamespace}:`);
  },
  getDiscoverySeedSource(cacheNamespace) {
    const { metadata, lastUpdated, basedOn } = readDiscoverySource(cacheNamespace, true);
    return {
      metadata,
      lastUpdated,
      basedOn: parseCached(`${cacheNamespace}:basedOn`, basedOn, listOf(basedOnSchema)) ?? [],
    };
  },
  getDiscoveryRefreshSource(cacheNamespace = null) {
    const { metadata, lastUpdated } = readDiscoverySource(cacheNamespace);
    return { metadata, lastUpdated };
  },
  getDiscoveryCache(cacheNamespace = null) {
    const prefix = cacheNamespace ? `${cacheNamespace}:` : "";

    if (cacheNamespace) {
      pruneDiscoveryUserCache();
      const cached = discoveryUserCache.get(cacheNamespace);
      if (cached) return cached.value;
    }

    const keys = [
      `${prefix}metadata`,
      `${prefix}recommendations`,
      `${prefix}globalTop`,
      `${prefix}basedOn`,
      `${prefix}topTags`,
      `${prefix}topGenres`,
      `${prefix}provider`,
      ...(cacheNamespace ? [`${prefix}lastUpdated`, `${prefix}recentPicks`] : []),
    ];
    const entries = readCacheBatch(keys);
    const readEntry = <Schema extends v.GenericSchema>(field: string, schema: Schema) => {
      const key = `${prefix}${field}`;
      return parseCached(key, entries.get(key)?.value, schema);
    };
    const metadata = readEntry("metadata", metadataSchema) ?? {};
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
      recommendations: orEmpty(readEntry("recommendations", recommendationsSchema)),
      recentPicks: orEmpty(readEntry("recentPicks", recommendationsSchema)),
      globalTop: orEmpty(readEntry("globalTop", recommendationsSchema)),
      basedOn: orEmpty(readEntry("basedOn", listOf(basedOnSchema))),
      topTags: orEmpty(readEntry("topTags", v.array(v.unknown()))),
      topGenres: orEmpty(readEntry("topGenres", v.array(v.unknown()))),
      provider: entries.get(`${prefix}provider`)?.value || null,
      lastUpdated: readBatchLastUpdated(entries, cacheNamespace, prefix),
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
      ["recentPicks", discovery.recentPicks],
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

  getLinkedHistory(cacheNamespace) {
    return readCached(`${cacheNamespace}:linkedHistory`, listOf(linkedHistorySchema)) ?? [];
  },

  saveLinkedHistory(cacheNamespace, history) {
    upsertDiscoveryCacheStmt.run(
      `${cacheNamespace}:linkedHistory`,
      dbHelpers.stringifyJSON(history),
      new Date().toISOString(),
    );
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
