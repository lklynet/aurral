import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as v from "valibot";
import { db, dbHelpers } from "../config/db-sqlite.ts";
import type { SettingsRow } from "../db/rows.ts";
import { http } from "../../lib/http.ts";
import { asAppError } from "../../lib/errors.ts";
import {
  DownloadFailedError,
  DownloadUnlistedError,
  DownloadSourceError,
  type AlbumQuery,
  type DownloadSource,
  type Upgrade,
  wholePercent,
} from "./download/downloadSource.ts";
import {
  buildUsenetSearchQueries,
  isAudioFile,
  isProwlarrMusicQuery,
  rankUsenetReleases,
} from "./downloadJobs/usenetReleaseSearch.ts";
import { createSearchResultCache } from "./downloadJobs/searchResultCache.ts";
import { trackSearchArtist } from "./downloadJobs/trackSearchQueries.ts";
import { getPathMappings, resolveLocalPath } from "./pathMappings.ts";
import { prowlarrClient } from "./prowlarrClient.ts";
import {
  classifyAdvertisedQuality,
  orderAdvertisedQualityCandidates,
} from "./qualityProfileModel.ts";
import { getQualityProfile } from "./qualityProfile.ts";
import { logger } from "./logger.ts";
import { IMPORTED_TAG, qbittorrentClient, tagList } from "./qbittorrentClient.ts";

type ProwlarrSearchRelease = Awaited<ReturnType<typeof prowlarrClient.search>>[number];

export const torrentSearches = createSearchResultCache<ProwlarrSearchRelease>();

const releaseData = v.object({
  downloadUrl: v.nullish(v.string()),
  magnetUrl: v.nullish(v.string()),
  seedRatio: v.optional(v.number()),
  seedMinutes: v.optional(v.number()),
});

const toReleaseData = (release: ProwlarrSearchRelease): v.InferInput<typeof releaseData> => ({
  downloadUrl: release.downloadUrl || null,
  magnetUrl: release.magnetUrl || null,
  seedRatio: release.seedRatio,
  seedMinutes: release.seedMinutes,
});

const BUSY_STATES = new Set(["checkingUP", "checkingDL", "checkingResumeData", "moving", "metaDL"]);
const FAILED_STATES = new Set(["error", "missingFiles"]);
const STOPPED_STATES = new Set(["stoppedUP", "pausedUP"]);
const METADATA_STOPPED_STATES = new Set(["stoppedDL", "pausedDL"]);
const downloading = (torrent: { progress: number; state: string }) =>
  torrent.progress < 1 || BUSY_STATES.has(torrent.state);
const REJECTED_TAG = "aurral-rejected";
const STALL_SECONDS = 60 * 60;
const MANUAL_RESULTS = 100;
const REOPEN_WAIT_MS = 5000;

// `time_active` doesn't count time in qBittorrent's queue, so a queued torrent waits for a slot.
// A torrent that seeded before a job asked for more of its files counts from `since`.
const stalled = (
  torrent: { progress: number; time_active: number; last_activity: number },
  since = 0,
) =>
  torrent.progress < 1 &&
  torrent.time_active >= STALL_SECONDS &&
  Date.now() / 1000 - Math.max(torrent.last_activity, since / 1000) >= STALL_SECONDS;
const keepOnDiscard = (torrent: {
  progress: number;
  downloaded: number;
  private?: boolean | null;
  tags: string;
}) =>
  torrent.progress >= 1 ||
  tagList(torrent.tags).includes(IMPORTED_TAG) ||
  (torrent.private === true && (torrent.downloaded > 0 || torrent.progress > 0));

const failure = (error: unknown) => asAppError(error)?.message || String(error);
const isDownloadTag = (tag: string) =>
  tag.startsWith("aurral-") && tag !== IMPORTED_TAG && tag !== REJECTED_TAG;
const downloadTags = (tags: string) => tagList(tags).filter(isDownloadTag);

// qBittorrent keeps tags after their last torrent goes away. Losing one must
// never lose the download or import that otherwise finished.
async function deleteDownloadTags(tags: string[]) {
  const unique = [...new Set(tags)];
  if (unique.length === 0) return;
  try {
    await qbittorrentClient.deleteTags(unique);
  } catch (error) {
    logger.warn("qbittorrent", "Could not remove qBittorrent download tags", {
      tags: unique,
      error: failure(error),
    });
  }
}

// Indexers often use the release's magnet link as its GUID, and one that lists
// many trackers outgrows a result ID. The magnet's exact topic (its info hash)
// identifies the same torrent and stays short.
function releaseId(guid: string | null | undefined) {
  if (!guid || !/^magnet:\?/i.test(guid)) return guid;
  return new URLSearchParams(guid.slice(guid.indexOf("?") + 1)).get("xt") || guid;
}

async function searchReleases(
  album: AlbumQuery,
  upgrade: Upgrade,
  denied: ReadonlySet<string>,
  secondaryTypes: string[] | undefined,
) {
  const indexers = await prowlarrClient.getEnabledTorrentIndexers();
  if (indexers.length === 0)
    throw new DownloadSourceError("Prowlarr has no torrent indexers turned on");
  const musicIndexers = indexers.filter((indexer) => indexer.musicSearch);
  const deniedIds = new Set([...denied].map((entry) => entry.toLowerCase()));
  const context = {
    artistName: album.artist,
    albumName: album.title,
    releaseTracks: album.tracks,
    secondaryTypes,
  };
  const queries = buildUsenetSearchQueries(context, {
    musicSearch: musicIndexers.length > 0,
    albumGrab: true,
  });
  const errors: unknown[] = [];
  for (const query of queries) {
    const releases = await torrentSearches
      .load(query, () =>
        prowlarrClient.search(
          query,
          isProwlarrMusicQuery(query)
            ? { protocol: "torrent", type: "music", indexers: musicIndexers }
            : { protocol: "torrent", indexers },
        ),
      )
      .catch((error: unknown) => {
        errors.push(error);
        return [];
      });
    const ranked = rankUsenetReleases(
      releases
        .filter((release) => release.seeders !== 0)
        .map((release) => ({
          ...release,
          downloadUrl: release.downloadUrl || release.magnetUrl || "",
        })),
      context,
      { protocol: "torrent" },
    )
      .filter((entry) => entry.releaseAdmissible && entry.resolvedAlbumName)
      // The quality sort below preserves this order within each tier.
      .sort((a, b) => (b.raw.release.seeders ?? 0) - (a.raw.release.seeders ?? 0));
    const ordered = orderAdvertisedQualityCandidates(ranked, {
      profile: getQualityProfile(),
      currentTier: upgrade?.currentTier ?? null,
      upgrade: upgrade !== null,
      readName: (entry) => entry.raw.release.title,
    }).filter((entry) => {
      const id = releaseId(entry.raw.release.guid) || String(entry.raw.downloadUrl);
      return !deniedIds.has(id.toLowerCase());
    });
    if (ordered.length > 0) return ordered;
  }
  if (errors.length > 0 && errors.length === queries.length) throw errors.at(-1);
  return [];
}

// Like Lidarr, Aurral fetches the torrent itself, so qBittorrent never needs
// to reach Prowlarr. Prowlarr links to a magnet through a redirect.
async function fetchTorrent(data: v.InferOutput<typeof releaseData>) {
  const link = data.downloadUrl || data.magnetUrl || "";
  if (link.startsWith("magnet:")) return { magnet: link };
  const response = await http.get(link, {
    responseType: "buffer",
    timeoutMs: 60000,
    okStatus: () => true,
  });
  const location = response.headers.location ?? "";
  if (location.startsWith("magnet:")) return { magnet: location };
  if (response.status !== 200 || !Buffer.isBuffer(response.data))
    throw new DownloadSourceError(`The indexer didn't return the torrent: HTTP ${response.status}`);
  return { file: response.data };
}

async function taggedTorrent(tag: string) {
  const [torrent] = await qbittorrentClient.torrentsTagged(tag);
  if (!torrent) throw new DownloadUnlistedError("qBittorrent no longer has the torrent");
  return torrent;
}

// Private trackers count missing files as a hit-and-run, so a private torrent
// downloads in full and Aurral remembers which files it picked to link only
// those. qBittorrent 4.6 doesn't report whether a torrent is private.
const KEPT_FILES_PREFIX = "qbittorrentKeptFiles:";
const keptFilesSchema = v.array(v.string());
const readKeptStmt = db.prepare<[string], Pick<SettingsRow, "value">>(
  "SELECT value FROM settings WHERE key = ?",
);
const saveKeptStmt = db.prepare<[string, string]>(
  "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
);
const dropKeptStmt = db.prepare<[string]>("DELETE FROM settings WHERE key = ?");

function readKeptFiles(tag: string) {
  const key = `${KEPT_FILES_PREFIX}${tag}`;
  return dbHelpers.readJSON(keptFilesSchema, readKeptStmt.get(key)?.value, key);
}

const saveKeptFiles = db.transaction((tag: string, paths: string[]) => {
  const existing = readKeptFiles(tag) ?? [];
  saveKeptStmt.run(
    `${KEPT_FILES_PREFIX}${tag}`,
    JSON.stringify([...new Set([...existing, ...paths])]),
  );
});

function dropKeptFiles(tag: string) {
  dropKeptStmt.run(`${KEPT_FILES_PREFIX}${tag}`);
}

const dropKeptFilesIfUnchanged = db.transaction((tag: string, linked: ReadonlySet<string>) => {
  const current = readKeptFiles(tag);
  if (!current || current.every((file) => linked.has(file))) {
    dropKeptStmt.run(`${KEPT_FILES_PREFIX}${tag}`);
    return true;
  }
  return false;
});

// The finished download stays in qBittorrent to seed. Aurral links the audio
// files it kept into the folder it gave the download, or copies them across
// disks. A private torrent downloaded in full still only links the files
// Aurral picked. Another job on the torrent may be reading a file that is
// already there, so it's left as it is.
async function linkAudioFiles(
  torrent: { hash: string; save_path: string },
  directory: string,
  kept: string[] | null,
) {
  const files = (await qbittorrentClient.torrentFiles(torrent.hash)).filter(
    (file) =>
      file.priority > 0 &&
      (!kept || kept.includes(file.name)) &&
      isAudioFile(file.name) &&
      !path.relative(directory, path.join(directory, file.name)).startsWith(".."),
  );
  if (files.length === 0) throw new DownloadSourceError("The torrent has no audio files");
  const mappings = getPathMappings("qbittorrent");
  for (const file of files) {
    const from = resolveLocalPath(`${torrent.save_path}/${file.name}`, mappings);
    const target = path.join(directory, file.name);
    const linked = await fs.stat(target).catch(() => null);
    if (linked && linked.size === file.size) continue;
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs
      .link(from, target)
      .catch(() => fs.copyFile(from, target))
      .catch((error: unknown) => {
        throw new DownloadFailedError(
          asAppError(error)?.code === "ENOENT"
            ? `Aurral can't find ${from}. Add a remote path mapping for qBittorrent.`
            : `Aurral couldn't copy ${from}: ${failure(error)}`,
        );
      });
  }
}

// qBittorrent still reports a finished torrent as complete for a moment after
// one of its skipped files is turned back on.
async function hasUnfinishedFiles(hash: string) {
  const files = await qbittorrentClient.torrentFiles(hash);
  return files.some((file) => file.priority > 0 && file.progress < 1);
}

// qBittorrent's seeding limit can stop a finished torrent again right after a
// start, which leaves a file that was just turned back on unfinished for good.
// Waiting until qBittorrent counts the torrent as unfinished prevents that.
async function waitUntilReopened(id: string) {
  const deadline = Date.now() + REOPEN_WAIT_MS;
  while (Date.now() < deadline) {
    const torrent = await taggedTorrent(id);
    if (torrent.progress < 1 || !(await hasUnfinishedFiles(torrent.hash))) return;
    await delay(250);
  }
}

async function linkCompletedTorrentFiles(
  id: string,
  torrent: Awaited<ReturnType<typeof taggedTorrent>>,
  directory: string,
) {
  const linked = new Set<string>();
  let linkedAny = false;
  let tagged = false;
  for (;;) {
    const kept = readKeptFiles(id);
    const pending = kept ? kept.filter((file) => !linked.has(file)) : null;
    const toLink = pending ? pending.filter(isAudioFile) : null;
    if (!toLink || toLink.length > 0 || !linkedAny) {
      await linkAudioFiles(torrent, directory, toLink);
      linkedAny = true;
    }
    for (const file of pending ?? []) linked.add(file);
    if (!tagged) {
      await qbittorrentClient.addTag(torrent.hash, IMPORTED_TAG);
      tagged = true;
    }
    if (!kept || dropKeptFilesIfUnchanged(id, linked)) return;
  }
}

function tierFormatPrefix(tier: string | null) {
  return tier ? (tier.split("-")[0]?.toUpperCase() ?? null) : null;
}

function toManualTorrentResult(release: ProwlarrSearchRelease, fallbackArtist: string) {
  const title = String(release.title || "").trim() || "Untitled release";
  const tier = classifyAdvertisedQuality(title);
  const downloadUrl = release.downloadUrl || null;
  const magnetUrl = release.magnetUrl || null;
  return {
    id: releaseId(release.guid) || downloadUrl || magnetUrl || title,
    title,
    artist: fallbackArtist || title,
    size: release.size > 0 ? release.size : null,
    seeders: release.seeders ?? null,
    indexer: release.indexer,
    format: tierFormatPrefix(tier),
    qualityTier: tier,
    data: toReleaseData(release),
  };
}

export const qbittorrentSource = {
  id: "qbittorrent",
  staging: "qbittorrent",
  manualInput: { label: "Search text", placeholder: "Artist and album" },
  albums: {
    async search(album, { upgrade, denied, release }) {
      const ranked = await searchReleases(album, upgrade, denied, release?.secondaryTypes).catch(
        (error: unknown) => {
          if (error instanceof DownloadSourceError) throw error;
          throw new DownloadSourceError(`Prowlarr search failed: ${failure(error)}`);
        },
      );
      return ranked.map(({ raw, resolvedAlbumName }) => ({
        id: releaseId(raw.release.guid) || String(raw.downloadUrl),
        title: String(resolvedAlbumName),
        artist: album.artist || raw.release.title,
        data: toReleaseData(raw.release),
      }));
    },
    async manualSearch(album, track, input?: string) {
      const indexers = await prowlarrClient.getEnabledTorrentIndexers().catch((error: unknown) => {
        throw new DownloadSourceError(`Prowlarr search failed: ${failure(error)}`);
      });
      if (indexers.length === 0)
        throw new DownloadSourceError("Prowlarr has no torrent indexers turned on");
      const query =
        String(input ?? "").trim() ||
        buildUsenetSearchQueries(track, { albumGrab: true })[0] ||
        [trackSearchArtist(track), track.albumName || track.trackName].filter(Boolean).join(" ");
      if (!query) throw new DownloadSourceError("Type a search text for this track");
      const releases = await prowlarrClient
        .search(query, { protocol: "torrent", indexers, limit: MANUAL_RESULTS })
        .catch((error: unknown) => {
          throw new DownloadSourceError(`Prowlarr search failed: ${failure(error)}`);
        });
      const fallbackArtist = String(album.artist || track.artistName || "").trim();
      return releases
        .slice()
        .sort((left, right) => (right.seeders ?? -1) - (left.seeders ?? -1))
        .map((release) => toManualTorrentResult(release, fallbackArtist));
    },
    async download({ result }) {
      const tag = `aurral-${randomUUID()}`;
      const data = v.parse(releaseData, result.data);
      const torrent = await fetchTorrent(data);
      let pending: string | null = null;
      try {
        pending = await qbittorrentClient.addTorrent(torrent, tag, data);
      } catch (error) {
        await deleteDownloadTags([tag]);
        throw error;
      }
      if (pending !== tag) await deleteDownloadTags([tag]);
      if (!pending) throw new DownloadSourceError("qBittorrent didn't add the torrent");
      return { pending };
    },
    files: {
      async list(id) {
        const [torrent] = await qbittorrentClient.torrentsTagged(id);
        const files = torrent ? await qbittorrentClient.torrentFiles(torrent.hash) : [];
        return files.length > 0 ? files.map(({ name, size }) => ({ path: name, size })) : null;
      },
      // A private torrent downloads everything so the tracker sees a complete
      // download; the files Aurral doesn't pick are only skipped for public
      // torrents. qBittorrent 4.6 leaves `private` out, so it behaves like a
      // public torrent. A job that joins a torrent turns on its own files and
      // leaves the rest, which another job may want or already imported.
      async keep({ id, paths, shared = false }) {
        const torrent = await taggedTorrent(id);
        const imported = tagList(torrent.tags).includes(IMPORTED_TAG);
        if (torrent.private === true || imported) saveKeptFiles(id, paths);
        const files = await qbittorrentClient.torrentFiles(torrent.hash);
        const maySkipFiles = torrent.private !== true && !shared && !imported;
        if (maySkipFiles && !files.some((file) => file.size > 0 && paths.includes(file.name))) {
          throw new DownloadFailedError("The torrent has no selected files");
        }
        const reopened = files.filter((file) => file.priority === 0 && paths.includes(file.name));
        await qbittorrentClient.wantFiles(
          torrent.hash,
          reopened.map((file) => file.index),
        );
        if (maySkipFiles) {
          await qbittorrentClient.skipFiles(
            torrent.hash,
            files.filter((file) => !paths.includes(file.name)).map((file) => file.index),
          );
        }
        if (reopened.length > 0) await waitUntilReopened(id);
        await qbittorrentClient.startTorrent(torrent.hash);
      },
    },
  },
  async inFlight(ids) {
    const listed = new Map(
      (await qbittorrentClient.torrents())
        .filter(
          (torrent) =>
            !FAILED_STATES.has(torrent.state) &&
            !METADATA_STOPPED_STATES.has(torrent.state) &&
            !STOPPED_STATES.has(torrent.state) &&
            !stalled(torrent) &&
            downloading(torrent),
        )
        .flatMap((torrent) =>
          tagList(torrent.tags).map((tag) => [tag, wholePercent(torrent.progress, 1)] as const),
        ),
    );
    return new Map(ids.flatMap((id) => (listed.has(id) ? [[id, listed.get(id) ?? null]] : [])));
  },
  async status({ id, directory, since }) {
    const torrent = await taggedTorrent(id);
    if (FAILED_STATES.has(torrent.state))
      throw new DownloadSourceError(`qBittorrent stopped the torrent: ${torrent.state}`);
    // With no wanted bytes qBittorrent can report stoppedUP at 0% and stop its active clock.
    if (STOPPED_STATES.has(torrent.state) && torrent.progress < 1) {
      const files = await qbittorrentClient.torrentFiles(torrent.hash);
      if (files.length > 0 && !files.some((file) => file.priority > 0 && file.size > 0)) {
        throw new DownloadFailedError("The torrent has no selected files");
      }
    }
    if (stalled(torrent, since))
      throw new DownloadFailedError("qBittorrent received no data for an hour");
    if (downloading(torrent) || (await hasUnfinishedFiles(torrent.hash))) return { done: false };
    await linkCompletedTorrentFiles(id, torrent, directory);
    return { done: true };
  },
  // A finished download Aurral didn't import keeps seeding until qBittorrent's
  // seeding limit stops it, like an imported one: private trackers count a
  // download removed minutes after it finished as a hit-and-run. An unfinished
  // private torrent that already downloaded data stays for the same reason.
  async discard(id) {
    try {
      const torrents = await qbittorrentClient.torrentsTagged(id);
      for (const torrent of torrents.filter(keepOnDiscard)) {
        await qbittorrentClient.addTag(torrent.hash, REJECTED_TAG);
        if (torrent.progress < 1 && torrent.private !== true) {
          // Aurral imported other files from it, which keep seeding.
          const files = await qbittorrentClient.torrentFiles(torrent.hash);
          await qbittorrentClient.skipFiles(
            torrent.hash,
            files.filter((file) => file.progress < 1).map((file) => file.index),
          );
        } else if (torrent.progress < 1) {
          logger.info("qbittorrent", "Left unfinished private torrent in qBittorrent to seed", {
            hash: torrent.hash,
            name: torrent.name,
            progress: torrent.progress,
            downloaded: torrent.downloaded,
          });
        }
      }
      await qbittorrentClient.deleteTorrents(
        torrents.filter((torrent) => !keepOnDiscard(torrent)).map((torrent) => torrent.hash),
      );
    } finally {
      dropKeptFiles(id);
      await deleteDownloadTags([id]);
    }
  },
} satisfies DownloadSource;

// As in Lidarr, qBittorrent stops a torrent at its seeding limit, and Aurral
// then removes it. Only a finished torrent Aurral took its files from, or
// finished and didn't use, is marked, so a download still in progress is
// never removed.
async function removeOrphanedDownloadTags() {
  try {
    // Read the tags first: a download added during the cleanup appears in the
    // torrent list and keeps its tag until the next run at worst.
    const tags = await qbittorrentClient.tags();
    const torrents = await qbittorrentClient.torrents();
    const carried = new Set(torrents.flatMap((torrent) => tagList(torrent.tags)));
    await deleteDownloadTags(tags.filter((tag) => isDownloadTag(tag) && !carried.has(tag)));
  } catch (error) {
    logger.warn("qbittorrent", "Could not clean up qBittorrent download tags", {
      error: failure(error),
    });
  }
}

export async function removeSeededTorrents() {
  if (!qbittorrentClient.isConfigured()) return;
  const hashes = new Set<string>();
  const trackedTags = new Set<string>();
  for (const tag of [IMPORTED_TAG, REJECTED_TAG])
    for (const torrent of await qbittorrentClient.torrentsTagged(tag))
      if (torrent.progress >= 1 && STOPPED_STATES.has(torrent.state)) {
        hashes.add(torrent.hash);
        for (const downloadTag of downloadTags(torrent.tags)) trackedTags.add(downloadTag);
      }
  await qbittorrentClient.deleteTorrents([...hashes]);
  await deleteDownloadTags([...trackedTags]);
  await removeOrphanedDownloadTags();
}
