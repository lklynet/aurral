import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as v from "valibot";
import { dbOps } from "../db/helpers/settings.ts";
import { http } from "../../lib/http.ts";
import { asAppError } from "../../lib/errors.ts";
import {
  DownloadFailedError,
  DownloadSourceError,
  type AlbumQuery,
  type DownloadSource,
  type Upgrade,
} from "./download/downloadSource.ts";
import {
  buildUsenetSearchQueries,
  isAudioFile,
  isProwlarrMusicQuery,
  rankUsenetReleases,
} from "./downloadJobs/usenetReleaseSearch.ts";
import { getPathMappings, resolveLocalPath } from "./pathMappings.ts";
import { prowlarrClient } from "./prowlarrClient.ts";
import { orderAdvertisedQualityCandidates } from "./qualityProfileModel.ts";
import { getQualityProfile } from "./qualityProfile.ts";
import { qbittorrentClient } from "./qbittorrentClient.ts";
import { markAcquiredReleaseCompleted, recordAcquiredRelease } from "./acquiredReleases.ts";

const releaseData = v.object({
  downloadUrl: v.nullish(v.string()),
  magnetUrl: v.nullish(v.string()),
});

const BUSY_STATES = new Set(["checkingUP", "checkingDL", "checkingResumeData", "moving", "metaDL"]);
const FAILED_STATES = new Set(["error", "missingFiles"]);
const STOPPED_STATES = new Set(["stoppedUP", "pausedUP"]);
const IMPORTED_TAG = "aurral-imported";
const REJECTED_TAG = "aurral-rejected";

const failure = (error: unknown) => asAppError(error)?.message || String(error);

async function searchReleases(album: AlbumQuery, upgrade: Upgrade) {
  const indexers = await prowlarrClient.getEnabledTorrentIndexers();
  if (indexers.length === 0)
    throw new DownloadSourceError("Prowlarr has no torrent indexers turned on");
  const musicIndexers = indexers.filter((indexer) => indexer.musicSearch);
  const context = {
    artistName: album.artist,
    albumName: album.title,
    releaseTracks: album.tracks,
  };
  const queries = buildUsenetSearchQueries(context, {
    musicSearch: musicIndexers.length > 0,
    albumGrab: true,
  });
  const errors: unknown[] = [];
  for (const query of queries) {
    const releases = await prowlarrClient
      .search(
        query,
        isProwlarrMusicQuery(query)
          ? { protocol: "torrent", type: "music", indexers: musicIndexers }
          : { protocol: "torrent", indexers },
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
  if (!torrent) throw new DownloadSourceError("qBittorrent no longer has the torrent");
  return torrent;
}

// Minimal bencode reading, enough for a torrent's file list.
function bencodeDecode(buffer: Buffer, start = 0): [unknown, number] {
  const char = buffer[start];
  if (char === 0x69) {
    const end = buffer.indexOf(0x65, start);
    return [Number(buffer.slice(start + 1, end).toString()), end + 1];
  }
  if (char === 0x6c) {
    const value: unknown[] = [];
    let index = start + 1;
    while (buffer[index] !== 0x65) {
      const [item, next] = bencodeDecode(buffer, index);
      value.push(item);
      index = next;
    }
    return [value, index + 1];
  }
  if (char === 0x64) {
    const value: Record<string, unknown> = {};
    let index = start + 1;
    while (buffer[index] !== 0x65) {
      const [key, keyNext] = bencodeDecode(buffer, index);
      const [item, next] = bencodeDecode(buffer, keyNext);
      value[String(key)] = item;
      index = next;
    }
    return [value, index + 1];
  }
  const colon = buffer.indexOf(0x3a, start);
  const length = Number(buffer.slice(start, colon).toString());
  return [buffer.slice(colon + 1, colon + 1 + length), colon + 1 + length];
}

// The audio files a .torrent holds as [basename, byte size] pairs, so a
// download Aurral already finished can stand in for another upload of the same
// album. Names alone can't establish that: an unrelated torrent whose files
// share basenames would take this one's place, so sizes must match too.
function torrentAudioFiles(file: Buffer): [string, number][] | null {
  try {
    const [decoded] = bencodeDecode(file);
    const info = (
      decoded as {
        info?: {
          name?: unknown;
          length?: unknown;
          files?: { path?: unknown[]; length?: unknown }[];
        };
      }
    )?.info;
    if (!info) return null;
    const files = Array.isArray(info.files)
      ? info.files
          .map(
            (entry) =>
              [String(entry?.path?.at(-1) ?? ""), Number(entry?.length ?? -1)] as [string, number],
          )
          .filter(([name]) => isAudioFile(name))
      : [[String(info.name || ""), Number(info.length ?? -1)] as [string, number]].filter(
          ([name]) => isAudioFile(name),
        );
    return files
      .map(([name, size]) => [name.toLowerCase(), size] as [string, number])
      .sort((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1]);
  } catch {
    return null;
  }
}

// The end offset of the bencode value starting at `start`, so the raw bytes
// of the info dict can be hashed without re-encoding them.
function bencodeValueEnd(buffer: Buffer, start: number): number {
  const char = buffer[start];
  if (char === 0x69) return buffer.indexOf(0x65, start) + 1;
  if (char === 0x6c || char === 0x64) {
    let index = start + 1;
    while (buffer[index] !== 0x65) {
      index = bencodeValueEnd(buffer, index);
      if (char === 0x64) index = bencodeValueEnd(buffer, index);
    }
    return index + 1;
  }
  const colon = buffer.indexOf(0x3a, start);
  return colon + 1 + Number(buffer.slice(start, colon).toString());
}

// SHA-1 of the info dict: the infohash qBittorrent keys torrents by.
function torrentInfohash(file: Buffer): string | null {
  try {
    if (file[0] !== 0x64) return null;
    let index = 1;
    while (file[index] !== 0x65) {
      const keyEnd = bencodeValueEnd(file, index);
      const colon = file.indexOf(0x3a, index);
      const valueStart = keyEnd;
      const valueEnd = bencodeValueEnd(file, valueStart);
      if (colon > index && file.slice(colon + 1, keyEnd).toString() === "info")
        return createHash("sha1").update(file.subarray(valueStart, valueEnd)).digest("hex");
      index = valueEnd;
    }
    return null;
  } catch {
    return null;
  }
}

// A second track request on an album Aurral already grabbed often resolves to
// another upload of the same release. qBittorrent dedupes by infohash, so that
// would download the album again; a complete torrent whose files cover this
// one's takes its place and is only polled.
async function findCoveringTorrent(file: Buffer) {
  const wanted = torrentAudioFiles(file);
  if (!wanted?.length) return null;
  for (const torrent of await qbittorrentClient.torrents()) {
    if (torrent.progress < 1) continue;
    const files = await qbittorrentClient.torrentFiles(torrent.hash).catch(() => []);
    const present = files
      .filter((entry) => isAudioFile(entry.name))
      .map((entry) => [path.basename(entry.name).toLowerCase(), entry.size] as [string, number])
      .sort((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1]);
    if (isDeepStrictEqual(present, wanted)) return torrent;
  }
  return null;
}

// Private trackers count missing files as a hit-and-run, so a private torrent
// downloads in full and Aurral remembers which files it picked to link only
// those. qBittorrent 4.6 doesn't report whether a torrent is private.
const KEPT_FILES_KEY = "qbittorrentKeptFiles";
const keptFilesSchema = v.record(v.string(), v.array(v.string()));

function saveKeptFiles(tag: string, paths: string[]) {
  const stored = dbOps.getJSONSetting(KEPT_FILES_KEY, keptFilesSchema) || {};
  dbOps.setJSONSetting(KEPT_FILES_KEY, { ...stored, [tag]: paths });
}

function takeKeptFiles(tag: string) {
  const stored = dbOps.getJSONSetting(KEPT_FILES_KEY, keptFilesSchema);
  if (!stored || !(tag in stored)) return null;
  const paths = stored[tag];
  const { [tag]: _dropped, ...rest } = stored;
  dbOps.setJSONSetting(KEPT_FILES_KEY, rest);
  return paths ?? null;
}

// The finished download stays in qBittorrent to seed. Aurral links the audio
// files it kept into the folder it gave the download, or copies them across
// disks. A private torrent downloaded in full still only links the files
// Aurral picked.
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

export const qbittorrentSource = {
  id: "qbittorrent",
  staging: "qbittorrent",
  albums: {
    async search(album, { upgrade }) {
      const ranked = await searchReleases(album, upgrade).catch((error: unknown) => {
        if (error instanceof DownloadSourceError) throw error;
        throw new DownloadSourceError(`Prowlarr search failed: ${failure(error)}`);
      });
      return ranked.map(({ raw, resolvedAlbumName }) => ({
        id: raw.release.guid || String(raw.downloadUrl),
        title: String(resolvedAlbumName),
        artist: album.artist || raw.release.title,
        data: { downloadUrl: raw.release.downloadUrl, magnetUrl: raw.release.magnetUrl },
      }));
    },
    async download({ result, album }) {
      const tag = `aurral-${randomUUID()}`;
      const torrent = await fetchTorrent(v.parse(releaseData, result.data));
      const file = "file" in torrent ? torrent.file : null;
      const existing = file ? await findCoveringTorrent(file).catch(() => null) : null;
      if (existing) {
        await qbittorrentClient.addTag(existing.hash, tag);
        recordAcquiredRelease({
          source: "qbittorrent",
          infohash: existing.hash,
          releaseMbid: album?.releaseMbid ?? null,
          releaseGroupMbid: album?.releaseGroupMbid ?? null,
          releaseTitle: existing.name || result.title,
        });
        return { pending: tag };
      }
      const infohash = file ? torrentInfohash(file) : null;
      if (infohash)
        recordAcquiredRelease({
          source: "qbittorrent",
          infohash,
          releaseMbid: album?.releaseMbid ?? null,
          releaseGroupMbid: album?.releaseGroupMbid ?? null,
          releaseTitle: result.title,
        });
      const added = await qbittorrentClient.addTorrent(torrent, tag);
      if (!added) throw new DownloadSourceError("qBittorrent didn't add the torrent");
      return { pending: tag };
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
      // public torrent.
      async keep({ id, paths }) {
        const torrent = await taggedTorrent(id);
        if (torrent.private !== true) {
          const files = await qbittorrentClient.torrentFiles(torrent.hash);
          await qbittorrentClient.skipFiles(
            torrent.hash,
            files.filter((file) => !paths.includes(file.name)).map((file) => file.index),
          );
        } else {
          saveKeptFiles(id, paths);
        }
        await qbittorrentClient.startTorrent(torrent.hash);
      },
    },
  },
  async status({ id, directory }) {
    const torrent = await taggedTorrent(id);
    if (FAILED_STATES.has(torrent.state))
      throw new DownloadSourceError(`qBittorrent stopped the torrent: ${torrent.state}`);
    if (torrent.progress < 1 || BUSY_STATES.has(torrent.state)) return { done: false };
    await linkAudioFiles(torrent, directory, takeKeptFiles(id));
    await qbittorrentClient.addTag(torrent.hash, IMPORTED_TAG);
    markAcquiredReleaseCompleted(torrent.hash, torrent.save_path);
    return { done: true };
  },
  // A finished download Aurral didn't import keeps seeding until qBittorrent's
  // seeding limit stops it, like an imported one: private trackers count a
  // download removed minutes after it finished as a hit-and-run. An unfinished
  // download is removed right away.
  async discard(id) {
    const torrents = await qbittorrentClient.torrentsTagged(id);
    for (const torrent of torrents.filter((torrent) => torrent.progress >= 1))
      await qbittorrentClient.addTag(torrent.hash, REJECTED_TAG);
    await qbittorrentClient.deleteTorrents(
      torrents.filter((torrent) => torrent.progress < 1).map((torrent) => torrent.hash),
    );
  },
} satisfies DownloadSource;

// A finished release Aurral recorded remembers its infohash. The torrent is
// only reusable when it is still complete and qBittorrent hasn't lost its
// files; anything else is stale, and the caller falls through to a search.
export async function findCompletedTorrent(infohash: string) {
  const wanted = String(infohash || "")
    .trim()
    .toLowerCase();
  if (!wanted) return null;
  const torrent = (await qbittorrentClient.torrents()).find(
    (entry) => entry.hash.toLowerCase() === wanted,
  );
  if (!torrent || torrent.progress < 1 || FAILED_STATES.has(torrent.state)) return null;
  return torrent;
}

// As in Lidarr, qBittorrent stops a torrent at its seeding limit, and Aurral
// then removes it. Only a finished torrent Aurral took its files from, or
// finished and didn't use, is marked, so a download still in progress is
// never removed.
export async function removeSeededTorrents() {
  if (!qbittorrentClient.isConfigured()) return;
  const hashes = new Set<string>();
  for (const tag of [IMPORTED_TAG, REJECTED_TAG])
    for (const torrent of await qbittorrentClient.torrentsTagged(tag))
      if (torrent.progress >= 1 && STOPPED_STATES.has(torrent.state)) hashes.add(torrent.hash);
  await qbittorrentClient.deleteTorrents([...hashes]);
}
