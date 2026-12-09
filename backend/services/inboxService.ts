import * as v from "valibot";
import { asAppError } from "../../lib/errors.ts";
import { db } from "../config/db-sqlite.ts";
import { dbOps, userOps } from "../db/helpers/index.ts";
import { getTicketmasterApiKey } from "./apiClients/index.ts";
import { getLibraryAlbumsByReleaseDate, getLibraryArtistNames } from "./libraryQueryService.ts";
import { getNearbyShows, getRememberedNearbyLocation } from "./nearbyShowsService.ts";
import { getUserDiscovery } from "./discovery/userDiscovery.ts";
import { logger } from "./logger.ts";
import type { InboxItemInput, InboxItemUpdates } from "../db/helpers/inbox.ts";
import { getNewsForUser } from "./newsService.ts";
import { withLock } from "./jobs/queue.ts";
import { inboxTaskQueue } from "./jobs/queues.ts";
import { enqueueSystemTask } from "./jobs/systemTasks.ts";
import { albumPath } from "../../lib/albumPath.ts";
import { hubLinksEnabled } from "./hubLink.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const RELEASE_PAST_DAYS = 30;
const RELEASE_FUTURE_DAYS = 90;
const CONTENT_TTL_MS = 30 * DAY_MS;
const REFRESH_COOLDOWN_MS = 5 * 60 * 1000;
const INBOX_REFRESH_STATUS_PREFIX = "inboxRefresh:";
const refreshState = new Map<number, { at: number; hadLocation: boolean }>();
const refreshInflight = new Map<number, Promise<boolean>>();

const encode = (value: string) => encodeURIComponent(String(value || ""));

const toTime = (value: string | null | undefined) => {
  const time = new Date(value ?? NaN).getTime();
  return Number.isFinite(time) ? time : null;
};

const getInboxPreferences = () => {
  const configured = dbOps.getSettings().inbox;
  return {
    releases: configured.releases !== false,
    shows: configured.shows !== false,
    news: configured.news !== false,
    recommendedNews: configured.recommendedNews === true,
    discoveries: configured.discoveries !== false,
  };
};

const getEnabledKinds = (preferences: ReturnType<typeof getInboxPreferences>) =>
  Object.entries({
    release: preferences.releases,
    show: preferences.shows,
    news: preferences.news,
    recommendedNews: preferences.recommendedNews,
    discovery: preferences.discoveries,
    friend: hubLinksEnabled(),
    pluginUpdate: true,
  })
    .filter(([, enabled]) => enabled)
    .map(([kind]) => kind);

const normalizeUserId = (userId: number) => {
  const normalized = Number(userId);
  return Number.isInteger(normalized) && normalized > 0 ? normalized : null;
};

const getInboxRefreshStatusKey = (userId: number) =>
  `${INBOX_REFRESH_STATUS_PREFIX}${normalizeUserId(userId)}`;

const inboxRefreshStatusSchema = v.looseObject({
  status: v.string(),
  stale: v.boolean(),
  error: v.nullable(v.string()),
  updatedAt: v.nullable(v.number()),
  lastSuccessAt: v.nullish(v.number()),
  jobId: v.nullish(v.number()),
  reason: v.optional(v.string()),
});

type InboxRefreshStatus = v.InferOutput<typeof inboxRefreshStatusSchema>;

const getStoredRefreshStatus = (userId: number): InboxRefreshStatus =>
  dbOps.getJSONSetting(getInboxRefreshStatusKey(userId), inboxRefreshStatusSchema) || {
    status: "idle",
    stale: false,
    error: null,
    updatedAt: null,
    lastSuccessAt: null,
    jobId: null,
  };

const findActiveInboxRefreshJob = (userId: number) =>
  inboxTaskQueue.list().find((job) => Number(job.payload?.userId) === userId);

const setStoredRefreshStatus = (userId: number, status: Partial<InboxRefreshStatus>) => {
  db.transaction(() => {
    dbOps.setJSONSetting(getInboxRefreshStatusKey(userId), {
      ...getStoredRefreshStatus(userId),
      ...status,
      updatedAt: Date.now(),
    });
  })();
};

export function getInboxRefreshStatus(userId: number) {
  const normalizedUserId = normalizeUserId(userId);
  if (!normalizedUserId) {
    return {
      status: "idle",
      stale: false,
      error: null,
      updatedAt: null,
      lastSuccessAt: null,
      jobId: null,
    };
  }

  const stored = getStoredRefreshStatus(normalizedUserId);
  const job = findActiveInboxRefreshJob(normalizedUserId);
  if (job) {
    return {
      ...stored,
      status: job.state === "running" ? "running" : "queued",
      stale: false,
      error: null,
      jobId: Number(job.id),
    };
  }

  if (refreshInflight.has(normalizedUserId)) {
    return { ...stored, status: "running", stale: false, error: null };
  }

  if (stored.status === "queued" || stored.status === "running") {
    return {
      ...stored,
      status: "stale",
      stale: true,
      error: stored.error || "Inbox refresh job is no longer active",
    };
  }
  return stored;
}

const upsertAll = (items: InboxItemInput[]) => {
  for (const item of items) dbOps.upsertInboxItem(item);
};

type ReleaseAlbumRow = ReturnType<typeof getLibraryAlbumsByReleaseDate>[number];

function parseReleaseWindow(
  releaseDate: string | null | undefined,
  cutoff: number,
  horizon: number,
) {
  if (!releaseDate) return null;
  const releaseTime = toTime(releaseDate);
  if (releaseTime == null || releaseTime < cutoff || releaseTime > horizon) return null;
  return { releaseDate, releaseTime };
}

function parseReleaseInboxFields(album: ReleaseAlbumRow, cutoff: number, horizon: number) {
  const window = parseReleaseWindow(album.releaseDate, cutoff, horizon);
  if (!window) return null;
  const releaseMbid = String(album.mbid || album.releaseGroupMbid || "").trim();
  const artistMbid = String(album.artistMbid || "").trim();
  const artistName = String(album.artistName || "").trim();
  if (!releaseMbid || !artistMbid || !artistName) return null;
  return { ...window, releaseMbid, artistMbid, artistName };
}

function toReleaseInboxItem(
  userId: number,
  album: ReleaseAlbumRow,
  cutoff: number,
  horizon: number,
  seen: Set<string>,
) {
  const parsed = parseReleaseInboxFields(album, cutoff, horizon);
  if (!parsed) return null;
  const sourceKey = `${parsed.artistMbid}:${parsed.releaseMbid}`;
  if (seen.has(sourceKey)) return null;
  seen.add(sourceKey);
  const title = String(album.title || "Upcoming release");
  return {
    userId,
    kind: "release",
    sourceKey,
    title,
    subtitle: `${parsed.artistName} · ${parsed.releaseDate}`,
    href: albumPath(album.releaseGroupMbid || album.id),
    metadata: {
      albumMbid: parsed.releaseMbid,
      albumName: title,
      artistMbid: parsed.artistMbid,
      artistName: parsed.artistName,
      releaseDate: parsed.releaseDate,
      releaseType: album.albumType || null,
    },
    expiresAt: parsed.releaseTime + CONTENT_TTL_MS,
  };
}

async function buildReleaseItems(userId: number, now: number) {
  const cutoff = now - RELEASE_PAST_DAYS * DAY_MS;
  const horizon = now + RELEASE_FUTURE_DAYS * DAY_MS;
  const rawAlbums = getLibraryAlbumsByReleaseDate({
    from: new Date(cutoff).toISOString().slice(0, 10),
    to: new Date(horizon).toISOString().slice(0, 10),
    limit: 1000,
  });
  const seen = new Set<string>();

  return rawAlbums
    .map((album) => toReleaseInboxItem(userId, album, cutoff, horizon, seen))
    .filter((item): item is NonNullable<typeof item> => Boolean(item));
}

type DiscoveryArtist = Awaited<
  ReturnType<typeof getUserDiscovery>
>["body"]["recommendations"][number];

function resolveDiscoverySubtitle(artist: DiscoveryArtist) {
  const fallback =
    artist.discoveryTier === "deeper" ? "A deeper discovery pick" : "Picked for your profile";
  return String(artist.metaText || artist.sourceArtist || fallback).trim();
}

function toDiscoveryInboxItem(
  userId: number,
  artist: DiscoveryArtist,
  now: number,
  seen: Set<string>,
) {
  const artistMbid = String(artist.mbid || artist.foreignArtistId || artist.id || "").trim();
  const artistName = String(artist.artistName || artist.name || "").trim();
  if (!artistMbid || !artistName || seen.has(artistMbid)) return null;
  seen.add(artistMbid);
  return {
    userId,
    kind: "discovery",
    sourceKey: artistMbid,
    title: artistName,
    subtitle: resolveDiscoverySubtitle(artist),
    href: `/artist/${encode(artistMbid)}`,
    imageUrl: artist.image || artist.imageUrl || null,
    metadata: { artistMbid, artistName },
    expiresAt: now + CONTENT_TTL_MS,
  };
}

async function buildDiscoveryItems(userId: number, now: number) {
  const result = await getUserDiscovery(userId, 50, 0);
  const recommendations = Array.isArray(result.body.recommendations)
    ? result.body.recommendations
    : [];
  const seen = new Set<string>();
  return recommendations
    .map((artist) => toDiscoveryInboxItem(userId, artist, now, seen))
    .filter((item): item is NonNullable<typeof item> => Boolean(item));
}

type NearbyShow = {
  id: string;
  eventName?: string | null;
  dateTime?: string | null;
  date?: string | null;
  artistNames: string[];
  venueName?: string | null;
  city?: string | null;
  url?: string | null;
  image?: string | null;
};

async function buildShowItems(
  userId: number,
  now: number,
  location: ReturnType<typeof getRememberedNearbyLocation>,
  libraryArtists: ReturnType<typeof getLibraryArtistNames>,
) {
  if (!getTicketmasterApiKey() || !location || libraryArtists.length === 0) return [];
  const { shows }: { shows: NearbyShow[] } = await getNearbyShows({
    req: { ip: location.ip },
    zipCode: location.zipCode,
    countryCode: location.countryCode,
    libraryArtists,
  });
  return shows.slice(0, 60).map((show) => {
    const date = show.dateTime || show.date;
    const expiry = toTime(date) || now + RELEASE_FUTURE_DAYS * DAY_MS;
    const artistNames = show.artistNames.join(", ");
    return {
      userId,
      kind: "show",
      sourceKey: String(show.id),
      title: show.eventName || artistNames,
      subtitle: [artistNames, show.date, show.venueName, show.city].filter(Boolean).join(" · "),
      href: show.url || null,
      imageUrl: show.image || null,
      metadata: { ...show, artistNames },
      expiresAt: expiry + DAY_MS,
    };
  });
}

type NewsArticle = Awaited<ReturnType<typeof getNewsForUser>>["articles"][number];

async function buildNewsItems(userId: number, now: number, enabledKinds: Set<string>) {
  const { articles } = await getNewsForUser({ userId, limit: 100 });
  const grouped = new Map<
    string,
    {
      kind: string;
      artist: NewsArticle["artists"][number];
      articles: [NewsArticle, ...NewsArticle[]];
    }
  >();
  for (const article of articles) {
    for (const artist of article.artists) {
      const kind = artist.newsType === "recommended" ? "recommendedNews" : "news";
      if (!enabledKinds.has(kind)) continue;
      const day = article.publishedAt.slice(0, 10);
      const key = `${kind}:${artist.artistMbid || artist.artistName}:${day}`;
      const group = grouped.get(key);
      if (!group) grouped.set(key, { kind, artist, articles: [article] });
      else if (group.articles.length < 5) group.articles.push(article);
    }
  }

  return [...grouped.entries()].map(([key, { kind, artist, articles: dailyArticles }]) => {
    const first = dailyArticles[0];
    const sources = [...new Set(dailyArticles.map((article) => article.source).filter(Boolean))];
    return {
      userId,
      kind,
      sourceKey: key,
      title: `${artist.artistName} news`,
      subtitle: `${dailyArticles.length} ${dailyArticles.length === 1 ? "story" : "stories"}${sources.length ? ` · ${sources.slice(0, 2).join(", ")}` : ""}`,
      href: first.url,
      imageUrl: first.imageUrl,
      metadata: {
        artistMbid: artist.artistMbid,
        artistName: artist.artistName,
        newsType: artist.newsType,
        articles: dailyArticles,
      },
      expiresAt: now + CONTENT_TTL_MS,
    };
  });
}

interface RefreshInboxOptions {
  ipAddress?: string;
  zipCode?: string;
  force?: boolean;
  throwOnFailure?: boolean;
  jobId?: number | null;
}

function resolveInboxRefreshStatus(failureCount: number, totalCount: number) {
  if (failureCount === 0) return "complete";
  if (failureCount === totalCount) return "failed";
  return "stale";
}

function summarizeInboxRefreshResults(results: PromiseSettledResult<InboxItemInput[]>[]) {
  const sourceNames = ["releases", "discoveries", "shows", "news"];
  const failures = results
    .map((result, index) => ({ result, source: sourceNames[index] }))
    .filter(
      (entry): entry is typeof entry & { result: PromiseRejectedResult } =>
        entry.result.status === "rejected",
    );
  for (const { result, source } of failures) {
    logger.warn("inbox", "Inbox source refresh failed", {
      source,
      error: asAppError(result.reason)?.message,
    });
  }
  const items = results
    .filter((result) => result.status === "fulfilled")
    .flatMap((result) => result.value);
  const errorMessage =
    failures.length > 0
      ? failures
          .map(
            ({ result, source }) => `${source}: ${asAppError(result.reason)?.message || "failed"}`,
          )
          .join("; ")
      : null;
  return {
    items,
    failureCount: failures.length,
    refreshStatus: resolveInboxRefreshStatus(failures.length, results.length),
    errorMessage,
  };
}

function shouldSkipInboxRefresh(
  state: { at: number; hadLocation: boolean } | undefined,
  force: boolean,
  hasLocation: boolean,
) {
  if (force || !state) return false;
  if (Date.now() - state.at >= REFRESH_COOLDOWN_MS) return false;
  return !hasLocation || state.hadLocation;
}

async function executeInboxRefresh(
  normalizedUserId: number,
  location: ReturnType<typeof getRememberedNearbyLocation>,
  jobId: number | null,
  throwOnFailure: boolean,
) {
  const now = Date.now();
  const hasLocation = Boolean(location);
  setStoredRefreshStatus(normalizedUserId, {
    status: "running",
    stale: false,
    error: null,
    ...(jobId && { jobId }),
  });
  const preferences = getInboxPreferences();
  const libraryArtists = preferences.shows ? getLibraryArtistNames() : [];
  const enabledNewsKinds = new Set(
    getEnabledKinds(preferences).filter((kind) => ["news", "recommendedNews"].includes(kind)),
  );
  const results: PromiseSettledResult<InboxItemInput[]>[] = await Promise.allSettled([
    preferences.releases ? buildReleaseItems(normalizedUserId, now) : [],
    preferences.discoveries ? buildDiscoveryItems(normalizedUserId, now) : [],
    preferences.shows ? buildShowItems(normalizedUserId, now, location, libraryArtists) : [],
    enabledNewsKinds.size > 0 ? buildNewsItems(normalizedUserId, now, enabledNewsKinds) : [],
  ]);
  const summary = summarizeInboxRefreshResults(results);
  db.transaction(() => {
    upsertAll(summary.items);
  })();
  refreshState.set(normalizedUserId, { at: now, hadLocation: hasLocation });
  setStoredRefreshStatus(normalizedUserId, {
    status: summary.refreshStatus,
    stale: summary.failureCount > 0,
    error: summary.errorMessage,
    ...(jobId && { jobId }),
    ...(summary.failureCount === 0 && { lastSuccessAt: now }),
  });
  if (summary.failureCount > 0 && throwOnFailure) {
    const error: Error & { inboxStatusWritten?: boolean } = new Error(
      summary.errorMessage || "Inbox refresh failed",
    );
    error.inboxStatusWritten = true;
    throw error;
  }
  return summary.failureCount === 0;
}

export async function refreshInboxForUser(userId: number, options: RefreshInboxOptions = {}) {
  const normalizedUserId = normalizeUserId(userId);
  if (!normalizedUserId) return false;
  const ipAddress = options.ipAddress ?? "";
  const zipCode = options.zipCode ?? "";
  const force = options.force ?? false;
  const throwOnFailure = options.throwOnFailure ?? false;
  const jobId = options.jobId ?? null;
  const location =
    zipCode || ipAddress
      ? { zipCode, countryCode: "", ip: ipAddress }
      : getRememberedNearbyLocation(normalizedUserId);
  const hasLocation = Boolean(location);
  if (shouldSkipInboxRefresh(refreshState.get(normalizedUserId), force, hasLocation)) {
    return false;
  }
  const existing = refreshInflight.get(normalizedUserId);
  if (existing) return existing;

  const promise = executeInboxRefresh(normalizedUserId, location, jobId, throwOnFailure)
    .catch((error) => {
      const failure = asAppError(error);
      logger.warn("inbox", "Inbox refresh failed", {
        userId: normalizedUserId,
        error: failure?.message,
      });
      refreshState.set(normalizedUserId, { at: Date.now(), hadLocation: hasLocation });
      if (!(failure && "inboxStatusWritten" in failure)) {
        setStoredRefreshStatus(normalizedUserId, {
          status: "failed",
          stale: true,
          error: failure?.message,
          ...(jobId && { jobId }),
        });
      }
      if (throwOnFailure) throw error;
      return false;
    })
    .finally(() => {
      refreshInflight.delete(normalizedUserId);
    });

  refreshInflight.set(normalizedUserId, promise);
  return promise;
}

export async function enqueueInboxRefreshForUser(
  userId: number,
  {
    reason = "manual",
    zipCode = "",
    ipAddress = "",
  }: { reason?: string; zipCode?: string; ipAddress?: string } = {},
) {
  const normalizedUserId = normalizeUserId(userId);
  if (!normalizedUserId) throw new Error("A valid user is required");
  return withLock(`inbox-refresh:${normalizedUserId}`, async () => {
    const existing = findActiveInboxRefreshJob(normalizedUserId);
    if (existing) {
      return {
        queued: false,
        jobId: Number(existing.id),
        status: existing.state === "running" ? "running" : "queued",
      };
    }

    const jobId = enqueueSystemTask(
      {
        kind: "inbox-refresh",
        userId: normalizedUserId,
        reason: String(reason || "manual"),
        zipCode: String(zipCode || "").trim(),
        ipAddress: String(ipAddress || "").trim(),
      },
      { priority: reason === "manual" ? 5 : 0 },
    );
    setStoredRefreshStatus(normalizedUserId, {
      status: "queued",
      stale: false,
      error: null,
      reason,
      jobId: Number(jobId),
    });
    return { queued: true, jobId: Number(jobId), status: "queued" };
  });
}

export async function enqueueInboxRefreshForAllUsers(
  options: Parameters<typeof enqueueInboxRefreshForUser>[1] = {},
) {
  const jobs = [];
  for (const user of userOps.getAllUsers()) {
    if (user.status !== "active") continue;
    jobs.push(await enqueueInboxRefreshForUser(user.id, options));
  }
  return jobs;
}

export function getInboxForUser(userId: number, options: { limit?: number } = {}) {
  const kinds = getEnabledKinds(getInboxPreferences());
  const refreshStatus = getInboxRefreshStatus(userId);
  if (kinds.length === 0) {
    return {
      items: [],
      unreadCount: 0,
      refreshing: refreshStatus.status === "queued" || refreshStatus.status === "running",
      refreshStatus,
    };
  }
  return {
    items: dbOps.getInboxItems(userId, { limit: options.limit || 50, kinds }),
    unreadCount: dbOps.getInboxUnreadCount(userId, kinds),
    refreshing: refreshStatus.status === "queued" || refreshStatus.status === "running",
    refreshStatus,
  };
}

export const updateInboxItem = (userId: number, itemId: string, updates?: InboxItemUpdates) =>
  dbOps.updateInboxItem(userId, itemId, updates);

export const markAllInboxItemsRead = (userId: number) => {
  dbOps.markAllInboxItemsRead(userId);
  return dbOps.getInboxUnreadCount(userId);
};

export const getInboxRefreshCooldownMs = () => REFRESH_COOLDOWN_MS;
