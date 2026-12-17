import type { RequestUser } from "../../middleware/requestUser.ts";
import { buildImageProxyUrl } from "../imageProxyService.ts";
import { queueTrackLookup } from "../queueTracks.ts";
import {
  PLUGIN_MAX_SEARCH_RESULTS,
  PLUGIN_SEARCH_TIMEOUT_MS,
  pluginSearchResultSchema,
  type PluginSearchItem,
} from "./pluginContract.ts";
import { callPlugin } from "./pluginHost.ts";
import { pluginAcceptsImportUrl } from "./pluginImportList.ts";
import { manifestHasPages, manifestSearchConfig } from "./pluginManifest.ts";
import {
  activePlugins,
  isCapabilityOn,
  pluginInput,
  withPluginUserContext,
  type InstalledPlugin,
} from "./pluginStore.ts";
import { isPlacementHiddenForUser } from "./pluginUserStore.ts";

const SEARCH_CONCURRENCY = 4;

export type ResolvedPluginSearchResult =
  | {
      type: "page";
      id: string;
      pluginId: string;
      pluginName: string;
      sourceLabel: string;
      title: string;
      detail: string | null;
      artworkUrl: string | null;
      page: string;
    }
  | {
      type: "track";
      id: string;
      pluginId: string;
      pluginName: string;
      sourceLabel: string;
      title: string;
      artist: string;
      album: string | null;
      durationMs: number | null;
      mbid: string | null;
      artistMbid: string | null;
      albumMbid: string | null;
      trackId: number | null;
      artworkUrl: string | null;
      previewUrl: string | null;
      owned: ReturnType<ReturnType<typeof queueTrackLookup>>;
    }
  | {
      type: "artist";
      id: string;
      pluginId: string;
      pluginName: string;
      sourceLabel: string;
      name: string;
      mbid: string | null;
      artistId: number | null;
      detail: string | null;
      artworkUrl: string | null;
    }
  | {
      type: "album";
      id: string;
      pluginId: string;
      pluginName: string;
      sourceLabel: string;
      title: string;
      artist: string;
      releaseGroupMbid: string | null;
      albumId: number | null;
      year: number | null;
      detail: string | null;
      artworkUrl: string | null;
    }
  | {
      type: "playlist";
      id: string;
      pluginId: string;
      pluginName: string;
      sourceLabel: string;
      provider: string;
      name: string;
      detail: string | null;
      trackCount: number | null;
      artworkUrl: string | null;
      url: string;
    };

async function runBounded<Item, Result>(
  items: Item[],
  limit: number,
  worker: (item: Item) => Promise<Result>,
): Promise<Result[]> {
  const results = new Array<Result>(items.length);
  let nextIndex = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      const item = items[current];
      if (item !== undefined) results[current] = await worker(item);
    }
  });
  await Promise.all(runners);
  return results;
}

function dedupeKey(item: ResolvedPluginSearchResult): string | null {
  // Keep plugin-owned pages and distinct recordings separate; deduplicate native music matches by ID.
  if (item.type === "page") return null;
  if (item.type === "artist") {
    if (item.mbid) return `artist:mbid:${item.mbid.toLowerCase()}`;
    if (item.artistId) return `artist:id:${item.artistId}`;
    return null;
  }
  if (item.type === "album") {
    if (item.releaseGroupMbid) return `album:rg:${item.releaseGroupMbid.toLowerCase()}`;
    if (item.albumId) return `album:id:${item.albumId}`;
    return null;
  }
  if (item.type === "playlist") {
    return `playlist:${item.pluginId}:${item.url.toLowerCase()}`;
  }
  return null;
}

type Provenance = { pluginId: string; pluginName: string; sourceLabel: string };

function pickFirst<T>(...values: (T | null | undefined)[]): T | null {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return null;
}

function resolveTrackSearchItem(
  provenance: Provenance,
  item: Extract<PluginSearchItem, { type: "track" }>,
  artworkUrl: string | null,
  trackLookup: ReturnType<typeof queueTrackLookup>,
): ResolvedPluginSearchResult {
  const owned = item.trackId ? trackLookup(item.trackId) : null;
  return {
    ...provenance,
    type: "track",
    id: item.id,
    title: item.title,
    artist: item.artist,
    album: pickFirst(item.album),
    durationMs: pickFirst(item.durationMs, owned?.durationMs),
    mbid: pickFirst(item.mbid, owned?.trackMbid),
    artistMbid: pickFirst(item.artistMbid, owned?.artistMbid),
    albumMbid: pickFirst(item.albumMbid, owned?.albumMbid),
    trackId: pickFirst(item.trackId),
    artworkUrl: pickFirst(artworkUrl, owned?.artworkUrl),
    previewUrl: pickFirst(item.previewUrl),
    owned,
  };
}

function resolveCatalogSearchItem(
  provenance: Provenance,
  item: Extract<PluginSearchItem, { type: "artist" | "album" }>,
  artworkUrl: string | null,
): ResolvedPluginSearchResult {
  if (item.type === "artist") {
    return {
      ...provenance,
      type: "artist",
      id: item.id,
      name: item.name,
      mbid: item.mbid ?? null,
      artistId: item.artistId ?? null,
      detail: item.detail ?? null,
      artworkUrl,
    };
  }
  return {
    ...provenance,
    type: "album",
    id: item.id,
    title: item.title,
    artist: item.artist,
    releaseGroupMbid: item.releaseGroupMbid ?? null,
    albumId: item.albumId ?? null,
    year: item.year ?? null,
    detail: item.detail ?? null,
    artworkUrl,
  };
}

function resolveSearchItem(
  plugin: InstalledPlugin,
  sourceLabel: string,
  allowedKinds: Set<string>,
  item: PluginSearchItem,
  trackLookup: ReturnType<typeof queueTrackLookup>,
): ResolvedPluginSearchResult | null {
  if (!allowedKinds.has(item.type)) return null;
  const artworkUrl = item.artworkUrl ? buildImageProxyUrl(item.artworkUrl) : null;
  const provenance: Provenance = {
    pluginId: plugin.id,
    pluginName: plugin.manifest.name,
    sourceLabel,
  };
  if (item.type === "page") {
    if (!manifestHasPages(plugin.manifest) || !isCapabilityOn(plugin, "pages")) return null;
    return {
      ...provenance,
      type: "page",
      id: item.id,
      title: item.title,
      detail: item.detail ?? null,
      artworkUrl,
      page: item.page,
    };
  }
  if (item.type === "playlist") {
    if (!pluginAcceptsImportUrl(plugin, item.url)) return null;
    return {
      ...provenance,
      type: "playlist",
      id: item.id,
      provider: `plugin:${plugin.id}`,
      name: item.name,
      detail: item.detail ?? null,
      trackCount: item.trackCount ?? null,
      artworkUrl,
      url: item.url,
    };
  }
  if (item.type === "track")
    return resolveTrackSearchItem(provenance, item, artworkUrl, trackLookup);
  return resolveCatalogSearchItem(provenance, item, artworkUrl);
}

function collectDeduplicatedSearchResults(
  populated: {
    plugin: InstalledPlugin;
    config: NonNullable<ReturnType<typeof manifestSearchConfig>>;
    items: PluginSearchItem[];
  }[],
  trackLookup: ReturnType<typeof queueTrackLookup>,
) {
  const seen = new Set<string>();
  const results: ResolvedPluginSearchResult[] = [];
  for (const { plugin, config, items } of populated) {
    const allowedKinds = new Set<string>(config.kinds);
    for (const item of items) {
      const resolved = resolveSearchItem(plugin, config.label, allowedKinds, item, trackLookup);
      if (!resolved) continue;
      const key = dedupeKey(resolved);
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      results.push(resolved);
    }
  }
  return results;
}

export async function searchPlugins(
  user: RequestUser,
  rawQuery: string,
  { signal }: { signal?: AbortSignal } = {},
) {
  const query = rawQuery.trim();
  if (!query || signal?.aborted) return { query, results: [] as ResolvedPluginSearchResult[] };

  const candidates = activePlugins().flatMap((plugin) => {
    const config = manifestSearchConfig(plugin.manifest);
    if (!config || !isCapabilityOn(plugin, "search")) return [];
    if (isPlacementHiddenForUser(user.id, plugin.id, "search")) return [];
    return [{ plugin, config }];
  });
  if (!candidates.length) return { query, results: [] as ResolvedPluginSearchResult[] };

  const rawByPlugin = await runBounded(
    candidates,
    SEARCH_CONCURRENCY,
    async ({ plugin, config }) => {
      if (signal?.aborted) return null;
      try {
        const items = await withPluginUserContext(
          plugin,
          user,
          { scope: "read", ttlMs: PLUGIN_SEARCH_TIMEOUT_MS },
          (userContext) =>
            callPlugin(
              plugin,
              {
                path: "search",
                input: {
                  ...pluginInput(plugin),
                  ...userContext,
                  query,
                  limit: PLUGIN_MAX_SEARCH_RESULTS,
                },
              },
              pluginSearchResultSchema,
              PLUGIN_SEARCH_TIMEOUT_MS,
              { stopOnTimeout: false, signal },
            ),
        );
        return { plugin, config, items };
      } catch {
        return null;
      }
    },
  );

  if (signal?.aborted) return { query, results: [] as ResolvedPluginSearchResult[] };

  const populated = rawByPlugin.filter(
    (entry): entry is NonNullable<typeof entry> => entry !== null && entry.items.length > 0,
  );
  if (!populated.length) return { query, results: [] as ResolvedPluginSearchResult[] };

  const trackIds = [
    ...new Set(
      populated.flatMap(({ items }) =>
        items.flatMap((item) => (item.type === "track" && item.trackId ? [item.trackId] : [])),
      ),
    ),
  ];
  const trackLookup = trackIds.length ? queueTrackLookup(trackIds) : () => null;
  return { query, results: collectDeduplicatedSearchResults(populated, trackLookup) };
}
