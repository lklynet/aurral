import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { unknownList } from "../../lib/unknownList.ts";
import * as v from "valibot";
import { http } from "../../lib/http.ts";
import { asAppError } from "../../lib/errors.ts";
import { decryptWithKey, encryptWithKey } from "../config/encryption.ts";
import { dbOps } from "../db/helpers/index.ts";
import { getSettingsEncryptionKey } from "../db/helpers/settings.ts";
import { logger } from "./logger.ts";

const PLEX_TV = "https://plex.tv";
const SERVER_KEY = "plexServer";
const PLAYLIST_STATUS_KEY = "plexPlaylistStatus";
const PENDING_REMOVALS_KEY = "plexPendingRemovals";
const PENDING_UPLOADS_KEY = "plexPendingUploads";
const TIMEOUT_MS = 30_000;
const SIGN_IN_TTL_MS = 10 * 60 * 1000;
const OWNER_ACCOUNT_ID = "1";

const plexServerSchema = v.object({
  url: v.string(),
  token: v.string(),
  sendPlaylists: v.boolean(),
});
const serverSchema = v.nullable(plexServerSchema);
const playlistStatusSchema = v.nullable(
  v.object({ error: v.nullable(v.string()), note: v.optional(v.nullable(v.string()), null) }),
);
const pendingListSchema = v.nullable(v.array(v.string()));
const record = v.record(v.string(), v.unknown());
const object = (value: unknown) => (v.is(record, value) ? value : {});
const text = (value: unknown) => {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return String(value);
  return "";
};

export type PlexServer = v.InferOutput<typeof plexServerSchema>;
export class PlexError extends Error {}

const plexHeaders = (token?: string, clientId = "aurral") => ({
  Accept: "application/json",
  "X-Plex-Client-Identifier": clientId,
  "X-Plex-Product": "Aurral",
  ...(token && { "X-Plex-Token": token }),
});

export function getPlexServer(): PlexServer | null {
  const stored = dbOps.getJSONSetting(SERVER_KEY, serverSchema);
  if (!stored) return null;
  return { ...stored, token: decryptWithKey(stored.token, getSettingsEncryptionKey()) || "" };
}

export function savePlexServer(server: PlexServer) {
  dbOps.setJSONSetting(SERVER_KEY, {
    ...server,
    token: encryptWithKey(server.token, getSettingsEncryptionKey()),
  });
  if (server.sendPlaylists) return;
  setPlaylistStatus(NO_STATUS);
  setPendingUploads([]);
}

export function removePlexServer() {
  dbOps.setJSONSetting(SERVER_KEY, null);
  setPlaylistStatus(NO_STATUS);
  forgetPending();
}

type PlaylistStatus = NonNullable<v.InferOutput<typeof playlistStatusSchema>>;
const NO_STATUS: PlaylistStatus = { error: null, note: null };

export function plexPlaylistStatus() {
  return dbOps.getJSONSetting(PLAYLIST_STATUS_KEY, playlistStatusSchema) ?? NO_STATUS;
}

function setPlaylistStatus(status: PlaylistStatus) {
  dbOps.setJSONSetting(PLAYLIST_STATUS_KEY, status);
}

const pendingRemovals = () => dbOps.getJSONSetting(PENDING_REMOVALS_KEY, pendingListSchema) ?? [];
const setPendingRemovals = (titles: string[]) => dbOps.setJSONSetting(PENDING_REMOVALS_KEY, titles);
const pendingUploads = () => dbOps.getJSONSetting(PENDING_UPLOADS_KEY, pendingListSchema) ?? [];
const setPendingUploads = (paths: string[]) => dbOps.setJSONSetting(PENDING_UPLOADS_KEY, paths);

function forgetPending() {
  setPendingRemovals([]);
  setPendingUploads([]);
}

export const hasPendingPlexUploads = () =>
  getPlexServer()?.sendPlaylists === true && pendingUploads().length > 0;

const pendingSignIns = new Map<
  string,
  { userId: number; code: string; clientId: string; expiresAt: number }
>();

export async function startPlexSignIn(userId: number) {
  const now = Date.now();
  for (const [id, pending] of pendingSignIns)
    if (pending.expiresAt <= now) pendingSignIns.delete(id);
  const clientId = crypto.randomUUID();
  const { data } = await http.post(`${PLEX_TV}/api/v2/pins`, null, {
    query: { strong: true },
    headers: plexHeaders(undefined, clientId),
    timeoutMs: TIMEOUT_MS,
  });
  const pin = object(data);
  const id = text(pin.id);
  const code = text(pin.code);
  if (!id || !code) throw new PlexError("Plex didn't start the sign-in");
  pendingSignIns.set(id, { userId, code, clientId, expiresAt: now + SIGN_IN_TTL_MS });
  const query = new URLSearchParams({
    clientID: clientId,
    code,
    "context[device][product]": "Aurral",
  });
  return { id, authUrl: `https://app.plex.tv/auth#?${query}` };
}

export async function finishPlexSignIn(userId: number, id: string) {
  const pending = pendingSignIns.get(id);
  if (!pending || pending.userId !== userId || pending.expiresAt <= Date.now())
    throw new PlexError("The Plex sign-in expired. Try again.");
  const { data } = await http.get(`${PLEX_TV}/api/v2/pins/${encodeURIComponent(id)}`, {
    query: { code: pending.code },
    headers: plexHeaders(undefined, pending.clientId),
    timeoutMs: TIMEOUT_MS,
  });
  const token = text(object(data).authToken);
  if (token) pendingSignIns.delete(id);
  return token || null;
}

async function plexTvUser(token: string) {
  const { data } = await http.get(`${PLEX_TV}/api/v2/user`, {
    headers: plexHeaders(token),
    timeoutMs: TIMEOUT_MS,
  });
  const user = object(data);
  const id = text(user.id);
  if (!id) throw new PlexError("Plex didn't return the account");
  return { id, username: text(user.username) || text(user.title) || id };
}

async function serverAccounts(url: string, token: string) {
  try {
    const { data } = await http.get(`${url}/accounts`, {
      headers: plexHeaders(token),
      timeoutMs: TIMEOUT_MS,
    });
    return unknownList(object(object(data).MediaContainer).Account).map((account) =>
      text(object(account).id),
    );
  } catch (error) {
    const status = Number(asAppError(error)?.response?.status);
    if (status === 401 || status === 403)
      throw new PlexError("Sign in with the Plex account that owns this server");
    throw error;
  }
}

export async function connectPlexServer(url: string, token: string) {
  await serverAccounts(url, token);
  const owner = await plexTvUser(token);
  savePlexServer({ url, token, sendPlaylists: true });
  forgetPending();
  return { username: owner.username, accountId: OWNER_ACCOUNT_ID };
}

// Plex lists the server owner as account 1, and everyone else by their plex.tv ID.
export async function plexHistoryAccount(server: PlexServer, userToken: string) {
  const [user, owner, accounts] = await Promise.all([
    plexTvUser(userToken),
    plexTvUser(server.token),
    serverAccounts(server.url, server.token),
  ]);
  if (user.id === owner.id) return { username: user.username, accountId: OWNER_ACCOUNT_ID };
  if (!accounts.includes(user.id))
    throw new PlexError(`${user.username} doesn't have access to this Plex server`);
  return { username: user.username, accountId: user.id };
}

async function musicSectionFor(server: PlexServer, folder: string) {
  const { data } = await http.get(`${server.url}/library/sections`, {
    headers: plexHeaders(server.token),
    timeoutMs: TIMEOUT_MS,
  });
  const sections = unknownList(object(object(data).MediaContainer).Directory)
    .map(object)
    .filter((directory) => directory.type === "artist")
    .map((directory) => ({
      key: text(directory.key),
      title: text(directory.title),
      match: Math.max(
        ...unknownList(directory.Location)
          .map((location) => text(object(location).path).replace(/\/+$/, ""))
          .filter((root) => root && (folder === root || folder.startsWith(`${root}/`)))
          .map((root) => root.length),
      ),
    }))
    .filter((section) => section.match > 0);
  const closest = Math.max(...sections.map((section) => section.match));
  const tied = sections.filter((section) => section.match === closest);
  const [section] = tied;
  if (!section) throw new PlexError(`No Plex music library has ${folder}`);
  const titles = new Intl.ListFormat("en").format(tied.map(({ title }) => `"${title}"`));
  return {
    key: section.key,
    note:
      tied.length > 1
        ? `Plex libraries ${titles} share ${folder}. Playlists go to "${section.title}".`
        : null,
  };
}

type PlexPlaylist = { title: string; ratingKey: string; guid: string; smart: boolean };

async function plexAudioPlaylists(server: PlexServer): Promise<PlexPlaylist[]> {
  const { data } = await http.get(`${server.url}/playlists`, {
    query: { playlistType: "audio" },
    headers: plexHeaders(server.token),
    timeoutMs: TIMEOUT_MS,
  });
  return unknownList(object(object(data).MediaContainer).Metadata).map((entry) => {
    const playlist = object(entry);
    return {
      title: text(playlist.title),
      ratingKey: text(playlist.ratingKey),
      guid: text(playlist.guid),
      smart: playlist.smart === true,
    };
  });
}

async function plexPlaylistKeys(server: PlexServer, title: string) {
  return (await plexAudioPlaylists(server))
    .filter((playlist) => playlist.title === title && !playlist.smart)
    .map((playlist) => playlist.ratingKey);
}

function guidTarget(guid: string) {
  const separator = guid.indexOf("://");
  const target = separator === -1 ? guid : guid.slice(separator + 3);
  try {
    return decodeURIComponent(target).replaceAll("\\", "/");
  } catch {
    return target.replaceAll("\\", "/");
  }
}

// Plex keys an uploaded playlist by the file it read, so the old unstaged upload
// and the staged one are different playlists. Remove the unstaged copy by its
// guid, never by title, because a hand-made Plex playlist can share the name.
async function removeUnstagedPlaylistCopies(server: PlexServer, uploaded: PlaylistFile[]) {
  if (!uploaded.length) return;
  const oldTargets = [
    ...new Set(
      uploaded.map(
        (file) => `${path.basename(path.dirname(file.path))}/${path.basename(file.path)}`,
      ),
    ),
  ];
  for (const playlist of await plexAudioPlaylists(server)) {
    if (playlist.smart || !playlist.ratingKey || !playlist.guid) continue;
    const target = guidTarget(playlist.guid);
    const matches = oldTargets.some(
      (oldTarget) => target === oldTarget || target.endsWith(`/${oldTarget}`),
    );
    if (!matches) continue;
    await http.delete(`${server.url}/playlists/${encodeURIComponent(playlist.ratingKey)}`, {
      headers: plexHeaders(server.token),
      timeoutMs: TIMEOUT_MS,
    });
  }
}

async function deletePlexPlaylist(server: PlexServer, title: string) {
  for (const key of await plexPlaylistKeys(server, title)) {
    await http.delete(`${server.url}/playlists/${encodeURIComponent(key)}`, {
      headers: plexHeaders(server.token),
      timeoutMs: TIMEOUT_MS,
    });
  }
}

type PlaylistFile = { title: string; path: string; empty: boolean };

const fileExists = (file: string) =>
  fs.access(file).then(
    () => true,
    (error) => asAppError(error)?.code !== "ENOENT",
  );

async function retriedUploads(incoming: PlaylistFile[], removals: string[]) {
  const sending = new Set(incoming.map((file) => file.path));
  const retries: PlaylistFile[] = [];
  for (const file of pendingUploads()) {
    const title = path.basename(file, path.extname(file));
    if (sending.has(file) || removals.includes(title) || !(await fileExists(file))) continue;
    retries.push({ title, path: file, empty: false });
  }
  return retries;
}

// Plex can't resolve relative `../` entries inside M3U files, so expand them
// into a temporary hidden copy beside the playlist during upload. Always upload
// that copy, even with nothing to expand, because Plex stores the upload path as
// the playlist's identity and switching paths creates a second playlist.
async function withAbsolutePlaylistFile<T>(
  filePath: string,
  run: (uploadPath: string) => Promise<T>,
) {
  const content = await fs.readFile(filePath, "utf8");
  const directory = path.dirname(filePath);
  const expanded = content.split(/\r?\n/).map((line) => {
    if (!line || line.startsWith("#") || path.isAbsolute(line)) return line;
    return path.resolve(directory, line);
  });
  const stagingDir = path.join(directory, ".plex");
  const stagedPath = path.join(stagingDir, path.basename(filePath));
  await fs.mkdir(stagingDir, { recursive: true });
  await fs.writeFile(stagedPath, expanded.join("\n"), "utf8");
  try {
    return await run(stagedPath);
  } finally {
    await fs.rm(stagedPath, { force: true }).catch(() => {});
    await fs.rmdir(stagingDir).catch(() => {});
  }
}

function isStillSendingToPlex(serverUrl: string) {
  const current = getPlexServer();
  return current?.sendPlaylists === true && current.url === serverUrl;
}

async function uploadPlaylistsToPlex(
  server: PlexServer,
  sectionKey: string,
  files: PlaylistFile[],
  pending: Set<string>,
) {
  let unmatched: string | null = null;
  const uploaded: PlaylistFile[] = [];
  for (const file of files) {
    if (!isStillSendingToPlex(server.url)) return { aborted: true as const, unmatched };
    const { status } = await withAbsolutePlaylistFile(file.path, (uploadPath) =>
      http.post(`${server.url}/playlists/upload`, null, {
        query: { sectionID: sectionKey, path: uploadPath },
        headers: plexHeaders(server.token),
        timeoutMs: TIMEOUT_MS,
        okStatus: (code) => code === 500 || (code >= 200 && code < 300),
      }),
    );
    if (status !== 500) {
      pending.delete(file.path);
      uploaded.push(file);
      continue;
    }
    unmatched = file.title;
    logger.info("playlists", "Plex found none of a playlist's tracks yet", {
      playlist: file.title,
    });
  }
  await removeUnstagedPlaylistCopies(server, uploaded).catch((error: unknown) =>
    logger.info("playlists", "Couldn't remove old Plex playlist copies", {
      error: String(error),
    }),
  );
  return { aborted: false as const, unmatched };
}

async function removeQueuedPlexPlaylists(
  server: PlexServer,
  removals: string[],
  batch: PlaylistFile[],
) {
  while (removals[0] !== undefined) {
    await deletePlexPlaylist(server, removals[0]);
    removals.shift();
  }
  for (const file of batch) {
    if (file.empty) await deletePlexPlaylist(server, file.title);
  }
}

// Plex reads each file from its own disk, so it has to see the Library folder
// at the same path as Aurral. A file with no track Plex knows fails with a 500,
// which also happens until Plex scans new tracks, so those files stay pending.
export async function sendPlaylistsToPlex(
  libraryFolder: string,
  { upload, remove }: { upload: PlaylistFile[]; remove: string[] },
) {
  const server = getPlexServer();
  if (!server?.sendPlaylists) return;
  const removals = [...new Set([...pendingRemovals(), ...remove])];
  const batch = [...(await retriedUploads(upload, remove)), ...upload];
  if (!batch.length && !removals.length) {
    if (!pendingUploads().length) return;
    setPendingUploads([]);
    setPlaylistStatus({ ...plexPlaylistStatus(), error: null });
    return;
  }
  const files = batch.filter((file) => !file.empty);
  const pending = new Set(files.map((file) => file.path));
  let note = plexPlaylistStatus().note;
  try {
    await removeQueuedPlexPlaylists(server, removals, batch);
    const section = files.length ? await musicSectionFor(server, libraryFolder) : { key: "", note };
    note = section.note;
    const result = await uploadPlaylistsToPlex(server, section.key, files, pending);
    if (result.aborted) return;
    setPlaylistStatus({
      error:
        result.unmatched &&
        `Plex found none of the tracks in ${result.unmatched}. Plex has to see the Library folder at ${libraryFolder}.`,
      note,
    });
  } catch (error) {
    setPlaylistStatus({
      error: error instanceof PlexError ? error.message : "Couldn't send playlists to Plex",
      note,
    });
  } finally {
    setPendingRemovals(removals);
    if (isStillSendingToPlex(server.url)) setPendingUploads([...pending]);
  }
}

export async function removePlaylistsFromPlex(titles: string[]) {
  const server = getPlexServer();
  if (!server) return;
  for (const title of new Set([...pendingRemovals(), ...titles]))
    await deletePlexPlaylist(server, title).catch(() => {});
  forgetPending();
}
