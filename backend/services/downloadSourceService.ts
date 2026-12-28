import { isOwnKey } from "../../lib/ownKey.ts";
import { dbOps } from "../db/helpers/index.ts";
import { prowlarrClient } from "./prowlarrClient.ts";
import { getDownloadClients, usenetClientOf } from "./download/downloadClientSettings.ts";
import { activePluginSources, pluginSourceLabel } from "./plugins/pluginStore.ts";
import type { DownloadJob } from "./downloadJobs/downloadTracker.ts";

const SOURCE_LABELS = {
  slskd: "Soulseek",
  usenet: "Usenet",
  tidarr: "Tidarr",
  deemix: "deemix",
  ytdlp: "yt-dlp",
  qbittorrent: "qBittorrent",
  share: "Aurral share",
};

function normalizePriority(value: unknown, fallback: number) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.trunc(parsed);
}

function normalizeAlbumPriority(value: unknown) {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
}

const ranks = (
  settings: { priority?: unknown; albumPriority?: unknown } | undefined,
  fallback: number,
) => ({
  priority: normalizePriority(settings?.priority, fallback),
  albumPriority: normalizeAlbumPriority(settings?.albumPriority),
});

function getDownloadSourceStatus() {
  const { integrations } = dbOps.getSettings();
  const clients = getDownloadClients();
  const slskdEnabled = integrations.slskd?.enabled === true;
  const usenetSettings = integrations[usenetClientOf(clients).key];
  const prowlarrConfigured = prowlarrClient.isConfigured();
  const nzbgetConfigured = clients.nzbget.isConfigured();
  const sabnzbdConfigured = clients.sabnzbd.isConfigured();
  const usenetConfigured = prowlarrConfigured && (nzbgetConfigured || sabnzbdConfigured);
  return {
    slskd: {
      id: "slskd" as const,
      label: SOURCE_LABELS.slskd,
      enabled: slskdEnabled,
      configured: slskdEnabled && clients.slskd.isConfigured(),
      ...ranks(integrations.slskd, 10),
    },
    usenet: {
      id: "usenet" as const,
      label: SOURCE_LABELS.usenet,
      enabled: usenetConfigured,
      configured: usenetConfigured,
      ...ranks(usenetSettings, 20),
      prowlarrConfigured,
      nzbgetConfigured,
      sabnzbdConfigured,
    },
    tidarr: {
      id: "tidarr" as const,
      label: SOURCE_LABELS.tidarr,
      enabled: integrations.tidarr?.enabled === true,
      configured: clients.tidarr.isConfigured(),
      ...ranks(integrations.tidarr, 20),
    },
    deemix: {
      id: "deemix" as const,
      label: SOURCE_LABELS.deemix,
      enabled: clients.deemix.isEnabled(),
      configured: clients.deemix.isConfigured(),
      ...ranks(integrations.deemix, 15),
    },
    ytdlp: {
      id: "ytdlp" as const,
      label: SOURCE_LABELS.ytdlp,
      enabled: clients.ytdlp.isEnabled(),
      configured: clients.ytdlp.isConfigured(),
      priority: normalizePriority(integrations.ytdlp?.priority, 50),
    },
    qbittorrent: {
      id: "qbittorrent" as const,
      label: SOURCE_LABELS.qbittorrent,
      enabled: clients.qbittorrent.getStatus().enabled,
      configured: prowlarrConfigured && clients.qbittorrent.isConfigured(),
      ...ranks(integrations.qbittorrent, 30),
    },
  };
}

export type SourceOrder = "track" | "album";

const sourceRank = (
  source: { priority: number; albumPriority?: number | null },
  order: SourceOrder,
) => (order === "album" ? (source.albumPriority ?? source.priority) : source.priority);

export const isDownloadSourceEnabled = (sourceId: string) =>
  getEnabledDownloadSources().some((source) => source.id === sourceId);

export function getEnabledDownloadSources(order: SourceOrder = "track") {
  const status = getDownloadSourceStatus();
  const sources = [];
  if (status.slskd.configured) sources.push(status.slskd);
  if (status.usenet.configured) sources.push(status.usenet);
  if (status.tidarr.configured) sources.push(status.tidarr);
  if (status.deemix.configured) sources.push(status.deemix);
  if (status.ytdlp.configured) sources.push(status.ytdlp);
  if (status.qbittorrent.configured) sources.push(status.qbittorrent);
  sources.push(...activePluginSources());
  return sources.sort(
    (left, right) =>
      sourceRank(left, order) - sourceRank(right, order) || left.id.localeCompare(right.id),
  );
}

const ALBUM_GRAB_SOURCE_IDS = ["slskd", "usenet", "tidarr", "deemix", "qbittorrent"];

// Sources whose search knows the quality a track already has, so an upgrade
// asks them only for better copies.
export const upgradeSourceIds = () => [
  "slskd",
  "usenet",
  "tidarr",
  "deemix",
  "qbittorrent",
  ...activePluginSources()
    .filter((source) => source.upgrades)
    .map((source) => source.id),
];

type SourceRequest = Partial<Pick<DownloadJob, "requestKind" | "sourceVideoId">> | null | undefined;
type EnabledSource = ReturnType<typeof getEnabledDownloadSources>[number];

const servesTracks = (source: EnabledSource) => !("keeps" in source && source.keeps);

export function exclusiveAlbumSource(sources = getEnabledDownloadSources("album")) {
  return sources.find((source) => "exclusiveAlbums" in source && source.exclusiveAlbums);
}

export function sourcesFor(job: SourceRequest, order: SourceOrder = "track") {
  const sources = getEnabledDownloadSources(order);
  if (job?.requestKind !== "album") {
    const trackSources = sources.filter(servesTracks);
    if (!job?.sourceVideoId) return trackSources;
    // The video an import named comes before any search.
    return trackSources.toSorted((a, b) => Number(b.id === "ytdlp") - Number(a.id === "ytdlp"));
  }
  const exclusive = exclusiveAlbumSource(sources);
  return exclusive ? [exclusive] : sources;
}

export const isAlbumGrabSource = (source: { id: string; albums?: boolean }) =>
  ALBUM_GRAB_SOURCE_IDS.includes(source.id) || source.albums === true;

export const isAlbumGrabSourceId = (id: string) =>
  ALBUM_GRAB_SOURCE_IDS.includes(id) ||
  activePluginSources().some((source) => source.id === id && source.albums);

// The enabled sources that download only a track and rank above every
// enabled album source, in priority order. A track request searches these
// before its release.
export function getQuickSearchSources(job: DownloadJob) {
  const sources = sourcesFor(job);
  const firstAlbumSource = sources.findIndex(isAlbumGrabSource);
  return firstAlbumSource > 0 ? sources.slice(0, firstAlbumSource).map((source) => source.id) : [];
}

export function isAlbumGrabSourceConfigured(job: DownloadJob) {
  return sourcesFor(job).some(isAlbumGrabSource);
}

export function isAnyDownloadSourceConfigured() {
  return getEnabledDownloadSources().length > 0;
}

export function getDownloadSourceNotConfiguredMessage() {
  const status = getDownloadSourceStatus();
  const pieces = [];
  if (!status.slskd.configured) pieces.push("slskd");
  if (!status.usenet.configured) pieces.push("Prowlarr + SABnzbd/NZBGet");
  if (!status.tidarr.configured) pieces.push("Tidarr");
  if (!status.deemix.configured) pieces.push("deemix");
  if (!status.ytdlp.configured) pieces.push("yt-dlp");
  if (!status.qbittorrent.configured) pieces.push("Prowlarr + qBittorrent");
  return `No download source is configured. Configure ${pieces.join(" or ")} in Settings → Downloads, or turn on a download source plugin, to enable downloads for flows and playlists.`;
}

export function getNoSourceMessage(job: Partial<Pick<DownloadJob, "requestKind">> | null) {
  const sources = getEnabledDownloadSources();
  if (sources.length === 0 || job?.requestKind === "album" || sources.some(servesTracks))
    return getDownloadSourceNotConfiguredMessage();
  const labels = sources.map((source) => source.label).join(" and ");
  return `Only requested albums go to ${labels}. Add a download source for single tracks in Settings → Downloads.`;
}

export function getSourceLabel(sourceId: string | null | undefined) {
  const id = String(sourceId || "");
  return (
    (isOwnKey(SOURCE_LABELS, id) && SOURCE_LABELS[id]) ||
    pluginSourceLabel(id) ||
    id ||
    "download source"
  );
}
