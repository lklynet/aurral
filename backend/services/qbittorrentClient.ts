import { createHash } from "node:crypto";
import * as v from "valibot";
import { http, type HttpOptions, type HttpResponse } from "../../lib/http.ts";
import { db, dbHelpers } from "../config/db-sqlite.ts";
import type { SettingsRow } from "../db/rows.ts";
import { asAppError } from "../../lib/errors.ts";
import { dbOps } from "../db/helpers/index.ts";
import { readMany } from "./integrationData.ts";
import { prowlarrClient, type SeedLimits } from "./prowlarrClient.ts";
import { normalizeBaseUrl } from "./usenetClientCommon.ts";

export const IMPORTED_TAG = "aurral-imported";
const DOWNLOAD_TAG = /^aurral-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

export const tagList = (tags: string) =>
  tags
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);

type QbittorrentConfig = Record<string, unknown> | null;

function getSettings(config: QbittorrentConfig) {
  const qbittorrent = config || dbOps.getSettings().integrations.qbittorrent || {};
  return {
    enabled: qbittorrent.enabled === true,
    url: normalizeBaseUrl(qbittorrent.url),
    username: String(qbittorrent.username || "").trim(),
    password: String(qbittorrent.password || ""),
    category: String(qbittorrent.category ?? "aurral").trim(),
  };
}

type Settings = ReturnType<typeof getSettings>;

const torrentSchema = v.looseObject({
  hash: v.string(),
  name: v.optional(v.string(), ""),
  state: v.optional(v.string(), ""),
  progress: v.optional(v.number(), 0),
  downloaded: v.optional(v.number(), 0),
  tags: v.optional(v.string(), ""),
  save_path: v.optional(v.string(), ""),
  time_active: v.optional(v.number(), 0),
  last_activity: v.optional(v.number(), 0),
  // qBittorrent 4.6 and older don't report this.
  private: v.nullish(v.boolean()),
});

const fileSchema = v.looseObject({
  index: v.optional(v.number()),
  name: v.string(),
  size: v.optional(v.number(), 0),
  priority: v.optional(v.number(), 1),
  progress: v.optional(v.number(), 1),
});

// Download workers start fresh for each step, so the session cookie is kept
// in the database for all of them. It belongs to one URL and login.
const SESSION_KEY = "qbittorrentSession";
const sessionSchema = v.object({ account: v.string(), cookie: v.string() });
const readSessionStmt = db.prepare<[string], Pick<SettingsRow, "value">>(
  "SELECT value FROM settings WHERE key = ?",
);
const saveSessionStmt = db.prepare<[string, string]>(
  "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
);

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function decodeBase32(input: string): Buffer | null {
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of input.toUpperCase()) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

function magnetInfoHash(magnet: string): string | null {
  let xts: string[];
  try {
    xts = new URL(magnet).searchParams.getAll("xt");
  } catch {
    return null;
  }
  for (const xt of xts) {
    const match = /^urn:btih:([0-9a-z]+)$/iu.exec(xt.trim());
    const raw = match?.[1];
    if (!raw) continue;
    if (/^[0-9a-f]{40}$/iu.test(raw)) return raw.toLowerCase();
    if (raw.length === 32) {
      const decoded = decodeBase32(raw);
      if (decoded?.length === 20) return decoded.toString("hex");
    }
  }
  return null;
}

function skipBencodeString(buf: Buffer, start: number): number | null {
  const colon = buf.indexOf(0x3a, start);
  if (colon === -1) return null;
  const lenText = buf.subarray(start, colon).toString("ascii");
  if (!/^\d+$/u.test(lenText)) return null;
  const end = colon + 1 + Number(lenText);
  return end <= buf.length ? end : null;
}

function skipBencodeValue(buf: Buffer, start: number): number | null {
  const token = buf[start];
  if (token === undefined) return null;
  if (token === 0x69) {
    const end = buf.indexOf(0x65, start + 1);
    return end === -1 ? null : end + 1;
  }
  if (token === 0x6c || token === 0x64) {
    let cursor = start + 1;
    while (cursor < buf.length && buf[cursor] !== 0x65) {
      const next = skipBencodeValue(buf, cursor);
      if (next === null) return null;
      cursor = next;
    }
    return buf[cursor] === 0x65 ? cursor + 1 : null;
  }
  return skipBencodeString(buf, start);
}

function bencodeInfoHash(file: Buffer): string | null {
  if (file[0] !== 0x64) return null;
  let cursor = 1;
  while (cursor < file.length && file[cursor] !== 0x65) {
    const colon = file.indexOf(0x3a, cursor);
    if (colon === -1) return null;
    const keyLenText = file.subarray(cursor, colon).toString("ascii");
    if (!/^\d+$/u.test(keyLenText)) return null;
    const keyStart = colon + 1;
    const keyEnd = keyStart + Number(keyLenText);
    if (keyEnd > file.length) return null;
    const key = file.subarray(keyStart, keyEnd).toString("utf8");
    const valueEnd = skipBencodeValue(file, keyEnd);
    if (valueEnd === null) return null;
    if (key === "info") {
      return createHash("sha1").update(file.subarray(keyEnd, valueEnd)).digest("hex");
    }
    cursor = valueEnd;
  }
  return null;
}

function torrentInfoHash(torrent: { magnet: string } | { file: Buffer }): string | null {
  return "magnet" in torrent ? magnetInfoHash(torrent.magnet) : bencodeInfoHash(torrent.file);
}

function addTorrentForm(
  torrent: { magnet: string } | { file: Buffer },
  tag: string,
  category: string,
  { seedRatio, seedMinutes }: SeedLimits,
) {
  const form = new FormData();
  if ("magnet" in torrent) form.append("urls", torrent.magnet);
  else form.append("torrents", new Blob([new Uint8Array(torrent.file)]), "release.torrent");
  if (category) form.append("category", category);
  form.append("tags", tag);
  form.append("stopCondition", "MetadataReceived");
  // A limit left out follows qBittorrent's own.
  if (seedRatio) form.append("ratioLimit", String(seedRatio));
  if (seedMinutes) form.append("seedingTimeLimit", String(seedMinutes));
  return form;
}

const account = (settings: Settings) => `${settings.url}\0${settings.username}`;

function savedCookie(settings: Settings) {
  const session = dbHelpers.readJSON(
    sessionSchema,
    readSessionStmt.get(SESSION_KEY)?.value,
    SESSION_KEY,
  );
  return session?.account === account(settings) ? session.cookie : null;
}

async function login(settings: Settings) {
  const response = await http.post(
    `${settings.url}/api/v2/auth/login`,
    new URLSearchParams({ username: settings.username, password: settings.password }),
    { headers: { Referer: settings.url }, timeoutMs: 15000, okStatus: () => true },
  );
  if (response.status === 403)
    throw new Error("qBittorrent blocked Aurral after too many failed sign-ins");
  const cookie = String(response.headers["set-cookie"] || "").split(";")[0];
  if (response.status >= 300 || !cookie)
    throw new Error("qBittorrent rejected the username or password");
  saveSessionStmt.run(SESSION_KEY, JSON.stringify({ account: account(settings), cookie }));
  return cookie;
}

export class QbittorrentClient {
  key = "qbittorrent" as const;
  name = "qBittorrent" as const;
  _config: QbittorrentConfig = null;

  updateConfig(config: QbittorrentConfig = null) {
    this._config = config;
  }

  _getSettings() {
    return getSettings(this._config);
  }

  isConfigured() {
    const { enabled, url } = this._getSettings();
    return enabled && Boolean(url);
  }

  getStatus() {
    const { enabled } = this._getSettings();
    return { enabled, configured: this.isConfigured() };
  }

  async _sessionCookie(settings: ReturnType<QbittorrentClient["_getSettings"]>, retry: boolean) {
    if (!settings.username) return null;
    return (!retry && savedCookie(settings)) || (await login(settings));
  }

  // qBittorrent ends a session after an hour idle, so a refused request signs
  // in again once. Without a username, qBittorrent trusts Aurral's address.
  async _request(
    path: string,
    options: HttpOptions = {},
    retry = false,
    accepted: number[] = [],
  ): Promise<HttpResponse> {
    const settings = this._getSettings();
    const cookie = await this._sessionCookie(settings, retry);
    const response = await http.request(`${settings.url}${path}`, {
      timeoutMs: 30000,
      ...options,
      headers: { Referer: settings.url, ...(cookie && { Cookie: cookie }) },
      okStatus: () => true,
    });
    if (response.status === 403 && settings.username && !retry)
      return this._request(path, options, true, accepted);
    if (response.status >= 400 && !accepted.includes(response.status))
      throw new Error(`qBittorrent answered ${path} with HTTP ${response.status}`);
    return response;
  }

  async testConnection() {
    const settings = this._getSettings();
    if (!settings.enabled)
      return { ok: false, configured: false, connected: false, message: "qBittorrent is disabled" };
    if (!settings.url)
      return {
        ok: false,
        configured: false,
        connected: false,
        message: "qBittorrent URL is required",
      };
    try {
      const response = await this._request("/api/v2/app/version", {}, true);
      const version = String(response.data || "").trim();
      const connected = `qBittorrent ${version} is connected`.replace(/\s+/gu, " ");
      if (prowlarrClient.isConfigured())
        return { ok: true, configured: true, connected: true, version, message: connected };
      return {
        ok: true,
        warning: true,
        configured: true,
        connected: true,
        version,
        message: `${connected}. Set up Prowlarr so Aurral can search for torrents.`,
      };
    } catch (error) {
      return {
        ok: false,
        configured: true,
        connected: false,
        message: asAppError(error)?.message || "Failed to reach qBittorrent",
      };
    }
  }

  // Returns the tag that names the torrent: `tag`, or the one Aurral already
  // gave it, so every job on a torrent shares one download. Null when
  // qBittorrent refuses it or the torrent isn't Aurral's.
  async addTorrent(
    torrent: { magnet: string } | { file: Buffer },
    tag: string,
    limits: SeedLimits = {},
  ): Promise<string | null> {
    const form = addTorrentForm(torrent, tag, this._getSettings().category, limits);
    const response = await this._request(
      "/api/v2/torrents/add",
      { method: "POST", body: form },
      false,
      [409],
    );
    if (response.status !== 409 && !/fails/iu.test(String(response.data ?? ""))) {
      return tag;
    }
    const hash = torrentInfoHash(torrent);
    if (!hash) return null;
    const existing = (await this.torrents()).find((entry) => entry.hash.toLowerCase() === hash);
    if (!existing) return null;
    const tags = tagList(existing.tags);
    const current = tags.findLast((entry) => DOWNLOAD_TAG.test(entry));
    if (current) return current;
    if (!tags.includes(IMPORTED_TAG) || existing.progress < 1) return null;
    await this.addTag(existing.hash, tag);
    return tag;
  }

  async torrents() {
    const endpoint = "/api/v2/torrents/info";
    const response = await this._request(endpoint);
    return readMany(torrentSchema, response.data, { service: "qBittorrent", endpoint });
  }

  // Older qBittorrent ignores the tag filter, so the tags are checked here too.
  async torrentsTagged(tag: string) {
    const endpoint = "/api/v2/torrents/info";
    const response = await this._request(endpoint, { query: { tag } });
    return readMany(torrentSchema, response.data, { service: "qBittorrent", endpoint }).filter(
      (torrent) => tagList(torrent.tags).includes(tag),
    );
  }

  async tags() {
    const endpoint = "/api/v2/torrents/tags";
    const response = await this._request(endpoint);
    return readMany(v.string(), response.data, { service: "qBittorrent", endpoint });
  }

  // Older qBittorrent leaves out the index, which is the file's position.
  async torrentFiles(hash: string) {
    const endpoint = "/api/v2/torrents/files";
    const response = await this._request(endpoint, { query: { hash } });
    return readMany(fileSchema, response.data, { service: "qBittorrent", endpoint }).map(
      (file, position) => ({ ...file, index: file.index ?? position }),
    );
  }

  async skipFiles(hash: string, indexes: number[]) {
    await this.setFilePriority(hash, indexes, 0);
  }

  async wantFiles(hash: string, indexes: number[]) {
    await this.setFilePriority(hash, indexes, 1);
  }

  private async setFilePriority(hash: string, indexes: number[], priority: number) {
    if (indexes.length === 0) return;
    await this._request("/api/v2/torrents/filePrio", {
      method: "POST",
      body: new URLSearchParams({ hash, id: indexes.join("|"), priority: String(priority) }),
    });
  }

  // qBittorrent 5 renamed resume to start.
  async startTorrent(hash: string) {
    const body = () => new URLSearchParams({ hashes: hash });
    const response = await this._request(
      "/api/v2/torrents/start",
      { method: "POST", body: body() },
      false,
      [404],
    );
    if (response.status === 404)
      await this._request("/api/v2/torrents/resume", { method: "POST", body: body() });
  }

  async addTag(hash: string, tag: string) {
    await this._request("/api/v2/torrents/addTags", {
      method: "POST",
      body: new URLSearchParams({ hashes: hash, tags: tag }),
    });
  }

  async deleteTags(tags: string[]) {
    if (tags.length === 0) return;
    await this._request("/api/v2/torrents/deleteTags", {
      method: "POST",
      body: new URLSearchParams({ tags: tags.join(",") }),
    });
  }

  async deleteTorrents(hashes: string[]) {
    if (hashes.length === 0) return;
    await this._request("/api/v2/torrents/delete", {
      method: "POST",
      body: new URLSearchParams({ hashes: hashes.join("|"), deleteFiles: "true" }),
    });
  }
}

export const qbittorrentClient = new QbittorrentClient();
