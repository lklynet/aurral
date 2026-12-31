import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";
import { asAppError } from "../../lib/errors.ts";
import {
  DownloadFailedError,
  DownloadUnlistedError,
  DownloadSourceError,
  type AlbumQuery,
  type DownloadSource,
  type ResolvedTrack,
  type Upgrade,
} from "./download/downloadSource.ts";
import { getDownloadClient, getUsenetClient } from "./download/downloadClientSettings.ts";
import { enqueueSystemTask } from "./jobs/systemTasks.ts";
import { createSearchResultCache } from "./downloadJobs/searchResultCache.ts";
import type { ReleaseManifest } from "./releaseManifest.ts";
import {
  buildUsenetSearchQueries,
  isAudioFile,
  isProwlarrMusicQuery,
  rankUsenetReleases,
  selectRankedUsenetCandidates,
  type UsenetRelease,
  type UsenetSearchContext,
} from "./downloadJobs/usenetReleaseSearch.ts";
import { logger } from "./logger.ts";
import { getPathMappings, resolveLocalPath } from "./pathMappings.ts";
import { mergeSearchResults } from "./pipelineHelpers.ts";
import { prowlarrClient } from "./prowlarrClient.ts";
import {
  classifyAdvertisedQuality,
  orderAdvertisedQualityCandidates,
} from "./qualityProfileModel.ts";
import { getQualityProfile } from "./qualityProfile.ts";
import { releaseIdentity } from "./tidarrClient.ts";
import { isUsenetClientKey, type NzbSourceId } from "./usenetClientCommon.ts";

const MIN_CANDIDATES = 2;
const MAX_CANDIDATES = 5;
const MANUAL_RESULTS = 100;
const SKIPPED_FOLDERS = new Set(["__macosx", ".sync", ".ds_store"]);

const searchResults = createSearchResultCache<UsenetRelease>();

const releaseData = v.object({
  guid: v.nullish(v.string()),
  title: v.string(),
  downloadUrl: v.pipe(v.string(), v.minLength(1)),
  indexerId: v.nullish(v.number()),
  indexer: v.nullish(v.string()),
  score: v.optional(v.number()),
});

type HistoryItem = {
  Status?: string | null;
  status?: string | null;
  FinalDir?: string | null;
  DestDir?: string;
  storage?: string | null;
  path?: string | null;
  folder?: string | null;
  dir?: string | null;
};

const failure = (error: unknown) => asAppError(error)?.message || String(error);

function missingDownloadPath(error: unknown) {
  const code = asAppError(error)?.code;
  if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  return null;
}

const releaseKey = (release: UsenetRelease) =>
  [release.guid, release.downloadUrl, release.indexerId, release.title]
    .map((entry) =>
      String(entry || "")
        .trim()
        .toLowerCase(),
    )
    .join("\0");

function historyState(item: HistoryItem) {
  const status = String(item.Status || item.status || "").toUpperCase();
  if (["SUCCESS", "WARNING", "COMPLETED"].some((state) => status.startsWith(state)))
    return "success";
  if (["FAILED", "FAILURE", "DELETED"].some((state) => status.startsWith(state))) return "failed";
  return "pending";
}

async function audioFilesUnder(root: string, depth = 0): Promise<string[]> {
  if (depth > 7) return [];
  const entries =
    (await fs.readdir(root, { withFileTypes: true }).catch(missingDownloadPath)) ?? [];
  const files = entries
    .filter((entry) => entry.isFile() && isAudioFile(entry.name))
    .map((entry) => path.join(root, entry.name));
  for (const entry of entries) {
    if (entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name.toLowerCase()))
      files.push(...(await audioFilesUnder(path.join(root, entry.name), depth + 1)));
  }
  return files;
}

async function audioFilesAt(root: string) {
  const stat = await fs.stat(root).catch(missingDownloadPath);
  if (stat?.isDirectory()) return audioFilesUnder(root);
  return stat?.isFile() && isAudioFile(root) ? [root] : [];
}

// The audio files of a finished download, each with its place under the
// download's folder, so the discs of an album keep their own folders.
export async function downloadedAudioFiles(item: HistoryItem, clientKey: string) {
  const mappings = getPathMappings(clientKey);
  const roots = new Set(
    [item.FinalDir, item.DestDir, item.storage, item.path, item.folder, item.dir]
      .map((value) => String(value || "").trim())
      .filter(Boolean)
      .map((value) => path.resolve(resolveLocalPath(value, mappings))),
  );
  const found = new Map<string, string>();
  let unreadable: unknown;
  for (const root of roots) {
    const files = await audioFilesAt(root).catch((error: unknown) => {
      unreadable ??= error;
      return [];
    });
    for (const file of files)
      if (!found.has(file)) found.set(file, path.relative(root, file) || path.basename(file));
  }
  if (!found.size && unreadable) throw unreadable;
  return [...found].map(([file, name]) => ({ file, name }));
}

// Like qBittorrent, Aurral links the files into the folder it gave the
// download, or copies them across disks, and the client lets go of its copy.
async function handOver(item: HistoryItem, clientKey: string, directory: string) {
  const files = await downloadedAudioFiles(item, clientKey);
  if (files.length === 0 && clientKey === "sabnzbd") {
    const storage = item.storage && resolveLocalPath(item.storage, getPathMappings(clientKey));
    if (!storage || !(await fs.stat(storage).catch(missingDownloadPath)))
      throw new Error("SABnzbd completed download path is unavailable");
  }
  for (const { file, name } of files) {
    const target = path.join(directory, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.link(file, target).catch(async (error: unknown) => {
      if (asAppError(error)?.code !== "EEXIST") await fs.copyFile(file, target);
    });
  }
  return files.length;
}

function pendingDownload(id: string) {
  const at = id.indexOf(":");
  const key = id.slice(0, at);
  const nzbId = id.slice(at + 1);
  if (at < 1 || !nzbId || !(key === "tidarr" || isUsenetClientKey(key)))
    throw new DownloadSourceError("this isn't one of its downloads");
  return { client: getUsenetClient(key), nzbId };
}

async function queueState({ client, nzbId }: ReturnType<typeof pendingDownload>) {
  if (client.key === "nzbget") return (await client.getQueueItem(nzbId)) ? "waiting" : null;
  const slot = await client.getQueueItem(nzbId);
  if (!slot) return null;
  return (await client.needsPassword(slot)) ? "locked" : "waiting";
}

const cleanupFingerprint = (value: string) => createHash("sha256").update(value).digest("hex");

export async function retrySabnzbdCleanup(nzbId: string, server: string, storage: string) {
  const client = getDownloadClient("sabnzbd");
  if (cleanupFingerprint(client._getSettings().url) !== server) return;
  if (!client.isConfigured()) throw new Error("SABnzbd is not configured");
  const item = await client.getHistoryItem(nzbId);
  if (
    !item ||
    historyState(item) !== "success" ||
    cleanupFingerprint(item.storage ?? "") !== storage
  )
    return;
  if (!(await client.deleteHistoryItem(nzbId, { deleteFiles: true, historyItem: item }))) {
    throw new Error("SABnzbd did not confirm removal of the completed download");
  }
}

async function cleanHandedOverDownload(
  { client, nzbId }: ReturnType<typeof pendingDownload>,
  item: HistoryItem,
) {
  const server = client.key === "sabnzbd" ? cleanupFingerprint(client._getSettings().url) : null;
  const removed = await client
    .deleteHistoryItem(nzbId, { deleteFiles: true, historyItem: item })
    .catch((error: unknown) => {
      logger.warn("usenet", `Could not remove the ${client.key} history item`, {
        nzbId,
        reason: failure(error),
      });
      return false;
    });
  if (removed || !server || !item.storage) return;
  enqueueSystemTask(
    { kind: "sabnzbd-cleanup", nzbId, server, storage: cleanupFingerprint(item.storage) },
    { dedupeKey: `sabnzbd-cleanup:${server}:${nzbId}`, delayMs: 120_000 },
  );
}

const releaseTypes = (manifest: ReleaseManifest | null) => manifest?.secondaryTypes;

function nzbSource(id: NzbSourceId) {
  const tidarr = id === "tidarr";
  const label = tidarr ? "Tidarr" : "Usenet";
  const searchLabel = tidarr ? "Tidarr" : "Prowlarr";
  const Failed = tidarr ? DownloadSourceError : DownloadFailedError;

  async function search(
    album: AlbumQuery,
    {
      upgrade,
      track,
      denied,
      release: manifest,
    }: {
      upgrade: Upgrade;
      track: ResolvedTrack | null;
      denied: ReadonlySet<string>;
      release: ReleaseManifest | null;
    },
  ) {
    const albumGrab = !track;
    // A live album's releases say "(Live)"; only the release record says the album is live.
    const context: UsenetSearchContext = {
      ...(track ?? {
        artistName: album.artist,
        albumName: album.title,
        albumTrackCount: album.tracks.length || null,
        releaseTracks: album.tracks,
      }),
      secondaryTypes: releaseTypes(manifest),
    };
    const indexers = tidarr
      ? []
      : (await prowlarrClient.getEnabledUsenetIndexers().catch(() => [])).filter(
          (indexer) => indexer.musicSearch,
        );
    const run = (query: string) => {
      if (tidarr) return getDownloadClient("tidarr").search(query);
      if (isProwlarrMusicQuery(query)) {
        return prowlarrClient.search(query, { type: "music", indexers });
      }
      return prowlarrClient.search(query);
    };
    const quality = {
      profile: getQualityProfile(),
      currentTier: upgrade?.currentTier ?? null,
      upgrade: upgrade !== null,
      readName: (entry: { raw: { release: UsenetRelease } }) => entry.raw.release.title,
    };
    // A release is the exact tracklist, so an album with another track count cannot fill it.
    const trackCount = albumGrab ? album.tracks.length : 0;
    const allowed = (release: UsenetRelease) =>
      !denied.has(releaseIdentity(release.guid)) &&
      (!trackCount || release.tracks == null || release.tracks === trackCount);
    const found: UsenetRelease[] = [];
    const seen = new Set<string>();
    let lastError = "";
    // Tidarr lists an album once per quality, and every listing downloads as the same item.
    const ordered = () => {
      const identities = new Set<string>();
      return orderAdvertisedQualityCandidates(
        rankUsenetReleases(found, context).filter(
          (entry) => entry.releaseAdmissible && (!albumGrab || entry.resolvedAlbumName),
        ),
        quality,
      ).filter((entry) => {
        const identity = releaseIdentity(entry.raw.release.guid);
        if (identities.has(identity)) return false;
        if (identity) identities.add(identity);
        return true;
      });
    };
    const fetchQueryReleases = async (query: string) => {
      try {
        return await searchResults.load(`${id}\0${query}`, () => run(query));
      } catch (error) {
        lastError = failure(error);
        logger.warn("usenet", `${searchLabel} search failed`, { query, error: lastError });
        return [];
      }
    };
    for (const query of buildUsenetSearchQueries(context, {
      musicSearch: indexers.length > 0,
      albumGrab,
    })) {
      if (ordered().length >= MIN_CANDIDATES) break;
      const releases = await fetchQueryReleases(query);
      mergeSearchResults(found, seen, releases.filter(allowed), releaseKey);
    }
    const candidates = selectRankedUsenetCandidates(ordered(), MAX_CANDIDATES);
    if (candidates.length === 0 && lastError && found.length === 0)
      throw new DownloadSourceError(`${searchLabel} search failed: ${lastError}`);
    return candidates.map(({ raw, score, resolvedAlbumName }) =>
      albumResult(raw.release, resolvedAlbumName, album.artist || context.artistName, score),
    );
  }

  return {
    id,
    staging: id,
    manualInput: { label: "Search text", placeholder: "Artist and album" },
    albums: {
      search,
      async manualSearch(album, track, input?: string) {
        const query = input || buildUsenetSearchQueries(track)[0];
        if (!query) throw new DownloadSourceError("Type a search text for this track");
        const releases = tidarr
          ? await getDownloadClient("tidarr").search(query)
          : await prowlarrClient.search(query, { limit: MANUAL_RESULTS });
        return releases.map((release) =>
          albumResult(release, null, album.artist || track.artistName, 0),
        );
      },
      async download({ result, directory }) {
        const parsed = v.safeParse(releaseData, result.data);
        if (!parsed.success) throw new DownloadSourceError("No Usenet release URL available");
        const release = parsed.output;
        const indexerClient = tidarr
          ? null
          : prowlarrClient.getIndexerDownloadClient(release.indexerId);
        const client = tidarr ? getDownloadClient("tidarr") : getUsenetClient(indexerClient);
        if (indexerClient && !client.isConfigured())
          throw new DownloadSourceError(`${client.name} is not set up`);
        try {
          const nzb = tidarr
            ? await getDownloadClient("tidarr").fetchNzb(release.guid)
            : await prowlarrClient.downloadNzb(release.downloadUrl, release);
          const { nzbId } = await client.appendNzb({
            name: release.title,
            content: nzb,
            dupeKey: `aurral-${path.basename(directory)}`,
            dupeScore: release.score ?? 0,
          });
          return { pending: `${client.key}:${nzbId}` };
        } catch (error) {
          logger.warn("usenet", "Usenet release could not be sent to the download client", {
            client: client.key,
            releaseTitle: release.title,
            error: failure(error),
          });
          throw new DownloadSourceError(failure(error));
        }
      },
    },
    // A queued, paused, slow, or post-processing download keeps waiting like
    // it would in Lidarr, unless SABnzbd paused it for a password. One that
    // left both the queue and the history is gone, read twice because a
    // download moves from one to the other.
    async status({ id: pendingId, directory }) {
      const { client, nzbId } = pendingDownload(pendingId);
      let item: HistoryItem | null = await client.getHistoryItem(nzbId);
      if (!item) {
        const queued = await queueState({ client, nzbId });
        if (queued === "locked")
          throw new Failed(`${label} download failed: the release needs a password`);
        if (queued) return { done: false };
        item = await client.getHistoryItem(nzbId);
        if (!item)
          throw new DownloadUnlistedError(`The ${label} download left the download client`);
      }
      const state = historyState(item);
      if (state === "pending") return { done: false };
      if (state === "failed")
        throw new Failed(`${label} download failed: ${item.Status || item.status || "failed"}`);
      const files = await handOver(item, client.key, directory);
      await cleanHandedOverDownload({ client, nzbId }, item);
      if (files === 0)
        throw new DownloadSourceError(`${label} download completed without audio files`);
      return { done: true };
    },
    // A download is in flight while its client's queue lists it. One that
    // left the queue finished, failed or is post-processing, and `status`
    // tells which. A client that can't be listed names none of its downloads.
    async inFlight(ids) {
      const clientKey = (id: string) => id.slice(0, Math.max(0, id.indexOf(":")));
      const byClient = Map.groupBy(
        ids.filter((id) => clientKey(id) === "tidarr" || isUsenetClientKey(clientKey(id))),
        clientKey,
      );
      const named = await Promise.all(
        [...byClient].map(async ([key, group]) => {
          const queued = await getUsenetClient(key)
            .queued()
            .catch(() => new Map<string, number | null>());
          return group.flatMap((id) => {
            const nzbId = id.slice(key.length + 1);
            return queued.has(nzbId) ? [[id, queued.get(nzbId) ?? null] as const] : [];
          });
        }),
      );
      return new Map(named.flat());
    },
    // A download Aurral no longer wants leaves the client with its files.
    // Removal counts only once the client confirms it or no longer lists it.
    async discard(pendingId) {
      const { client, nzbId } = pendingDownload(pendingId);
      if (!client.isConfigured()) throw new Error(`${client.name} is not configured`);
      for (const [remove, lookup] of [
        [() => client.deleteQueueItem(nzbId), () => client.getQueueItem(nzbId)],
        [
          () => client.deleteHistoryItem(nzbId, { deleteFiles: true }),
          () => client.getHistoryItem(nzbId),
        ],
      ] satisfies [() => Promise<unknown>, () => Promise<unknown>][]) {
        if (!(await remove()) && (await lookup()))
          throw new Error(`${client.name} did not confirm item removal`);
      }
    },
  } satisfies DownloadSource;
}

type UsenetAlbumResult = {
  id: string;
  title: string;
  artist: string;
  trackCount: number | null;
  size?: number | null;
  indexer?: string | null;
  format?: string | null;
  qualityTier?: string | null;
  data: {
    guid: string | null;
    title: string;
    downloadUrl: string;
    indexerId: number | null;
    indexer: string | null;
    score: number;
  };
};

function tierFormatName(tier: string | null) {
  return tier ? (tier.split("-")[0]?.toUpperCase() ?? null) : null;
}

function releaseDataPayload(release: UsenetRelease, title: string, score: number) {
  return {
    guid: release.guid ?? null,
    title,
    downloadUrl: release.downloadUrl ?? "",
    indexerId: release.indexerId ?? null,
    indexer: release.indexer ?? null,
    score,
  };
}

function albumResult(
  release: UsenetRelease,
  album: string | null,
  artist: string | null | undefined,
  score: number,
): UsenetAlbumResult {
  const title = String(release.title || "").trim();
  const tier = classifyAdvertisedQuality(title);
  const data = releaseDataPayload(release, title, score);
  return {
    id: releaseIdentity(release.guid) || data.downloadUrl || title,
    title: album || title,
    artist: String(artist || "").trim() || title,
    trackCount: release.tracks ?? null,
    size: release.size ?? null,
    indexer: data.indexer,
    format: tierFormatName(tier),
    qualityTier: tier,
    data,
  };
}

export const usenetSource = nzbSource("usenet");
export const tidarrSource = nzbSource("tidarr");

const legacyStep = v.looseObject({
  phase: v.string(),
  nzbId: v.nullish(v.union([v.string(), v.number()])),
  downloadClient: v.nullish(v.string()),
  manualDownloadClient: v.nullish(v.string()),
  candidates: v.nullish(v.array(v.looseObject({ raw: v.unknown() }))),
});

// A step queued before Usenet used the download source contract searches
// again, and the download it started leaves the client.
export async function removeLegacyUsenetDownload(payload: unknown) {
  const step = v.safeParse(legacyStep, payload);
  if (!step.success || step.output.phase === "search") return false;
  const { nzbId, candidates } = step.output;
  const releases = (candidates ?? []).some(
    ({ raw }) => typeof raw === "object" && raw !== null && "release" in raw,
  );
  if (nzbId == null && !releases) return false;
  if (nzbId != null) {
    const client = getUsenetClient(
      step.output.downloadClient || step.output.manualDownloadClient || null,
    );
    for (const remove of [
      () => client.deleteQueueItem(nzbId),
      () => client.deleteHistoryItem(nzbId, { deleteFiles: true }),
    ])
      await remove().catch((error: unknown) =>
        logger.warn("usenet", "Could not remove a download started before an update", {
          nzbId,
          reason: failure(error),
        }),
      );
  }
  return true;
}
