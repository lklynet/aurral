import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";
import { asAppError } from "../../../lib/errors.ts";
import { OFFICIAL_PLUGINS_URL, officialPluginsCatalogUrl } from "../../../lib/officialPlugins.ts";
import { resolveAurralDataDir } from "../../config/data-dir.ts";
import { dbOps, userOps } from "../../db/helpers/index.ts";
import { hasPermission } from "../auth.ts";
import { logger } from "../logger.ts";
import { extractZipEntry, readZipEntries, ZipFormatError } from "../zip.ts";
import { stopPlugin } from "./pluginHost.ts";
import {
  PLUGIN_API_VERSION,
  pluginCapabilities,
  pluginFolder,
  pluginManifestSchema,
  readPluginManifestAt,
  type PluginManifest,
} from "./pluginManifest.ts";
import { PluginRequestError, refreshInstalledPlugins } from "./pluginService.ts";
import {
  markPluginUpdatesChecked,
  readPlugin,
  readPlugins,
  savePluginSourceUrl,
  savePluginUpdate,
} from "./pluginStore.ts";

const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 50 * 1024 * 1024;
const MAX_FILES = 500;
const MAX_SEARCH_DEPTH = 2;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const CATALOG_TIMEOUT_MS = 15_000;
const CATALOG_TTL_MS = 60 * 60_000;
const INSPECT_TTL_MS = 15 * 60_000;
const GITHUB_API = "https://api.github.com";
const GITHUB_REPO = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/;
const HEADERS = { "User-Agent": "Aurral" };

type Found = { folder: string; manifest: PluginManifest };
type Problem = { folder: string; error: string };
type Inspected = { url: string; root: string; plugins: Found[]; expiresAt: number };
type CatalogEntry = {
  manifest: PluginManifest;
  capabilities: ReturnType<typeof pluginCapabilities>;
};

const officialCatalogSchema = v.object({
  plugins: v.array(pluginManifestSchema),
});

const inspected = new Map<string, Inspected>();
let catalogCache: { plugins: CatalogEntry[]; expiresAt: number } | null = null;
let catalogInflight: Promise<{ plugins: CatalogEntry[] }> | null = null;
const installsDir = () => path.join(resolveAurralDataDir(), "_staging", "plugin-installs");

export function resetOfficialCatalogCache() {
  catalogCache = null;
  catalogInflight = null;
}

function clearPluginUpdateNotifications(pluginId: string) {
  dbOps.deleteInboxItemsBySourcePrefix("pluginUpdate", `${pluginId}:`);
}

function notifyAdminsOfPluginUpdate(
  pluginId: string,
  update: PluginManifest,
  installedVersion: string | null,
) {
  clearPluginUpdateNotifications(pluginId);
  for (const user of userOps.getAllUsers()) {
    if (user.status !== "active" || !hasPermission(user, "accessSettings")) continue;
    dbOps.upsertInboxItem({
      userId: user.id,
      kind: "pluginUpdate",
      sourceKey: `${pluginId}:${update.version}`,
      title: `${update.name} ${update.version} is available`,
      subtitle: installedVersion ? `Installed: ${installedVersion}` : null,
      href: "?settings=plugins",
      metadata: {
        pluginId,
        version: update.version,
        installedVersion,
      },
    });
  }
}

const latestRelease = v.object({
  tag_name: v.string(),
  assets: v.array(v.object({ name: v.string(), browser_download_url: v.string() })),
});

async function archiveUrl(url: string) {
  const match = GITHUB_REPO.exec(url);
  if (!match) return url;
  const repo = `${GITHUB_API}/repos/${match[1]}/${match[2]}`;
  const response = await fetch(`${repo}/releases/latest`, {
    headers: { ...HEADERS, Accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  }).catch((error: unknown) => {
    throw new PluginRequestError(400, `Couldn't reach GitHub: ${String(error)}`);
  });
  if (response.status === 404) return `${repo}/zipball`;
  if (!response.ok) throw new PluginRequestError(400, `GitHub answered HTTP ${response.status}`);
  const release = v.safeParse(latestRelease, await response.json());
  if (!release.success) return `${repo}/zipball`;
  const asset = release.output.assets.find((entry) => entry.name.endsWith(".zip"));
  return (
    asset?.browser_download_url ?? `${repo}/zipball/${encodeURIComponent(release.output.tag_name)}`
  );
}

async function downloadArchive(url: string, file: string) {
  const response = await fetch(url, {
    headers: HEADERS,
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  }).catch((error: unknown) => {
    throw new PluginRequestError(400, `Couldn't download the plugin: ${String(error)}`);
  });
  if (!response.ok || !response.body)
    throw new PluginRequestError(400, `Couldn't download the plugin: HTTP ${response.status}`);
  if (Number(response.headers.get("content-length") || 0) > MAX_ARCHIVE_BYTES)
    throw new PluginRequestError(400, "The plugin is larger than 20 MB");
  const handle = await fs.open(file, "w");
  let received = 0;
  try {
    for await (const chunk of response.body) {
      received += chunk.length;
      if (received > MAX_ARCHIVE_BYTES)
        throw new PluginRequestError(400, "The plugin is larger than 20 MB");
      await handle.write(chunk);
    }
  } finally {
    await handle.close();
  }
}

function safeName(name: string) {
  const normalized = path.posix.normalize(name);
  return !path.posix.isAbsolute(normalized) && !normalized.startsWith("..") && !name.includes("\\");
}

async function extractArchive(file: string, target: string) {
  let entries;
  try {
    entries = (await readZipEntries(file)).filter((entry) => !entry.name.endsWith("/"));
  } catch (error) {
    if (error instanceof ZipFormatError) throw new PluginRequestError(400, error.message);
    throw error;
  }
  if (entries.length === 0) throw new PluginRequestError(400, "The zip file is empty");
  if (entries.length > MAX_FILES)
    throw new PluginRequestError(400, "The plugin has too many files");
  if (entries.reduce((total, entry) => total + entry.size, 0) > MAX_EXTRACTED_BYTES)
    throw new PluginRequestError(400, "The plugin is larger than 50 MB unpacked");
  const tops = new Set(entries.map((entry) => entry.name.split("/")[0]));
  const nested = !entries.some((entry) => entry.name === "manifest.json") && tops.size === 1;
  const strip = nested ? `${[...tops][0]}/` : "";
  if (!entries.every((entry) => safeName(entry.name.slice(strip.length))))
    throw new PluginRequestError(400, "The zip file has a path outside its folder");
  for (const entry of entries) {
    const destination = path.join(target, entry.name.slice(strip.length));
    await fs.mkdir(path.dirname(destination), { recursive: true });
    try {
      await extractZipEntry(file, entry, destination, { allowDeflate: true });
    } catch (error) {
      if (error instanceof ZipFormatError) throw new PluginRequestError(400, error.message);
      throw error;
    }
  }
}

async function pluginFolders(dir: string, depth = 0): Promise<string[]> {
  if (
    await fs.access(path.join(dir, "manifest.json")).then(
      () => true,
      () => false,
    )
  )
    return [dir];
  if (depth >= MAX_SEARCH_DEPTH) return [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const children = entries.filter(
    (entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules",
  );
  const found = await Promise.all(
    children.map((entry) => pluginFolders(path.join(dir, entry.name), depth + 1)),
  );
  return found.flat().sort();
}

export async function unpackPluginArchive(file: string, target: string) {
  await extractArchive(file, target);
  const plugins: Found[] = [];
  const problems: Problem[] = [];
  for (const folder of await pluginFolders(target)) {
    const name = path.relative(target, folder) || ".";
    const read = await readPluginManifestAt(folder);
    if (!read.manifest) problems.push({ folder: name, error: read.error });
    else if (plugins.some((plugin) => plugin.manifest.id === read.manifest.id))
      problems.push({ folder: name, error: `Another folder has the id ${read.manifest.id}` });
    else plugins.push({ folder, manifest: read.manifest });
  }
  if (plugins.length) return { plugins, problems };
  const [problem] = problems;
  if (!problem)
    throw new PluginRequestError(
      400,
      "No plugins found. A plugin is a folder with manifest.json and index.js.",
    );
  const where = problem.folder === "." ? "This plugin" : problem.folder;
  throw new PluginRequestError(400, `${where} can't load: ${problem.error}`);
}

export async function discardPluginLink(token: string) {
  const entry = inspected.get(token);
  inspected.delete(token);
  if (entry) await fs.rm(entry.root, { recursive: true, force: true });
}

function forgetExpired() {
  const now = Date.now();
  for (const [token, entry] of inspected) if (entry.expiresAt <= now) void discardPluginLink(token);
}

export async function inspectPluginLink(url: string) {
  forgetExpired();
  const token = randomUUID();
  const root = path.join(installsDir(), token);
  const folder = path.join(root, "plugins");
  await fs.mkdir(folder, { recursive: true });
  try {
    const archive = path.join(root, "plugins.zip");
    await downloadArchive(await archiveUrl(url), archive);
    const { plugins, problems } = await unpackPluginArchive(archive, folder);
    inspected.set(token, { url, root, plugins, expiresAt: Date.now() + INSPECT_TTL_MS });
    return {
      token,
      plugins: plugins.map(({ manifest }) => ({
        manifest,
        capabilities: pluginCapabilities(manifest),
        installedVersion: readPlugin(manifest.id)?.manifest?.version ?? null,
      })),
      problems,
    };
  } catch (error) {
    await fs.rm(root, { recursive: true, force: true });
    throw error;
  }
}

async function moveFolder(source: string, destination: string) {
  try {
    await fs.rename(source, destination);
    return;
  } catch (error) {
    if (asAppError(error)?.code !== "EXDEV") throw error;
  }
  // Copy beside the target, so a failed copy never goes live.
  const incoming = `${destination}.incoming`;
  await fs.rm(incoming, { recursive: true, force: true });
  try {
    await fs.cp(source, incoming, { recursive: true });
    await fs.rename(incoming, destination);
  } catch (error) {
    await fs.rm(incoming, { recursive: true, force: true });
    throw error;
  }
  await fs.rm(source, { recursive: true, force: true }).catch((error: unknown) => {
    logger.warn("plugins", "A plugin installed, but its staging copy could not be removed", {
      reason: error instanceof Error ? error.message : String(error),
    });
  });
}

async function moveIntoPlace({ folder, manifest }: Found) {
  const target = pluginFolder(manifest.id);
  const previous = `${target}.previous`;
  stopPlugin(manifest.id);
  await fs.rm(previous, { recursive: true, force: true });
  const replacing = await fs.stat(target).then(
    () => true,
    () => false,
  );
  if (replacing) await fs.rename(target, previous);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await moveFolder(folder, target);
  await fs.rm(previous, { recursive: true, force: true });
  return replacing;
}

let installing = Promise.resolve();

export function installPluginLink(token: string, ids: string[]) {
  const run = installing.then(() => installFromInspected(token, ids));
  installing = run.then(
    () => {},
    () => {},
  );
  return run;
}

async function installFromInspected(token: string, ids: string[]) {
  forgetExpired();
  const entry = inspected.get(token);
  if (!entry) throw new PluginRequestError(404, "Check the link again before installing");
  const chosen = entry.plugins.filter((plugin) => ids.includes(plugin.manifest.id));
  if (!chosen.length || chosen.length !== new Set(ids).size)
    throw new PluginRequestError(400, "Choose plugins from this link");
  entry.plugins = entry.plugins.filter((plugin) => !chosen.includes(plugin));
  if (!entry.plugins.length) inspected.delete(token);
  const replaced = [];
  try {
    for (const plugin of chosen) replaced.push(await moveIntoPlace(plugin));
  } finally {
    if (!entry.plugins.length) await fs.rm(entry.root, { recursive: true, force: true });
  }
  await refreshInstalledPlugins();
  for (const [index, { manifest }] of chosen.entries()) {
    savePluginSourceUrl(manifest.id, entry.url);
    savePluginUpdate(manifest.id, null);
    clearPluginUpdateNotifications(manifest.id);
    logger.info(`plugin:${manifest.id}`, replaced[index] ? "Plugin updated" : "Plugin installed", {
      version: manifest.version,
      url: entry.url,
    });
  }
  return {
    installed: chosen.map(({ manifest }) => ({ id: manifest.id, version: manifest.version })),
  };
}

const OFFICIAL_RELEASE_TAG = /\/releases\/tag\/([^/?#]+)/;

async function officialCatalogRef() {
  const response = await fetch(`${OFFICIAL_PLUGINS_URL}/releases/latest`, {
    method: "HEAD",
    headers: HEADERS,
    redirect: "manual",
    signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
  }).catch(() => {
    throw new PluginRequestError(502, "Couldn't reach the official plugin catalog");
  });
  const location = response.headers.get("location") ?? "";
  const tag = OFFICIAL_RELEASE_TAG.exec(location)?.[1];
  if (tag) return decodeURIComponent(tag);
  if (response.status === 404 || (response.status >= 300 && response.status < 400)) return "main";
  throw new PluginRequestError(
    502,
    `Couldn't reach the official plugin catalog: HTTP ${response.status}`,
  );
}

async function loadOfficialCatalog(): Promise<{ plugins: CatalogEntry[] }> {
  const ref = await officialCatalogRef();
  const response = await fetch(officialPluginsCatalogUrl(ref), {
    headers: { ...HEADERS, Accept: "application/json" },
    signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
  }).catch(() => {
    throw new PluginRequestError(502, "Couldn't reach the official plugin catalog");
  });
  if (response.status === 404) {
    const fallback = await inspectPluginLink(OFFICIAL_PLUGINS_URL);
    try {
      return {
        plugins: fallback.plugins.map(({ manifest, capabilities }) => ({ manifest, capabilities })),
      };
    } finally {
      await discardPluginLink(fallback.token);
    }
  }
  if (!response.ok)
    throw new PluginRequestError(
      502,
      `Couldn't reach the official plugin catalog: HTTP ${response.status}`,
    );
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new PluginRequestError(502, "The official plugin catalog returned invalid JSON");
  }
  const parsed = v.safeParse(officialCatalogSchema, body);
  if (!parsed.success)
    throw new PluginRequestError(502, "The official plugin catalog has an unexpected shape");
  return {
    plugins: parsed.output.plugins
      .filter((manifest) => manifest.api === PLUGIN_API_VERSION)
      .map((manifest) => ({ manifest, capabilities: pluginCapabilities(manifest) })),
  };
}

export function fetchOfficialCatalog({ force = false } = {}) {
  const now = Date.now();
  if (!force && catalogCache && catalogCache.expiresAt > now)
    return Promise.resolve({ plugins: catalogCache.plugins });
  if (!force && catalogInflight) return catalogInflight;
  const pending = loadOfficialCatalog()
    .then((result) => {
      catalogCache = { plugins: result.plugins, expiresAt: Date.now() + CATALOG_TTL_MS };
      return result;
    })
    .finally(() => {
      if (catalogInflight === pending) catalogInflight = null;
    });
  catalogInflight = pending;
  return pending;
}

export async function installOfficialPlugin(id: string) {
  return { installed: await updateFromLink(OFFICIAL_PLUGINS_URL, [id]) };
}

const linkedPlugins = () =>
  Map.groupBy(
    readPlugins().filter((plugin) => plugin.manifest && plugin.sourceUrl),
    (plugin) => plugin.sourceUrl ?? "",
  );

function reconcilePluginUpdate(
  plugin: ReturnType<typeof readPlugins>[number],
  found: Awaited<ReturnType<typeof inspectPluginLink>>["plugins"],
) {
  const latest = found.find((entry) => entry.manifest.id === plugin.id)?.manifest;
  const previousVersion = plugin.update?.version ?? null;
  const nextUpdate = latest && latest.version !== plugin.manifest?.version ? latest : null;
  savePluginUpdate(plugin.id, nextUpdate);
  if (!nextUpdate) {
    clearPluginUpdateNotifications(plugin.id);
    return;
  }
  if (nextUpdate.version !== previousVersion) {
    notifyAdminsOfPluginUpdate(plugin.id, nextUpdate, plugin.manifest?.version ?? null);
  }
}

export async function checkPluginUpdates(now = Date.now()) {
  for (const [url, plugins] of linkedPlugins()) {
    try {
      const { token, plugins: found } = await inspectPluginLink(url);
      await discardPluginLink(token);
      for (const plugin of plugins) reconcilePluginUpdate(plugin, found);
    } catch (error) {
      logger.warn("plugins", "Couldn't check for plugin updates", {
        url,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  markPluginUpdatesChecked(now);
}

async function updateFromLink(url: string, ids: string[]) {
  const { token, plugins } = await inspectPluginLink(url);
  try {
    const missing = ids.find((id) => !plugins.some((plugin) => plugin.manifest.id === id));
    if (missing) throw new PluginRequestError(400, `The link no longer has ${missing}`);
    return (await installPluginLink(token, ids)).installed;
  } finally {
    await discardPluginLink(token);
  }
}

export async function updatePluginFromSource(id: string) {
  const url = readPlugin(id)?.sourceUrl;
  if (!url) throw new PluginRequestError(404, "This plugin wasn't installed from a link");
  return { installed: await updateFromLink(url, [id]) };
}

export async function updateAllPlugins() {
  const installed = [];
  for (const [url, plugins] of linkedPlugins()) {
    const ids = plugins.filter((plugin) => plugin.update).map((plugin) => plugin.id);
    if (ids.length) installed.push(...(await updateFromLink(url, ids)));
  }
  return { installed };
}
