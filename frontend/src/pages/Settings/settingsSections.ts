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
  User,
  Users,
} from "../../components/icons";

export const SETTINGS_SECTIONS = [
  { id: "profile", label: "Profile", icon: User, group: "account" },
  { id: "listening", label: "Listening", icon: Headphones, group: "account" },
  { id: "appearance", label: "Appearance", icon: Monitor, group: "account" },
  { id: "desktop", label: "Desktop", icon: Laptop, group: "account", desktopOnly: true },
  { id: "library", label: "Library", icon: Library, group: "music" },
  { id: "downloads", label: "Downloads", icon: Download, group: "music" },
  { id: "connect", label: "Connect", icon: Globe, group: "server" },
  { id: "users", label: "Users", icon: Users, group: "server" },
  { id: "notifications", label: "Notifications", icon: Bell, group: "server" },
  { id: "plugins", label: "Plugins", icon: Puzzle, group: "server" },
  { id: "system", label: "System", icon: Activity, group: "server" },
  { id: "metadata", label: "Metadata", icon: Database, group: "server", hidden: true },
] as const;

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];
export type SettingsSectionId = SettingsSection["id"];
export type SettingsGroupId = SettingsSection["group"];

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
  sidebarArt: boolean;
};

type SettingsSearchEntry =
  | string
  | {
      keywords?: string;
      item?: string;
      when?: Exclude<keyof SettingsSearchContext, "canManageServer" | "desktop">;
    };

const SETTINGS_SEARCH: Record<SettingsSectionId, Record<string, SettingsSearchEntry>> = {
  profile: {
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
      when: "signInMethods",
    },
    Devices: { item: "devices", keywords: "sessions sign out music.aurral.org subsonic connect" },
    "Shared links": {
      item: "shared-links",
      keywords: "share playlist artist album revoke expire",
    },
  },
  listening: {
    Playback: "volume leveling replaygain loudness",
    Services: "scrobbling listening history recommendations",
    "Discovery tastes": "mode safer balanced deeper reset more like this less like this",
    Blocklist: { item: "blocklist", keywords: "block unblock blocked artists genres hide" },
    ListenBrainz: { item: "listenbrainz", keywords: "scrobbling user token listening history" },
    Koito: { item: "koito", keywords: "scrobbling API key URL listening history" },
    Spotify: { item: "spotify", keywords: "streaming history data export import zip" },
    Navidrome: { item: "navidrome", keywords: "listening history plays import Subsonic" },
    Plex: { item: "plex", keywords: "listening history plays import Plexamp" },
    Jellyfin: { item: "jellyfin", keywords: "listening history plays import Playback Reporting" },
  },
  appearance: {
    "Color scheme": "dark light system mode",
    Theme: "presets custom colors import immersive mode artwork tint",
    "Artist pages": "YouTube music videos hide",
    Sidebar: { keywords: "environment art backdrop", when: "sidebarArt" },
  },
  desktop: {
    App: "open at login startup tray menu bar run Aurral on this computer",
    Updates: "version check for updates download restart channel stable nightly",
    "Server on this computer":
      "share on your network LAN address phone Subsonic server data folder",
  },
  library: {
    "Library folder": "downloads path media root",
    "Playlist files": "M3U Navidrome Plex Jellyfin media server playlists owner",
    "Read-only folders": "existing music never changes",
    Monitoring: "monitor artists releases exclusions",
    "Default rules": {
      item: "monitoring",
      keywords:
        "monitor artists back catalogue discography new releases latest since year albums EPs singles live compilations soundtracks remixes demos DJ mixes mixtapes edition deluxe expanded top tracks popular",
    },
    "Removed from monitoring": {
      item: "excluded",
      keywords: "excluded deleted albums tracks allow again exclusions",
    },
    "Import a folder": {
      item: "import",
      keywords: "ingest existing music move copy hardlink keep originals fill in missing tags",
    },
    "Clean up Library": {
      item: "cleanup",
      keywords: "rename organize tags files naming folders",
    },
  },
  downloads: {
    "Download clients": "add client priority order reorder drag sources",
    "Remote path mappings": "download client path mapping remote local docker",
    slskd: { item: "slskd", keywords: "Soulseek download client" },
    NZBGet: { item: "nzbget", keywords: "Usenet download client" },
    SABnzbd: { item: "sabnzbd", keywords: "Usenet download client" },
    Tidarr: { item: "tidarr", keywords: "Tidal download client" },
    qBittorrent: { item: "qbittorrent", keywords: "torrent download client" },
    "yt-dlp": { item: "ytdlp", keywords: "YouTube download client staging cookies" },
    deemix: { item: "deemix", keywords: "Deezer download client bitrate" },
    Prowlarr: {
      item: "prowlarr",
      keywords: "indexers indexer manager search usenet torrent priority",
    },
    Quality: "lossless smaller files quality preference FLAC MP3 AAC",
    "Advanced quality": {
      item: "quality",
      keywords:
        "quality profile tiers FLAC MP3 AAC M4A 128 192 256 320 bitrate hi-res allowed formats rank cutoff automatic upgrades interval",
    },
  },
  connect: {
    Connection:
      "Aurral Connect remote access away from home tunnel aurral.dev address subdomain music.aurral.org subsonic apps household billing subscribe trial online turn off",
    "Server details": "server name address slug Sign in with Aurral Connect aurral.org",
  },
  users: {
    Users: "create edit add account permissions roles suspended disabled claim",
    "Sign-in & access":
      "LAN bypass authentication local network auto-login aurral.org accounts link publish community playlists friends Aurral Connect turn off",
    Google: {
      item: "google",
      keywords: "OAuth sign in client ID secret redirect SSO",
      when: "googleOAuth",
    },
    "Default permissions": { item: "defaults", keywords: "new users permissions SSO register" },
  },
  notifications: {
    Inbox: "upcoming releases shows artist news recommended discoveries",
    Sources: "discovery concerts events RSS articles feeds",
    Ticketmaster: {
      item: "ticketmaster",
      keywords: "local shows concerts events consumer key radius discovery",
    },
    News: { item: "news", keywords: "RSS articles feeds discovery" },
    Webhooks: "HTTP callbacks headers body events Gotify push ntfy Discord",
  },
  plugins: {
    Installed: "add-ons extensions integrations download sources playlist actions updates",
    Available: "official catalog plugins install community github topic",
    "Build with an agent": "MCP developer key Claude Codex prompt",
    "Safe mode": "turn off all plugins troubleshoot bug report",
  },
  system: {
    General: "date and time format all users API key X-Api-Key api_key admin authentication rotate",
    Cache: "clear cache artwork metadata discovery refresh status",
    Backup: "back up restore export import download upload config database migrate move server",
    About:
      "version runtime application build uptime environment platform container database path data directory",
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
    const { keywords = "", item, when } = typeof entry === "string" ? { keywords: entry } : entry;
    const group = item || label === section.label ? null : label;
    return {
      key: `${section.id}:${label}`,
      label,
      section,
      path: item ? `${section.id}/${item}` : section.id,
      group,
      when,
      labelText: normalizeSearchText(`${section.label} ${label}`),
      searchText: normalizeSearchText(`${section.label} ${label} ${keywords}`),
    };
  }),
);

export type SettingsSearchResult = (typeof SETTINGS_SEARCH_ITEMS)[number];

export function searchSettings(query: string, context: SettingsSearchContext) {
  const terms = normalizeSearchText(query).split(" ").filter(Boolean);
  if (!terms.length) return [];
  const matches = (text: string) => terms.every((term) => text.includes(term));
  const hits = SETTINGS_SEARCH_ITEMS.filter(
    (item) =>
      sectionAllowed(item.section, context.canManageServer, context.desktop) &&
      (!item.when || context[item.when]) &&
      matches(item.searchText),
  );
  const rank = (item: SettingsSearchResult) => {
    if (!matches(item.labelText)) return 2;
    return item.label === item.section.label ? 0 : 1;
  };
  return hits.sort((a, b) => rank(a) - rank(b));
}
