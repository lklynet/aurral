import * as v from "valibot";
import { isSameCoreAlbum } from "../trackMatching/nativeMatcher.ts";
import {
  albumDownloadResult,
  albumResults,
  DownloadSourceError,
  DownloadUnlistedError,
  fileResults,
  searchResults,
  statusResult,
  trackDownloadResult,
  type AlbumQuery,
  type DownloadSource,
  type ResolvedTrack,
  type Upgrade,
} from "../download/downloadSource.ts";
import {
  processSourcePipelinePayload,
  trackQuery,
  type SourceHelpers,
  type SourcePayload,
} from "../download/sourcePipeline.ts";
import { downloadTracker } from "../downloadJobs/downloadTracker.ts";
import { callPlugin, PluginError } from "./pluginHost.ts";
import {
  activePluginWith,
  pluginIdFromSource,
  pluginInput,
  PLUGIN_SOURCE_PREFIX,
  type InstalledPlugin,
} from "./pluginStore.ts";

const SEARCH_TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const STATUS_TIMEOUT_MS = 60_000;

function pluginSource(plugin: InstalledPlugin): DownloadSource {
  const call = async <Schema extends v.GenericSchema>(
    path: string,
    input: Record<string, unknown>,
    output: Schema,
    timeoutMs: number,
    options?: { logFailures: boolean },
  ) => {
    try {
      return await callPlugin(
        plugin,
        { path, input: { ...pluginInput(plugin), ...input } },
        output,
        timeoutMs,
        options,
      );
    } catch (error) {
      if (error instanceof PluginError) throw new DownloadSourceError(error.message);
      throw error;
    }
  };
  const manifest = plugin.manifest.downloadSource;
  const searchAlbum = (album: AlbumQuery, upgrade: Upgrade, input?: string) =>
    call(
      "downloadSource.searchAlbum",
      { album, upgrade, ...(input && { input }) },
      albumResults,
      SEARCH_TIMEOUT_MS,
    );
  const searchTrack = (track: ResolvedTrack, upgrade: Upgrade, input?: string) =>
    call(
      "downloadSource.search",
      { track: trackQuery(track), upgrade, ...(input && { input }) },
      searchResults,
      SEARCH_TIMEOUT_MS,
    );
  return {
    id: `${PLUGIN_SOURCE_PREFIX}${plugin.id}`,
    staging: `plugins/${plugin.id}`,
    ...(manifest?.input && { manualInput: manifest.input }),
    ...(manifest?.tracks !== false && {
      tracks: {
        search: (track, { upgrade }) => searchTrack(track, upgrade),
        manualSearch: (track, input) => searchTrack(track, null, input),
        download: ({ result, directory }) =>
          call(
            "downloadSource.download",
            { result, directory },
            trackDownloadResult,
            DOWNLOAD_TIMEOUT_MS,
            { logFailures: false },
          ),
      },
    }),
    ...(manifest?.albums === true && {
      albums: {
        search: async (album, { upgrade, release }) => {
          const titles = [album.title, release?.groupTitle].filter(Boolean);
          return (await searchAlbum(album, upgrade)).filter((result) =>
            titles.some((title) => isSameCoreAlbum(result.title, title)),
          );
        },
        manualSearch: (album, _track, input) => searchAlbum(album, null, input),
        download: ({ result, album, directory }) =>
          call(
            "downloadSource.downloadAlbum",
            { result, album, directory },
            albumDownloadResult,
            DOWNLOAD_TIMEOUT_MS,
            { logFailures: false },
          ),
        ...(manifest.files && {
          files: {
            list: (id) => call("downloadSource.listFiles", { id }, fileResults, STATUS_TIMEOUT_MS),
            keep: async (input) => {
              await call("downloadSource.keepFiles", input, v.unknown(), STATUS_TIMEOUT_MS);
            },
          },
        }),
      },
    }),
    // A plugin's error doesn't say whether its client just hasn't listed the download yet.
    status: ({ id, directory }) =>
      call("downloadSource.status", { id, directory }, statusResult, STATUS_TIMEOUT_MS, {
        logFailures: false,
      }).catch((error: unknown) => {
        throw error instanceof DownloadSourceError
          ? new DownloadUnlistedError(error.message)
          : error;
      }),
    discard: async (id) => {
      await call("downloadSource.discard", { id }, v.unknown(), STATUS_TIMEOUT_MS);
    },
  };
}

export function pluginDownloadSource(sourceId: string | null | undefined) {
  const id = pluginIdFromSource(sourceId);
  const plugin = id ? activePluginWith(id, "downloadSource") : null;
  return plugin?.manifest.downloadSource ? pluginSource(plugin) : null;
}

export async function processPluginPipelinePayload(payload: SourcePayload, helpers: SourceHelpers) {
  const source = pluginDownloadSource(payload.source);
  if (!source) {
    const job = downloadTracker.getJob(payload.jobId);
    return job ? helpers.failOrTryNextSource(payload, job, "The plugin is turned off") : null;
  }
  return processSourcePipelinePayload(payload, source, helpers);
}
