import {
  activityGroups,
  activityItems,
  activityOverview,
  activitySnapshot,
  downloadControls,
  itemViews,
} from "../services/activityPanel.ts";
import { Hono } from "hono";
import * as v from "valibot";
import { noCache } from "../middleware/cacheHeaders.ts";
import { requireAuth } from "../middleware/guards.ts";
import { validate } from "../middleware/validate.ts";
import type { AppEnv, RequestUser } from "../middleware/requestUser.ts";
import { getAurralHistoryRequests } from "../services/aurralHistoryRequests.ts";
import { downloadTracker } from "../services/downloadJobs/downloadTracker.ts";
import { dbOps } from "../db/helpers/index.ts";
import {
  ACTIVITY_VIEW_IDS,
  activityCauseKey,
  buildActivityPage,
  countRetryable,
  isCancelableDownload,
  normalizeActivityStatus,
  type ActivityRequest,
} from "../../lib/activity.ts";

const REQUESTS_CACHE_MS = 15000;
type RequestsResponse = Awaited<ReturnType<typeof buildRequestsResponse>>;
type RequestsCacheEntry = { response: RequestsResponse; at: number; jobsRevision: number };

const requestsCache = new Map<string | null, RequestsCacheEntry>();
const pendingRequestsRefreshes = new Map<string | null, Promise<RequestsResponse>>();

const getRequestsUserId = (user: RequestUser | null | undefined) =>
  user?.id == null ? null : String(user.id);

const updateRequestsCache = (
  requests: RequestsResponse,
  user: RequestUser | null | undefined,
  jobsRevision: number,
) => {
  requestsCache.set(getRequestsUserId(user), { response: requests, at: Date.now(), jobsRevision });
  return requests;
};

const buildRequestsResponse = async (user: RequestUser | null = null) =>
  (await getAurralHistoryRequests(user)).sort(
    (a, b) => new Date(b.requestedAt || 0).getTime() - new Date(a.requestedAt || 0).getTime(),
  );

const refreshRequestsCache = async (user: RequestUser | null | undefined) => {
  const userId = getRequestsUserId(user);
  const pending = pendingRequestsRefreshes.get(userId);
  if (pending) return pending;
  const jobsRevision = downloadTracker.getRevision();
  const refresh = buildRequestsResponse(user)
    .then((requests) => updateRequestsCache(requests, user, jobsRevision))
    .finally(() => {
      pendingRequestsRefreshes.delete(userId);
    });
  pendingRequestsRefreshes.set(userId, refresh);
  return refresh;
};

const isRefresh = (refresh: string | undefined) => refresh === "1" || refresh === "true";

const loadRequests = async (user: RequestUser | undefined, forceRefresh: boolean) => {
  try {
    const cached = requestsCache.get(getRequestsUserId(user));
    if (
      !forceRefresh &&
      cached &&
      Date.now() - cached.at < REQUESTS_CACHE_MS &&
      cached.jobsRevision === downloadTracker.getRevision()
    ) {
      return cached.response;
    }
    return await refreshRequestsCache(user);
  } catch {
    const cached = requestsCache.get(getRequestsUserId(user));
    return cached?.response ?? null;
  }
};

const ACTIVITY_PAGE_SIZE = 25;

const paging = {
  offset: v.optional(
    v.pipe(v.string(), v.toNumber(), v.integer(), v.minValue(0), v.maxValue(2147483647)),
  ),
  q: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(200))),
};
const itemsQuery = v.object({
  ...paging,
  view: v.picklist(itemViews),
  group: v.optional(v.string()),
  remaining: v.optional(v.literal("1")),
  status: v.optional(v.picklist(["failed", "cancelled", "completed"])),
});

const listQuery = v.object({ refresh: v.optional(v.string()) });
const pageQuery = v.object({
  view: v.picklist(ACTIVITY_VIEW_IDS),
  status: v.optional(v.string()),
  cause: v.optional(v.string()),
  offset: v.optional(v.pipe(v.string(), v.toNumber(), v.integer(), v.minValue(0))),
  limit: v.optional(v.pipe(v.string(), v.toNumber(), v.integer(), v.minValue(1))),
  refresh: v.optional(v.string()),
});

export default new Hono<AppEnv>()
  .basePath("/requests")
  .get("/overview", requireAuth, noCache, (c) => c.json(activityOverview(c.var.user), 200))
  .get(
    "/snapshot",
    requireAuth,
    noCache,
    validate("query", v.object({ counts: v.optional(v.literal("1")) })),
    (c) => c.json(activitySnapshot(c.var.user, c.req.valid("query").counts === "1"), 200),
  )
  .get("/controls", requireAuth, noCache, (c) => c.json(downloadControls(c.var.user), 200))
  .get("/groups", requireAuth, noCache, validate("query", v.object(paging)), (c) =>
    c.json(activityGroups(c.var.user, c.req.valid("query")), 200),
  )
  .get("/items", requireAuth, noCache, validate("query", itemsQuery), (c) =>
    c.json(activityItems(c.var.user, c.req.valid("query")), 200),
  )
  .get("/", requireAuth, noCache, validate("query", listQuery), async (c) => {
    const { refresh } = c.req.valid("query");
    const requests = await loadRequests(c.var.user, isRefresh(refresh));
    return requests ? c.json(requests, 200) : c.json({ error: "Failed to fetch requests" }, 500);
  })
  .get("/page", requireAuth, noCache, validate("query", pageQuery), async (c) => {
    const user = c.var.user;
    const { view, status, cause, offset, limit, refresh } = c.req.valid("query");
    const requests: ActivityRequest[] | null = await loadRequests(user, isRefresh(refresh));
    if (!requests) return c.json({ error: "Failed to fetch requests" }, 500);
    const activeStatus = normalizeActivityStatus(view, status);
    const page = buildActivityPage(requests, {
      view,
      status: activeStatus,
      cause,
      offset,
      limit: limit ?? ACTIVITY_PAGE_SIZE,
    });
    const cancelable = requests.filter(
      (request) =>
        isCancelableDownload(request) &&
        request.canControl &&
        (!page.cause || activityCauseKey(request.cause) === page.cause),
    ).length;
    return c.json(
      {
        ...page,
        cancelable,
        ...(view === "history" && { retryable: countRetryable(requests, activeStatus) }),
        paused: dbOps.getSettings().playlistWorker.paused,
      },
      200,
    );
  });

export const invalidateRequestsCache = () => {
  requestsCache.clear();
};
