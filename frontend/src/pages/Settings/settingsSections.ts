import { onPhone } from "../../utils/server.ts";
import type { HistoryServerProvider } from "../../utils/api/endpoints/listeningHistory";
import {
  Activity,
  Bell,
  Database,
  Download,
  Globe,
  Headphones,
  Laptop,
  Library,
  Monitor,
  Puzzle,
  Smartphone,
  User,
  Users,
} from "../../components/icons";

const SETTINGS_SECTIONS = [
  { id: "profile", label: "Profile", icon: User, group: "account" },
  { id: "listening", label: "Listening", icon: Headphones, group: "account" },
  { id: "appearance", label: "Appearance", icon: Monitor, group: "account" },
  { id: "my-plugins", label: "My plugins", icon: Puzzle, group: "account" },
  {
    id: "desktop",
    label: onPhone ? "This phone" : "Desktop",
    icon: onPhone ? Smartphone : Laptop,
    group: "account",
    desktopOnly: true,
  },
  { id: "library", label: "Library", icon: Library, group: "music" },
  { id: "downloads", label: "Downloads", icon: Download, group: "music" },
  { id: "connect", label: "Connect", icon: Globe, group: "server" },
  { id: "users", label: "Users", icon: Users, group: "server" },
  { id: "notifications", label: "Notifications", icon: Bell, group: "server" },
  { id: "plugins", label: "Plugins", icon: Puzzle, group: "server" },
  { id: "system", label: "System", icon: Activity, group: "server" },
  { id: "metadata", label: "Metadata", icon: Database, group: "server", hidden: true },
] as const;

type SettingsSection = (typeof SETTINGS_SECTIONS)[number];
export type SettingsSectionId = SettingsSection["id"];
type SettingsGroupId = SettingsSection["group"];

export const SETTINGS_GROUPS: readonly { id: SettingsGroupId; label: string }[] = [
  { id: "account", label: "Account" },
  { id: "music", label: "Music" },
  { id: "server", label: "Server" },
];

const LEGACY_SECTION_ALIASES: Record<string, (item: string) => string> = {
  "shared-links": () => "profile/shared-links",
  general: () => "system",
  status: (item) => (item ? `system/${item}` : "system"),
  monitoring: (item) => (item === "excluded" ? "library/excluded" : "library/monitoring"),
  discovery: (item) => (item ? `notifications/${item}` : "notifications"),
};

export function normalizeSettingsPath(path: string | null) {
  if (!path) return path;
  if (path === "appearance/themes") return "appearance";
  const [sectionId = "", item = ""] = path.split("/");
  const alias = Object.hasOwn(LEGACY_SECTION_ALIASES, sectionId)
    ? LEGACY_SECTION_ALIASES[sectionId]
    : undefined;
  return alias ? alias(item) : path;
}

const sectionAllowed = (section: SettingsSection, canManageServer: boolean, desktop: boolean) =>
  (section.group === "account" || canManageServer) && (!("desktopOnly" in section) || desktop);

export const visibleSettingsSections = (canManageServer: boolean, desktop = false) =>
  SETTINGS_SECTIONS.filter(
    (section) => !("hidden" in section) && sectionAllowed(section, canManageServer, desktop),
  );

const findSection = (id: string) => SETTINGS_SECTIONS.find((section) => section.id === id);

export function resolveSettingsPath(
  path: string | null,
  canManageServer: boolean,
  desktop = false,
) {
  const normalized = normalizeSettingsPath(path);
  const [sectionId = "", item = ""] = (normalized || "").split("/");
  const section = findSection(sectionId);
  if (!section || !sectionAllowed(section, canManageServer, desktop)) {
    return { section: SETTINGS_SECTIONS[0], item: null };
  }
  return { section, item: item || null };
}

export type SettingsSearchContext = {
  canManageServer: boolean;
  desktop: boolean;
  signInMethods: boolean;
  googleOAuth: boolean;
  friendLibraries: boolean;
  pluginsInstalled: boolean;
  connectEnabled: boolean;
  historyServers: readonly HistoryServerProvider[];
};

type SettingsSearchEntry =
  | string
  | {
      keywords?: string;
      item?: string;
      when?: (context: SettingsSearchContext) => boolean;
      group?: string | null;
    };

const SETTINGS_SEARCH: Record<SettingsSectionId, Record<string, SettingsSearchEntry>> = {
  profile: {
    "Share listening on this server": { group: null, keywords: "privacy blend sharing" },
    "Aurral account": "aurral.org link unlink handle community publish friends",
    Billing: {
      item: "aurral-account",
      keywords: "aurral.org polar subscription plan invoice cancel trial connect servers",
    },
    "Security & access": "API key X-Api-Key api_key token copy rotate",
    Password: { item: "password", keywords: "change current new confirm local" },
    "Sign-in methods": {
      item: "sign-in",
      keywords: "Google SSO OIDC single sign-on connect linked accounts",
      when: (context) => context.signInMethods,
    },
    Devices: { item: "devices", keywords: "sessions sign out music.aurral.org subsonic connect" },
    "Shared links": {
      item: "shared-links",
      keywords: "share playlist artist album revoke expire",
    },
  },
  listening: {
    Playback: "volume leveling replaygain loudness",
    Recommendations: "discovery tastes reset more like this less like this",
    "Bring your own history": {
      item: "history",
      keywords: "listening history services import plays",
    },
    Scrobbling: { item: "scrobbling", keywords: "send new plays services" },
    Blocklist: { item: "blocklist", keywords: "block unblock blocked artists genres hide" },
    ListenBrainz: { item: "listenbrainz", keywords: "scrobbling user token listening history" },
    Koito: { item: "koito", keywords: "scrobbling API key URL listening history" },
    "Spotify or YouTube Music": {
      item: "spotify",
      keywords: "imported history streaming history data export import zip google takeout",
    },
    Navidrome: {
      item: "navidrome",
      when: (context) => context.historyServers.includes("navidrome"),
      keywords: "listening history plays import Subsonic",
    },
    Plex: {
      item: "plex",
      when: (context) => context.historyServers.includes("plex"),
      keywords: "listening history plays import Plexamp",
    },
    Jellyfin: {
      item: "jellyfin",
      when: (context) => context.historyServers.includes("jellyfin"),
      keywords: "listening history plays import Playback Reporting",
    },
  },
  appearance: {
    "Color scheme": "dark light system mode",
    Theme: "themes presets colors custom create edit",
    "Immersive mode": { group: "Theme", keywords: "artwork tint player album colors" },
  },
  "my-plugins": {
    "My plugins": "personal plugin preferences credentials accounts pin sidebar hide sections",
  },
  desktop: {
    App: "open at login startup run in the background start with phone run Aurral on this computer discord rich presence",
    Updates: "version check for updates download restart channel stable nightly",
    "Local server": "share on your network LAN address phone Subsonic server data folder",
  },
  library: {
    Folders: "music",
    "Library folder": { item: "folder", keywords: "downloads path media root" },
    "Playlist files": {
      item: "playlist-files",
      keywords: "M3U Navidrome Plex Jellyfin media server playlists owner",
    },
    "Read-only folders": { group: "Folders", keywords: "existing music never changes remove" },
    "Add read-only folder": { item: "add-folder", keywords: "add a folder" },
    "Friend libraries": {
      item: "friends",
      keywords: "friends share connect",
      when: (context) => context.friendLibraries,
    },
    Tools: "",
    "Followed artists": "monitor monitoring follow artists downloads releases exclusions",
    "Default rules": {
      item: "monitoring",
      keywords:
        "follow download rules monitor artists back catalogue discography existing and new releases only advanced latest since year albums EPs singles live compilations soundtracks remixes demos DJ mixes mixtapes edition deluxe expanded top tracks popular",
    },
    "Excluded music": {
      item: "excluded",
      keywords: "removed from monitoring excluded deleted albums tracks allow again exclusions",
    },
    "Import a folder": {
      item: "import",
      keywords:
        "watch tracks albums monitor ingest existing music move copy hardlink keep originals fill in missing tags",
    },
    "Clean up Library": {
      item: "cleanup",
      keywords: "rename organize tags files naming folders",
    },
  },
  downloads: {
    "Download sources": "download clients priority order reorder drag track album priority",
    "Add source": { item: "add-client", keywords: "add client setup" },
    "Remote path mappings": {
      item: "mappings",
      keywords: "download client path mapping remote paths local docker add mapping connections",
    },
    slskd: { item: "slskd", keywords: "Soulseek download client" },
    NZBGet: { item: "nzbget", keywords: "Usenet download client completed download path category" },
    SABnzbd: { item: "sabnzbd", keywords: "Usenet download client category" },
    Tidarr: { item: "tidarr", keywords: "Tidal download client" },
    qBittorrent: { item: "qbittorrent", keywords: "torrent download client category" },
    "yt-dlp": { item: "ytdlp", keywords: "YouTube download client staging cookies" },
    deemix: { item: "deemix", keywords: "Deezer download client bitrate" },
    Prowlarr: {
      item: "prowlarr",
      keywords: "indexers indexer manager search usenet torrent routing priority connections",
    },
    Quality: "lossless smaller files preferred quality preference custom FLAC MP3 AAC",
    "Automatic upgrades": { group: "Quality", keywords: "upgrade tracks" },
    "Advanced quality": {
      item: "quality",
      keywords:
        "quality profile tiers FLAC MP3 AAC M4A 128 192 256 320 bitrate hi-res allowed formats rank cutoff upgrade interval exclusions",
    },
  },
  connect: {
    Connect:
      "set up aurral connect connection remote access away from home tunnel aurral.dev address subdomain music.aurral.org subsonic apps household billing subscribe trial online turn off",
    "Server details": {
      keywords: "server name address slug Sign in with Aurral Connect aurral.org",
      when: (context) => context.connectEnabled,
    },
  },
  users: {
    Users: "create edit add account permissions roles suspended disabled claim",
    "Sign-in & access":
      "LAN bypass authentication local network auto-login allow aurral accounts aurral.org link publish community playlists friends Aurral Connect turn off",
    Google: {
      item: "google",
      keywords: "OAuth sign in client ID secret redirect SSO",
      when: (context) => context.googleOAuth,
    },
    "Default permissions": { item: "defaults", keywords: "new users permissions SSO register" },
  },
  notifications: {
    Webhooks: "HTTP callbacks headers body events Gotify push ntfy Discord",
  },
  plugins: {
    Installed: {
      keywords: "add-ons extensions integrations download sources playlist actions updates",
      when: (context) => context.pluginsInstalled,
    },
    Available: "official catalog plugins install community github topic",
    "Build with an agent": "MCP developer key Claude Codex prompt",
    "Safe mode": "turn off all plugins troubleshoot bug report",
  },
  system: {
    General: "date and time format all users API key X-Api-Key api_key admin authentication rotate",
    Cache: "clear cache cached data artwork metadata discovery refresh status",
    Backup:
      "nightly connect back up restore export import download upload config database migrate move server",
    About:
      "version runtime application build uptime environment platform container database path data directory supporter key donate",
    Storage: { item: "storage", keywords: "disk space health free paths run checks status" },
    Tasks: {
      item: "tasks",
      keywords: "scheduled workers queue jobs running failed retry stale status",
    },
    Logs: { item: "logs", keywords: "errors warnings problems status" },
  },
  metadata: {
    "Metadata server": "AurralBrainz data.aurral.org MusicBrainz provider base URL",
  },
};

const normalizeSearchText = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

export const SETTINGS_SEARCH_ITEMS = SETTINGS_SECTIONS.flatMap((section) =>
  Object.entries({ [section.label]: "", ...SETTINGS_SEARCH[section.id] }).map(([label, entry]) => {
    const {
      keywords = "",
      item,
      when,
      group = item || label === section.label ? null : label,
    } = typeof entry === "string" ? { keywords: entry } : entry;
    const searchText = normalizeSearchText(`${section.label} ${label} ${keywords}`);
    return {
      key: `${section.id}:${label}`,
      label,
      section,
      path: item ? `${section.id}/${item}` : section.id,
      group,
      when,
      labelText: normalizeSearchText(label),
      labelWords: normalizeSearchText(`${section.label} ${label}`).split(" "),
      searchText,
      words: searchText.split(" "),
    };
  }),
);

export type SettingsSearchResult = (typeof SETTINGS_SEARCH_ITEMS)[number];

export function searchSettings(query: string, context: SettingsSearchContext) {
  const normalized = normalizeSearchText(query);
  if (!normalized) return [];
  const terms = normalized.split(" ");
  const hits = SETTINGS_SEARCH_ITEMS.filter(
    (item) =>
      sectionAllowed(item.section, context.canManageServer, context.desktop) &&
      (!item.when || item.when(context)) &&
      terms.every((term) => item.searchText.includes(term)),
  );
  const rank = (item: SettingsSearchResult) => {
    if (item.labelText === normalized) return 0;
    if (terms.every((term) => item.labelWords.includes(term))) return 1;
    if (terms.every((term) => item.words.includes(term))) return 2;
    if (terms.every((term) => item.labelWords.some((word) => word.startsWith(term)))) return 3;
    return 4;
  };
  return hits.sort((a, b) => rank(a) - rank(b));
}
