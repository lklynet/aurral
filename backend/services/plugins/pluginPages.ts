import * as v from "valibot";
import type { RequestUser } from "../../middleware/requestUser.ts";
import { buildImageProxyUrl } from "../imageProxyService.ts";
import { queueTrackLookup } from "../queueTracks.ts";
import { actionTarget, albumTarget, artistTarget, PluginTargetMissing } from "./pluginContext.ts";
import {
  PLUGIN_PAGE_TIMEOUT_MS,
  PLUGIN_SECTION_TIMEOUT_MS,
  pluginPageKey,
  pluginPageResultSchema,
  pluginSectionsResultSchema,
  type PluginDestination,
  type PluginItemAction,
  type PluginSection,
  type PluginSectionPlacement,
} from "./pluginContract.ts";
import { callPlugin, PluginError } from "./pluginHost.ts";
import { pluginAcceptsImportUrl } from "./pluginImportList.ts";
import {
  manifestHasPages,
  manifestHomePage,
  manifestSearchConfig,
  type PluginManifest,
} from "./pluginManifest.ts";
import { PluginRequestError } from "./pluginService.ts";
import {
  activePlugin,
  activePlugins,
  hasPersonalSettings,
  isCapabilityOn,
  isSafeMode,
  pluginInput,
  readPlugin,
  withPluginUserContext,
  type InstalledPlugin,
} from "./pluginStore.ts";
import { isPlacementHiddenForUser, listPluginUserPreferences } from "./pluginUserStore.ts";

const SECTION_CONCURRENCY = 4;

export type ResolvedPluginDestination =
  | { type: "page"; pluginId: string; page: string }
  | { type: "album"; albumId?: number; releaseGroupMbid?: string }
  | { type: "artist"; artistId?: number; mbid?: string }
  | { type: "playlist"; playlistId: string }
  | { type: "playlistPreview"; url: string; provider: string; sourceLabel: string }
  | { type: "url"; url: string };

export function resolvePluginDestination(
  plugin: InstalledPlugin,
  destination: PluginDestination | undefined,
): ResolvedPluginDestination | null {
  if (!destination) return null;
  if (destination.type === "page") {
    if (!manifestHasPages(plugin.manifest) || !isCapabilityOn(plugin, "pages")) return null;
    return { type: "page", pluginId: plugin.id, page: destination.page };
  }
  if (destination.type === "playlistPreview") {
    if (!pluginAcceptsImportUrl(plugin, destination.url)) return null;
    return {
      type: "playlistPreview",
      url: destination.url,
      provider: `plugin:${plugin.id}`,
      sourceLabel: plugin.manifest.importList?.label ?? plugin.manifest.name,
    };
  }
  return destination;
}

const canUseAction = (action: PluginManifest["actions"][number], user: RequestUser) =>
  !action.admin || user.role === "admin";

function resolveItemActions(
  plugin: InstalledPlugin,
  user: RequestUser,
  actions: PluginItemAction[] | undefined,
) {
  if (!actions?.length) return [];
  return actions.flatMap((entry) => {
    const declared = plugin.manifest.actions.find((candidate) => candidate.id === entry.id);
    if (
      !declared ||
      !canUseAction(declared, user) ||
      !isCapabilityOn(plugin, `action:${declared.id}`)
    ) {
      return [];
    }
    return [
      {
        id: declared.id,
        pluginId: plugin.id,
        pluginName: plugin.manifest.name,
        label: entry.label,
        target: declared.target,
        input: declared.input,
        fields: declared.fields,
        confirm: entry.confirm ?? declared.confirm ?? null,
        payload: entry.payload,
      },
    ];
  });
}

function collectTrackIds(
  headerTrackIds: number[] | undefined,
  sections: PluginSection[],
): number[] {
  const unique = new Set<number>(headerTrackIds ?? []);
  for (const section of sections) {
    if (section.type === "text" || section.type === "form") continue;
    for (const item of section.items) {
      for (const trackId of item.trackIds ?? []) unique.add(trackId);
    }
  }
  return [...unique];
}

type TrackLookup = ReturnType<typeof queueTrackLookup>;

function resolveItemTracks(trackIds: number[] | undefined, lookup: TrackLookup) {
  type ResolvedTrack = NonNullable<ReturnType<TrackLookup>>;
  if (!trackIds?.length) {
    return {
      tracks: [] as ResolvedTrack[],
      totalTracks: 0,
      availableTracks: 0,
      unavailableTracks: 0,
    };
  }
  const tracks: ResolvedTrack[] = trackIds.flatMap((trackId) => {
    const found = lookup(trackId);
    return found ? [found] : [];
  });
  return {
    tracks,
    totalTracks: trackIds.length,
    availableTracks: tracks.length,
    unavailableTracks: trackIds.length - tracks.length,
  };
}

function resolveSectionMore(plugin: InstalledPlugin, more: PluginSection["more"]) {
  if (!more) return null;
  const destination = resolvePluginDestination(plugin, more.destination);
  return destination ? { label: more.label ?? "Show all", destination } : null;
}

function resolveSectionItems(
  plugin: InstalledPlugin,
  user: RequestUser,
  items: Extract<PluginSection, { type: "links" }>["items"],
  lookup: TrackLookup,
) {
  return items.map((item) => {
    const resolvedTracks = resolveItemTracks(item.trackIds, lookup);
    return {
      id: item.id,
      title: item.title,
      label: item.label ?? null,
      detail: item.detail ?? null,
      meta: item.meta ?? null,
      artworkUrl: item.artworkUrl ? buildImageProxyUrl(item.artworkUrl) : null,
      destination: resolvePluginDestination(plugin, item.destination),
      trackIds: item.trackIds ?? [],
      tracks: resolvedTracks.tracks,
      totalTracks: resolvedTracks.totalTracks,
      availableTracks: resolvedTracks.availableTracks,
      unavailableTracks: resolvedTracks.unavailableTracks,
      actions: resolveItemActions(plugin, user, item.actions),
    };
  });
}

function resolveFormSection(
  plugin: InstalledPlugin,
  user: RequestUser,
  base: {
    id: string | null;
    title: string | null;
    detail: string | null;
    more: ReturnType<typeof resolveSectionMore>;
  },
  section: Extract<PluginSection, { type: "form" }>,
) {
  const declared = plugin.manifest.actions.find((action) => action.id === section.actionId);
  if (
    !declared ||
    !canUseAction(declared, user) ||
    !isCapabilityOn(plugin, `action:${declared.id}`)
  ) {
    return null;
  }
  return {
    ...base,
    type: "form" as const,
    actionId: declared.id,
    actionTarget: declared.target,
    submitLabel: section.submitLabel ?? declared.label,
    confirm: section.confirm ?? declared.confirm ?? null,
    fields: section.fields,
    values: section.values ?? {},
  };
}

function resolveOneSection(
  plugin: InstalledPlugin,
  user: RequestUser,
  section: PluginSection,
  lookup: TrackLookup,
) {
  const base = {
    id: section.id ?? null,
    title: section.title ?? null,
    detail: section.detail ?? null,
    more: resolveSectionMore(plugin, section.more),
  };
  if (section.type === "text") {
    return {
      ...base,
      type: "text" as const,
      body: section.body ?? null,
      items: section.items ?? [],
    };
  }
  if (section.type === "form") {
    return resolveFormSection(plugin, user, base, section);
  }
  const items = resolveSectionItems(plugin, user, section.items, lookup);
  if (section.type === "cards") {
    return { ...base, type: "cards" as const, shape: section.shape, items };
  }
  return { ...base, type: section.type, items };
}

function resolveSections(
  plugin: InstalledPlugin,
  user: RequestUser,
  sections: PluginSection[],
  lookup: TrackLookup,
) {
  const out = [];
  for (const section of sections) {
    const resolved = resolveOneSection(plugin, user, section, lookup);
    if (resolved) out.push(resolved);
  }
  return out;
}

function requireActivePagePlugin(pluginId: string): InstalledPlugin {
  if (isSafeMode()) throw new PluginRequestError(404, "Plugins are turned off in safe mode");
  const plugin = activePlugin(pluginId);
  if (!plugin) {
    const stored = readPlugin(pluginId);
    if (stored?.manifest && !stored.enabled) {
      throw new PluginRequestError(404, `${stored.manifest.name} is turned off`);
    }
    throw new PluginRequestError(404, "Plugin not found");
  }
  if (!manifestHasPages(plugin.manifest) || !isCapabilityOn(plugin, "pages")) {
    throw new PluginRequestError(404, "This plugin does not provide pages");
  }
  return plugin;
}

export async function loadPluginPage(user: RequestUser, pluginId: string, rawPageKey: string) {
  const parsedKey = v.safeParse(pluginPageKey, rawPageKey);
  if (!parsedKey.success) throw new PluginRequestError(400, "Invalid plugin page key");
  const pageKey = parsedKey.output;
  const plugin = requireActivePagePlugin(pluginId);

  let result;
  try {
    result = await withPluginUserContext(
      plugin,
      user,
      { scope: "read", ttlMs: PLUGIN_PAGE_TIMEOUT_MS },
      (userContext) =>
        callPlugin(
          plugin,
          { path: "page", input: { ...pluginInput(plugin), ...userContext, page: pageKey } },
          pluginPageResultSchema,
          PLUGIN_PAGE_TIMEOUT_MS,
        ),
    );
  } catch (error) {
    if (error instanceof PluginError) {
      throw new PluginRequestError(502, `${plugin.manifest.name}: ${error.message}`);
    }
    throw error;
  }

  if (!result) throw new PluginRequestError(404, "Page not found");

  const trackIds = collectTrackIds(result.header.trackIds, result.sections);
  const lookup = trackIds.length ? queueTrackLookup(trackIds) : () => null;
  const headerTracks = resolveItemTracks(result.header.trackIds, lookup);

  return {
    pluginId: plugin.id,
    pluginName: plugin.manifest.name,
    page: pageKey,
    header: {
      title: result.header.title,
      label: result.header.label ?? null,
      detail: result.header.detail ?? null,
      artworkUrl: result.header.artworkUrl ? buildImageProxyUrl(result.header.artworkUrl) : null,
      destination: resolvePluginDestination(plugin, result.header.destination),
      trackIds: result.header.trackIds ?? [],
      tracks: headerTracks.tracks,
      totalTracks: headerTracks.totalTracks,
      availableTracks: headerTracks.availableTracks,
      unavailableTracks: headerTracks.unavailableTracks,
      actions: resolveItemActions(plugin, user, result.header.actions),
    },
    sections: resolveSections(plugin, user, result.sections, lookup),
  };
}

export type PluginSectionTargetInput = {
  artistId?: string | number;
  artistMbid?: string;
  artistName?: string;
  albumId?: string | number;
  releaseGroupMbid?: string;
  albumTitle?: string;
  playlistId?: string;
};

function tryLookup<Result>(fn: () => Result): Result | null {
  try {
    return fn();
  } catch (error) {
    if (error instanceof PluginTargetMissing) return null;
    throw error;
  }
}

function resolveArtistSectionContext(target: PluginSectionTargetInput) {
  const fromId =
    target.artistId !== undefined && target.artistId !== ""
      ? tryLookup(() => artistTarget(target.artistId))
      : null;
  if (fromId) return { artist: fromId };
  const fromMbid = target.artistMbid ? tryLookup(() => artistTarget(target.artistMbid)) : null;
  if (fromMbid) return { artist: fromMbid };
  if (target.artistMbid || target.artistName) {
    return {
      artist: {
        id: null,
        name: target.artistName?.trim() || "",
        mbid: target.artistMbid ?? null,
        albums: [],
      },
    };
  }
  throw new PluginRequestError(400, "artistId, artistMbid, or artistName is required");
}

function lookupAlbumTarget(id: string | number | undefined) {
  if (id === undefined || id === "") return null;
  return tryLookup(() => albumTarget(id));
}

function resolveAlbumSectionContext(target: PluginSectionTargetInput) {
  const existing = lookupAlbumTarget(target.albumId) ?? lookupAlbumTarget(target.releaseGroupMbid);
  if (existing) return { album: existing };
  if (target.releaseGroupMbid || target.albumTitle) {
    return {
      album: {
        id: null,
        title: target.albumTitle?.trim() || "",
        artist: target.artistName?.trim() || null,
        mbid: null,
        releaseGroupMbid: target.releaseGroupMbid ?? null,
        year: null,
        tracks: [],
      },
    };
  }
  throw new PluginRequestError(400, "albumId, releaseGroupMbid, or albumTitle is required");
}

async function resolveSectionTargetContext(
  user: RequestUser,
  placement: PluginSectionPlacement,
  target: PluginSectionTargetInput,
) {
  if (placement === "discover") return {};
  if (placement === "artist") return resolveArtistSectionContext(target);
  if (placement === "album") return resolveAlbumSectionContext(target);
  if (!target.playlistId) throw new PluginRequestError(400, "playlistId is required");
  try {
    return await actionTarget(user, "playlist", { playlistId: target.playlistId });
  } catch (error) {
    if (error instanceof PluginTargetMissing) throw new PluginRequestError(404, error.message);
    throw error;
  }
}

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

export function canShowPluginSection(
  plugin: InstalledPlugin,
  user: RequestUser,
  placement: PluginSectionPlacement,
) {
  return (
    plugin.manifest.sections.includes(placement) &&
    isCapabilityOn(plugin, `section:${placement}`) &&
    !isPlacementHiddenForUser(user.id, plugin.id, placement)
  );
}

export async function loadPluginSections(
  user: RequestUser,
  placement: PluginSectionPlacement,
  target: PluginSectionTargetInput,
) {
  const candidates = activePlugins().filter((plugin) =>
    canShowPluginSection(plugin, user, placement),
  );
  if (!candidates.length) return { groups: [] };

  const context = await resolveSectionTargetContext(user, placement, target);
  const rawResults = await runBounded(candidates, SECTION_CONCURRENCY, async (plugin) => {
    try {
      const result = await withPluginUserContext(
        plugin,
        user,
        { scope: "read", ttlMs: PLUGIN_SECTION_TIMEOUT_MS },
        (userContext) =>
          callPlugin(
            plugin,
            {
              path: `sections.${placement}`,
              input: { ...pluginInput(plugin), ...userContext, ...context },
            },
            pluginSectionsResultSchema,
            PLUGIN_SECTION_TIMEOUT_MS,
          ),
      );
      if (!result || result.sections.length === 0) return null;
      return { plugin, sections: result.sections };
    } catch {
      return null;
    }
  });

  const populated = rawResults.filter(
    (entry): entry is NonNullable<typeof entry> => entry !== null,
  );
  if (!populated.length) return { groups: [] };

  const allTrackIds = [
    ...new Set(populated.flatMap((entry) => collectTrackIds(undefined, entry.sections))),
  ];
  const lookup = allTrackIds.length ? queueTrackLookup(allTrackIds) : () => null;

  return {
    groups: populated
      .map(({ plugin, sections }) => ({
        pluginId: plugin.id,
        pluginName: plugin.manifest.name,
        sections: resolveSections(plugin, user, sections, lookup),
      }))
      .filter((group) => group.sections.length > 0),
  };
}

function homePlacementFor(
  plugin: InstalledPlugin,
  pref: ReturnType<typeof listPluginUserPreferences> extends Map<string, infer V>
    ? V | undefined
    : never,
) {
  const home = manifestHomePage(plugin.manifest);
  if (!home || !isCapabilityOn(plugin, "pages")) return null;
  const hidden = pref?.hiddenPlacements.includes("home") ?? false;
  return {
    pluginId: plugin.id,
    pluginName: plugin.manifest.name,
    title: home.title,
    page: home.page,
    description: home.description ?? plugin.manifest.description ?? null,
    pinned: pref?.pinned === true && !hidden,
    hidden,
  };
}

function tallyPluginPlacements(
  plugin: InstalledPlugin,
  hidden: Set<string>,
  sectionCounts: Record<PluginSectionPlacement, number>,
) {
  for (const placement of plugin.manifest.sections) {
    if (isCapabilityOn(plugin, `section:${placement}`) && !hidden.has(placement)) {
      sectionCounts[placement] += 1;
    }
  }
  const search =
    Boolean(manifestSearchConfig(plugin.manifest)) &&
    isCapabilityOn(plugin, "search") &&
    !hidden.has("search");
  return { search, personalSettings: hasPersonalSettings(plugin) };
}

export function listPluginPlacements(user: RequestUser, plugins = activePlugins()) {
  const prefs = listPluginUserPreferences(user.id);
  const homes = [];
  const sectionCounts: Record<PluginSectionPlacement, number> = {
    artist: 0,
    album: 0,
    playlist: 0,
    discover: 0,
  };
  let hasSearch = false;
  let hasPersonalSettings = false;

  for (const plugin of plugins) {
    const pref = prefs.get(plugin.id);
    const homeEntry = homePlacementFor(plugin, pref);
    if (homeEntry) homes.push(homeEntry);
    const flags = tallyPluginPlacements(
      plugin,
      new Set(pref?.hiddenPlacements ?? []),
      sectionCounts,
    );
    if (flags.search) hasSearch = true;
    if (flags.personalSettings) hasPersonalSettings = true;
  }

  return {
    homes,
    sections: {
      artist: sectionCounts.artist > 0,
      album: sectionCounts.album > 0,
      playlist: sectionCounts.playlist > 0,
      discover: sectionCounts.discover > 0,
    },
    search: hasSearch,
    personalSettings: hasPersonalSettings,
  };
}
