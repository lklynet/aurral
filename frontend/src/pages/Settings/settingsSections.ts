import {
  Activity,
  Bell,
  Compass,
  Database,
  Download,
  Eye,
  Globe,
  Headphones,
  Library,
  Link,
  Mic,
  Monitor,
  Puzzle,
  SlidersHorizontal,
  User,
  Users,
  Volume2,
} from "../../components/icons";

export const SETTINGS_SECTIONS = [
  { id: "profile", label: "Profile", icon: User, group: "account" },
  { id: "listening", label: "Listening", icon: Headphones, group: "account" },
  { id: "appearance", label: "Appearance", icon: Monitor, group: "account" },
  { id: "shared-links", label: "Shared links", icon: Link, group: "account" },
  { id: "sonos", label: "Sonos", icon: Volume2, group: "account" },
  { id: "general", label: "General", icon: SlidersHorizontal, group: "server" },
  { id: "connect", label: "Connect", icon: Globe, group: "server" },
  { id: "users", label: "Users", icon: Users, group: "server" },
  { id: "library", label: "Library", icon: Library, group: "server" },
  { id: "monitoring", label: "Monitoring", icon: Eye, group: "server" },
  { id: "downloads", label: "Downloads", icon: Download, group: "server" },
  { id: "discovery", label: "Discovery", icon: Compass, group: "server" },
  { id: "podcasts", label: "Podcasts", icon: Mic, group: "server" },
  { id: "notifications", label: "Notifications", icon: Bell, group: "server" },
  { id: "plugins", label: "Plugins", icon: Puzzle, group: "server", beta: true },
  { id: "status", label: "Status", icon: Activity, group: "server" },
  { id: "metadata", label: "Metadata", icon: Database, group: "server", hidden: true },
] as const;

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];
export type SettingsSectionId = SettingsSection["id"];
export type SettingsGroupId = SettingsSection["group"];

export const SETTINGS_GROUPS: readonly { id: SettingsGroupId; label: string }[] = [
  { id: "account", label: "Account" },
  { id: "server", label: "Server" },
];

export const visibleSettingsSections = (canManageServer: boolean) =>
  SETTINGS_SECTIONS.filter(
    (section) => !("hidden" in section) && (section.group === "account" || canManageServer),
  );

const findSection = (id: string) => SETTINGS_SECTIONS.find((section) => section.id === id);

export function resolveSettingsPath(path: string | null, canManageServer: boolean) {
  const [sectionId = "", item = ""] = (path || "").split("/");
  const section = findSection(sectionId);
  if (!section || (section.group === "server" && !canManageServer)) {
    const fallback = canManageServer ? findSection("general") : undefined;
    return { section: fallback ?? SETTINGS_SECTIONS[0], item: null };
  }
  return { section, item: item || null };
}

export type SettingsSearchContext = {
  canManageServer: boolean;
  signInMethods: boolean;
  sidebarArt: boolean;
};

type SettingsSearchEntry =
  | string
  | {
      keywords?: string;
      item?: string;
      when?: Exclude<keyof SettingsSearchContext, "canManageServer">;
    };

const SETTINGS_SEARCH: Record<SettingsSectionId, Record<string, SettingsSearchEntry>> = {
  profile: {
    Password: "change current new confirm local",
    "Sign-in methods": {
      keywords: "Google SSO OIDC single sign-on connect linked accounts",
      when: "signInMethods",
    },
    "API access": "API key X-Api-Key api_key token copy rotate",
    "aurral.org account": "link unlink handle community publish",
  },
  listening: {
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
  "shared-links": {
    "Shared links": "share playlist artist album revoke expire",
  },
  sonos: {
    "Sonos S2 setup":
      "developer portal SMAPI endpoint reporting redirect integration sandbox household",
    "Sonos S1 only": "speaker IP register custom music service customsd",
    "Linked Sonos": "unlink revoke link account",
  },
  general: {
    Display: "date and time format all users",
    "API access": "API key X-Api-Key api_key admin authentication copy rotate",
    Backup: "back up restore export import download upload config database migrate move server",
  },
  connect: {
    Connection:
      "remote access tunnel aurral.dev subdomain music.aurral.org subsonic billing trial online disable turn off",
    "Server details": "server name address prefix slug sign in with aurral",
  },
  users: {
    Users: "create edit add account permissions roles suspended disabled claim",
    "Sign-in": "SSO OIDC single sign-on login form",
    "Single sign-on (OIDC)": {
      item: "oidc",
      keywords:
        "OpenID Connect PocketID Authentik Keycloak issuer client ID secret redirect scopes",
    },
    "Local network auto-login": "LAN bypass authentication",
    "aurral.org": "accounts link publish community playlists turn off",
    Google: { item: "google", keywords: "OAuth sign in client ID secret redirect" },
    "Default permissions": { item: "defaults", keywords: "new users permissions SSO register" },
  },
  library: {
    "Library folder": "downloads path media root",
    "Playlist files": "M3U Navidrome Plex Jellyfin media server playlists owner",
    "Read-only folders": "existing music never changes",
    "Import a folder":
      "ingest existing music move copy hardlink keep originals fill in missing tags",
    "Clean up Library": "rename organize tags files naming folders",
  },
  monitoring: {
    "Default rules":
      "monitor artists back catalogue discography new releases latest since year albums EPs singles live compilations soundtracks remixes demos DJ mixes mixtapes edition deluxe expanded top tracks popular",
    "Removed from monitoring": "excluded deleted albums tracks allow again exclusions",
  },
  downloads: {
    "Download clients": "add client priority order reorder drag sources",
    "Remote path mappings": "download client path mapping remote local docker",
    slskd: { item: "slskd", keywords: "Soulseek download client" },
    NZBGet: { item: "nzbget", keywords: "Usenet download client" },
    SABnzbd: { item: "sabnzbd", keywords: "Usenet download client" },
    Tidarr: { item: "tidarr", keywords: "Tidal download client" },
    qBittorrent: { item: "qbittorrent", keywords: "torrent download client" },
    Transmission: { item: "transmission", keywords: "torrent download client" },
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
  discovery: {
    Status: "artwork cache clear",
    Ticketmaster: {
      item: "ticketmaster",
      keywords: "local shows concerts events consumer key radius",
    },
    News: { item: "news", keywords: "RSS articles feeds" },
  },
  podcasts: {
    Storage: "podcast storage limit disk space gigabytes cleanup reconcile episodes",
    Downloads: "podcast episodes queue failed retry waiting",
    Feeds: "podcast RSS refresh interval check new episodes",
    Directories: "podcast Apple Podcasts iTunes Podcast Index key secret search trending",
  },
  notifications: {
    Inbox: "upcoming releases shows artist news recommended discoveries",
    Webhooks: "HTTP callbacks headers body events Gotify push ntfy Discord",
  },
  plugins: {
    Installed: "add-ons extensions integrations download sources playlist actions updates",
    "Install from a link": "GitHub repo zip add install plugin",
    "Build with an agent": "MCP developer key Claude Codex prompt",
    "Safe mode": "turn off all plugins troubleshoot bug report",
  },
  status: {
    About:
      "version runtime application build uptime environment platform container database path data directory",
    Storage: { item: "storage", keywords: "disk space health free paths run checks" },
    Tasks: { item: "tasks", keywords: "scheduled workers queue jobs running failed retry stale" },
    Logs: { item: "logs", keywords: "errors warnings problems" },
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
      (item.section.group === "account" || context.canManageServer) &&
      (!item.when || context[item.when]) &&
      matches(item.searchText),
  );
  const rank = (item: SettingsSearchResult) =>
    !matches(item.labelText) ? 2 : item.label === item.section.label ? 0 : 1;
  return hits.sort((a, b) => rank(a) - rank(b));
}
