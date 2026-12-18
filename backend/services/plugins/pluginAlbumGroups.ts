import * as v from "valibot";
import type { RequestUser } from "../../middleware/requestUser.ts";
import { albumTarget, PluginTargetMissing } from "./pluginContext.ts";
import { pluginPageKey } from "./pluginContract.ts";
import { callPlugin, PluginError } from "./pluginHost.ts";
import { manifestHasPages } from "./pluginManifest.ts";
import { PluginRequestError } from "./pluginService.ts";
import {
  activePlugins,
  isCapabilityOn,
  pluginInput,
  withPluginUserContext,
} from "./pluginStore.ts";

const ALBUM_GROUPS_TIMEOUT_MS = 5000;
// Box sets run past a thousand tracks, often one piece per track.
const MAX_TRACKS = 5000;
const line = v.pipe(v.string(), v.trim(), v.maxLength(200));

const albumGroup = v.object({
  label: v.optional(line),
  title: v.pipe(line, v.minLength(1)),
  detail: v.optional(line),
  page: v.optional(pluginPageKey),
  tracks: v.pipe(
    v.array(
      v.object({
        trackId: v.pipe(v.number(), v.integer()),
        title: v.optional(v.pipe(line, v.minLength(1))),
        number: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(12))),
        artist: v.optional(line),
      }),
    ),
    v.minLength(1),
    v.maxLength(MAX_TRACKS),
  ),
});

export const albumGroupsResult = v.nullable(
  v.object({
    tab: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(30)),
    groups: v.pipe(v.array(albumGroup), v.maxLength(MAX_TRACKS)),
  }),
);

export function hasAlbumGroupsPlugin(plugins = activePlugins()) {
  return plugins.some(
    (entry) => entry.manifest.albumGroups && isCapabilityOn(entry, "albumGroups"),
  );
}

export async function pluginAlbumGroups({ id, username, role }: RequestUser, albumId: string) {
  const plugin = activePlugins().find(
    (entry) => entry.manifest.albumGroups && isCapabilityOn(entry, "albumGroups"),
  );
  if (!plugin) return { pluginId: null, tab: null, groups: [] };
  const canOpenPages = manifestHasPages(plugin.manifest) && isCapabilityOn(plugin, "pages");
  try {
    const album = albumTarget(albumId);
    const answer = await withPluginUserContext(
      plugin,
      { id, username, role },
      { scope: "read", ttlMs: ALBUM_GROUPS_TIMEOUT_MS },
      (userContext) =>
        callPlugin(
          plugin,
          {
            path: "albumGroups",
            input: { ...pluginInput(plugin), ...userContext, album },
          },
          albumGroupsResult,
          ALBUM_GROUPS_TIMEOUT_MS,
        ),
    );
    if (!answer || answer.groups.length === 0) {
      return { pluginId: null, tab: null, groups: [] };
    }
    const groups: v.InferOutput<typeof albumGroup>[] = canOpenPages
      ? answer.groups
      : answer.groups.map(({ page: _page, ...group }) => group);
    return {
      pluginId: plugin.id,
      tab: answer.tab,
      groups,
    };
  } catch (error) {
    if (error instanceof PluginTargetMissing) throw new PluginRequestError(404, error.message);
    if (error instanceof PluginError)
      throw new PluginRequestError(502, "Plugin album groups failed");
    throw error;
  }
}
