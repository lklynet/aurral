import * as v from "valibot";
import { normalizePlaylistTrack } from "../playlists/playlistTracks.ts";
import { callPlugin, PluginError } from "./pluginHost.ts";
import {
  activePlugins,
  activePluginWith,
  isCapabilityOn,
  pluginIdFromSource,
  pluginInput,
} from "./pluginStore.ts";
import type { ImportList } from "../importLists/importPlaylist.ts";

const FETCH_TIMEOUT_MS = 2 * 60_000;
const MAX_TRACKS = 5000;

const optionalText = v.nullish(v.pipe(v.string(), v.maxLength(500)));
export const playlistResult = v.object({
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(200)),
  canonicalUrl: v.optional(v.pipe(v.string(), v.maxLength(2048), v.url())),
  artworkUrl: v.nullish(v.pipe(v.string(), v.url(), v.regex(/^https?:\/\//i))),
  tracks: v.pipe(
    v.array(
      v.object({
        artist: v.pipe(v.string(), v.maxLength(500)),
        title: v.pipe(v.string(), v.maxLength(500)),
        album: optionalText,
        durationMs: v.nullish(v.pipe(v.number(), v.minValue(0))),
        mbid: optionalText,
      }),
    ),
    v.maxLength(MAX_TRACKS),
  ),
});

class PluginImportError extends Error {
  declare statusCode: 400 | 404 | 502;
  constructor(message: string, statusCode: PluginImportError["statusCode"] = 502) {
    super(message);
    this.statusCode = statusCode;
  }
}

const hostMatches = (host: string, allowed: string) =>
  host === allowed || host.endsWith(`.${allowed}`);

function acceptsUrl(hosts: string[], url: string) {
  const link = URL.parse(url);
  return (
    link?.protocol === "https:" &&
    !link.username &&
    !link.password &&
    hosts.some((host) => hostMatches(link.hostname, host))
  );
}

export function pluginAcceptsImportUrl(
  plugin: { manifest: { importList?: { hosts: string[] } | null }; disabled: string[] },
  url: string,
) {
  const importList = plugin.manifest.importList;
  if (!importList || plugin.disabled.includes("importList")) return false;
  return acceptsUrl(importList.hosts, url);
}

export function listPluginImportLists() {
  return activePlugins()
    .filter((plugin) => plugin.manifest.importList && isCapabilityOn(plugin, "importList"))
    .map((plugin) => ({
      pluginId: plugin.id,
      label: plugin.manifest.importList?.label ?? plugin.manifest.name,
      hosts: plugin.manifest.importList?.hosts ?? [],
      sync: plugin.manifest.importList?.sync ?? true,
    }));
}

export function pluginImportList(provider: string): ImportList | null {
  const pluginId = pluginIdFromSource(provider);
  const plugin = pluginId ? activePluginWith(pluginId, "importList") : null;
  const importList = plugin?.manifest.importList;
  if (!plugin || !importList) return null;
  return {
    label: importList.label,
    sync: importList.sync,
    fetch: async ({ externalId: url }) => {
      if (!acceptsUrl(importList.hosts, url))
        throw new PluginImportError(
          `${plugin.manifest.name} doesn't import links from ${URL.parse(url)?.hostname || "there"}`,
          400,
        );
      try {
        const playlist = await callPlugin(
          plugin,
          { path: "importList.fetch", input: { ...pluginInput(plugin), url } },
          playlistResult,
          FETCH_TIMEOUT_MS,
        );
        if (playlist.canonicalUrl && !acceptsUrl(importList.hosts, playlist.canonicalUrl))
          throw new PluginImportError(
            `${plugin.manifest.name} returned a playlist link outside its hosts`,
          );
        const tracks = playlist.tracks.flatMap((track) => normalizePlaylistTrack(track) ?? []);
        return {
          id: playlist.canonicalUrl ?? url,
          name: playlist.name,
          artworkUrl: playlist.artworkUrl ?? null,
          tracks,
          stats: {
            sourceItems: playlist.tracks.length,
            incomplete: playlist.tracks.length - tracks.length,
            duplicate: 0,
          },
        };
      } catch (error) {
        if (!(error instanceof PluginError)) throw error;
        throw new PluginImportError(`${plugin.manifest.name}: ${error.message}`);
      }
    },
  };
}
