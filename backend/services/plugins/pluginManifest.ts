import fs from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";
import { resolveAurralDataDir } from "../../config/data-dir.ts";
import {
  PLUGIN_HOST_FEATURES,
  PLUGIN_MAX_FORM_FIELDS,
  PLUGIN_SEARCH_KINDS,
  PLUGIN_SECTION_PLACEMENTS,
  pluginAdminSettingSchema,
  pluginConfirmSchema,
  pluginFormFieldSchema,
  pluginKey,
  pluginPageKey,
  pluginText,
  type PluginHostFeature,
  type PluginSectionPlacement,
} from "./pluginContract.ts";

export { PLUGIN_HOST_FEATURES, PLUGIN_SECTION_PLACEMENTS };

export const PLUGIN_API_VERSION = 2;
export const DEFAULT_PLUGIN_PRIORITY = 30;
export const PLUGIN_MAIN = "index.js";
export const PLUGIN_ACTION_TARGETS = [
  "playlist",
  "playlists",
  "album",
  "artist",
  "track",
  "page",
] as const;
export const PLUGIN_EVENTS = [
  "playlist.created",
  "playlist.changed",
  "playlist.removed",
  "album.added",
  "album.removed",
  "track.played",
  "download.queued",
  "download.finished",
  "download.failed",
  "playback.changed",
  "notification",
] as const;
export const PLUGIN_SCHEDULES = ["15m", "1h", "6h", "24h"] as const;

const text = pluginText;
const key = pluginKey;

const unique = <Item>(field: keyof Item & string) =>
  v.check<Item[], string>(
    (items) => new Set(items.map((item) => item[field])).size === items.length,
    `each ${field} must be unique`,
  );

const uniqueString = <Item extends string>(label: string) =>
  v.check<Item[], string>(
    (items) => new Set(items).size === items.length,
    `each ${label} must be unique`,
  );

const inputFields = { label: text(40), placeholder: v.optional(text(60)) };

const actionSchema = v.object({
  id: key,
  label: text(40),
  target: v.picklist(PLUGIN_ACTION_TARGETS),
  admin: v.optional(v.boolean(), false),
  background: v.optional(v.boolean(), false),
  input: v.optional(
    v.nullable(v.object({ ...inputFields, suggest: v.optional(v.boolean(), false) })),
    null,
  ),
  fields: v.optional(
    v.pipe(v.array(pluginFormFieldSchema), v.maxLength(PLUGIN_MAX_FORM_FIELDS), unique("key")),
    [],
  ),
  confirm: v.optional(v.nullable(pluginConfirmSchema), null),
});

const hostname = v.pipe(
  v.string(),
  v.toLowerCase(),
  v.regex(/^[a-z0-9.-]+\.[a-z]{2,}$/, "use a hostname like bandcamp.com"),
);

const pagesHomeSchema = v.object({
  title: text(40),
  page: v.optional(pluginPageKey, "home"),
  description: v.optional(text(160)),
});

const pagesManifestSchema = v.optional(
  v.union([
    v.boolean(),
    v.object({
      home: v.optional(v.nullable(pagesHomeSchema), null),
    }),
  ]),
  false,
);

const searchManifestSchema = v.optional(
  v.union([
    v.boolean(),
    v.object({
      label: v.optional(text(40)),
      kinds: v.optional(
        v.pipe(v.array(v.picklist(PLUGIN_SEARCH_KINDS)), v.minLength(1), uniqueString("kind")),
      ),
    }),
  ]),
  false,
);

export const pluginManifestSchema = v.object({
  id: v.pipe(
    v.string(),
    v.regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "use lowercase letters, numbers, or -"),
  ),
  name: text(60),
  version: text(40),
  api: v.pipe(v.number(), v.integer()),
  requires: v.optional(v.pipe(v.array(text(60)), v.maxLength(30), uniqueString("feature")), []),
  description: v.optional(text(300)),
  repository: v.optional(v.pipe(v.string(), v.url(), v.startsWith("https://"))),
  priority: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1000))),
  settings: v.optional(
    v.pipe(v.array(pluginAdminSettingSchema), v.maxLength(30), unique("key")),
    [],
  ),
  personalSettings: v.optional(
    v.pipe(v.array(pluginFormFieldSchema), v.maxLength(30), unique("key")),
    [],
  ),
  uses: v.optional(v.pipe(v.array(text(80)), v.maxLength(10)), []),
  actions: v.optional(v.pipe(v.array(actionSchema), v.maxLength(20), unique("id")), []),
  events: v.optional(v.pipe(v.array(v.picklist(PLUGIN_EVENTS)), uniqueString("event")), []),
  downloadSource: v.optional(
    v.nullable(
      v.pipe(
        v.object({
          tracks: v.optional(v.boolean(), true),
          albums: v.optional(v.boolean(), false),
          files: v.optional(v.boolean(), false),
          upgrades: v.optional(v.boolean(), false),
          keeps: v.optional(v.boolean(), false),
          input: v.optional(v.nullable(v.object(inputFields)), null),
        }),
        v.check((source) => source.tracks || source.albums, "needs tracks or albums"),
        v.check((source) => !source.files || source.albums, "files needs albums"),
        v.check((source) => !source.keeps || source.albums, "keeps needs albums"),
      ),
    ),
    null,
  ),
  importList: v.optional(
    v.nullable(
      v.object({
        label: text(40),
        hosts: v.pipe(v.array(hostname), v.minLength(1), v.maxLength(10)),
        sync: v.optional(v.boolean(), true),
      }),
    ),
    null,
  ),
  radio: v.optional(
    v.union([v.boolean(), v.object({ multiTrackSeed: v.optional(v.boolean(), false) })]),
    false,
  ),
  albumGroups: v.optional(v.boolean(), false),
  pages: pagesManifestSchema,
  sections: v.optional(
    v.pipe(v.array(v.picklist(PLUGIN_SECTION_PLACEMENTS)), uniqueString("section")),
    [],
  ),
  search: searchManifestSchema,
  schedule: v.optional(v.nullable(v.picklist(PLUGIN_SCHEDULES)), null),
  apiAccess: v.optional(v.boolean(), false),
  userAccess: v.optional(v.boolean(), false),
  playerControl: v.optional(v.boolean(), false),
  test: v.optional(v.boolean(), false),
});

export type PluginManifest = v.InferOutput<typeof pluginManifestSchema>;
export type PluginEvent = (typeof PLUGIN_EVENTS)[number];
export type PluginActionTarget = (typeof PLUGIN_ACTION_TARGETS)[number];
export type PluginSchedule = (typeof PLUGIN_SCHEDULES)[number];

export function manifestHasPages(manifest: PluginManifest) {
  return manifest.pages !== false;
}

export function manifestHomePage(manifest: PluginManifest) {
  if (typeof manifest.pages === "object" && manifest.pages.home) return manifest.pages.home;
  return null;
}

export function manifestSearchConfig(manifest: PluginManifest) {
  if (!manifest.search) return null;
  if (manifest.search === true) {
    return { label: manifest.name, kinds: [...PLUGIN_SEARCH_KINDS] };
  }
  return {
    label: manifest.search.label ?? manifest.name,
    kinds: manifest.search.kinds ?? [...PLUGIN_SEARCH_KINDS],
  };
}

const SCHEDULE_LABELS: Record<PluginSchedule, string> = {
  "15m": "Every 15 minutes",
  "1h": "Every hour",
  "6h": "Every 6 hours",
  "24h": "Every day",
};

const ACTION_KINDS: Record<PluginActionTarget, string> = {
  playlist: "Playlist menu",
  playlists: "Playlists menu",
  album: "Album menu",
  artist: "Artist menu",
  track: "Track menu",
  page: "Page action",
};

const SECTION_LABELS: Record<PluginSectionPlacement, string> = {
  artist: "Artist pages (loads while browsing)",
  album: "Album pages (loads while browsing)",
  playlist: "Playlist pages (loads while browsing)",
  discover: "Discover (loads on home)",
};

const downloadSourceLabel = (source: NonNullable<PluginManifest["downloadSource"]>) => {
  if (!source.albums) return "Tracks";
  return source.tracks ? "Tracks and albums" : "Albums";
};

function manifestAccessCapabilities(manifest: PluginManifest) {
  return [
    ...(manifest.personalSettings.length
      ? [{ key: "personalSettings", label: "Personal preferences", kind: "Listener settings" }]
      : []),
    ...(manifest.userAccess
      ? [{ key: "userAccess", label: "Listener access (non-admin)", kind: "Aurral API" }]
      : []),
    ...(manifest.playerControl
      ? [{ key: "playerControl", label: "Control playback on devices", kind: "Player" }]
      : []),
    ...(manifest.apiAccess ? [{ key: "api", label: "Admin access", kind: "Aurral API" }] : []),
  ];
}

function manifestSurfaceCapabilities(manifest: PluginManifest) {
  const home = manifestHomePage(manifest);
  const search = manifestSearchConfig(manifest);
  return [
    ...(manifest.radio ? [{ key: "radio", label: "Song radio", kind: "Radio" }] : []),
    ...(manifest.albumGroups
      ? [{ key: "albumGroups", label: "Track groups", kind: "Album page" }]
      : []),
    ...(manifestHasPages(manifest)
      ? [
          {
            key: "pages",
            label: home ? `Pages and home (${home.title})` : "Plugin pages",
            kind: "Pages",
          },
        ]
      : []),
    ...manifest.sections.map((placement) => ({
      key: `section:${placement}`,
      label: SECTION_LABELS[placement],
      kind: "Section",
    })),
    ...(search
      ? [{ key: "search", label: `${search.label} (runs while searching)`, kind: "Search" }]
      : []),
  ];
}

export function pluginCapabilities(manifest: PluginManifest) {
  return [
    ...manifest.actions.map((action) => ({
      key: `action:${action.id}`,
      label: action.label,
      kind: ACTION_KINDS[action.target],
    })),
    ...manifest.events.map((event) => ({
      key: `event:${event}`,
      label: event === "playback.changed" ? "Live playback (read-only)" : event,
      kind: "Event",
    })),
    ...(manifest.downloadSource
      ? [
          {
            key: "downloadSource",
            label: downloadSourceLabel(manifest.downloadSource),
            kind: "Download source",
          },
        ]
      : []),
    ...(manifest.importList
      ? [{ key: "importList", label: manifest.importList.label, kind: "Import list" }]
      : []),
    ...manifestSurfaceCapabilities(manifest),
    ...(manifest.schedule
      ? [{ key: "schedule", label: SCHEDULE_LABELS[manifest.schedule], kind: "Schedule" }]
      : []),
    ...manifestAccessCapabilities(manifest),
  ];
}
export type PluginFolder =
  | { id: string; manifest: PluginManifest; error: null }
  | { id: string; manifest: null; error: string };

export const pluginsDir = () => path.join(resolveAurralDataDir(), "plugins");
export const pluginFolder = (id: string) => path.join(pluginsDir(), id);
export const pluginDataFolder = (id: string) =>
  path.join(resolveAurralDataDir(), "plugin-data", id);

async function isFile(filePath: string) {
  return (await fs.stat(filePath).catch(() => null))?.isFile() === true;
}

function describeIssue(issue: v.BaseIssue<unknown>) {
  const at = v.getDotPath(issue);
  return at ? `${at}: ${issue.message}` : issue.message;
}

const SUPPORTED_HOST_FEATURES = new Set<string>(PLUGIN_HOST_FEATURES);

export function pluginCompatibilityError(manifest: PluginManifest) {
  if (manifest.api !== 1 && manifest.api !== PLUGIN_API_VERSION)
    return `Needs plugin API ${manifest.api}. This Aurral runs plugin API ${PLUGIN_API_VERSION}.`;
  const missing = manifest.requires.filter((feature) => !SUPPORTED_HOST_FEATURES.has(feature));
  return missing.length
    ? `Needs unsupported plugin features: ${missing.join(", ")}. Update Aurral to use this plugin.`
    : null;
}

export async function readPluginManifestAt(
  folder: string,
): Promise<{ manifest: PluginManifest; error: null } | { manifest: null; error: string }> {
  const raw = await fs.readFile(path.join(folder, "manifest.json"), "utf8").catch(() => null);
  if (raw === null) return { manifest: null, error: "manifest.json is missing" };
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { manifest: null, error: "manifest.json is not valid JSON" };
  }
  const parsed = v.safeParse(pluginManifestSchema, json);
  if (!parsed.success) {
    const [issue] = parsed.issues;
    return { manifest: null, error: `manifest.json ${describeIssue(issue)}` };
  }
  const manifest = parsed.output;
  const error = pluginCompatibilityError(manifest);
  if (error) return { manifest: null, error };
  if (!(await isFile(path.join(folder, PLUGIN_MAIN))))
    return { manifest: null, error: `${PLUGIN_MAIN} is missing` };
  return { manifest, error: null };
}

export type { PluginHostFeature, PluginSectionPlacement };

async function readPluginFolder(id: string): Promise<PluginFolder> {
  const read = await readPluginManifestAt(pluginFolder(id));
  if (!read.manifest) return { id, ...read };
  if (read.manifest.id !== id)
    return { id, manifest: null, error: `The folder has to be named ${read.manifest.id}` };
  return { id, ...read };
}

export async function scanPluginFolders() {
  const dir = pluginsDir();
  await fs.mkdir(dir, { recursive: true });
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const ids = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort();
  return Promise.all(ids.map(readPluginFolder));
}
