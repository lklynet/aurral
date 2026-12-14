import type {
  ActivityCause,
  AlbumGrab,
  RequestItem,
} from "../backend/services/aurralHistoryRequests.ts";

export type ActivityRequest = RequestItem & {
  children?: ActivityRequest[];
  createdAt?: number | null;
  error?: string | null;
  qualityLabel?: string | null;
  qualityState?: string | null;
  playlistType?: string | null;
  downloadSource?: string | null;
  downloadClient?: string | null;
  progressLabel?: string | null;
  sourceSummary?: string | null;
  downloadMethodLabel?: string | null;
};

export type AlbumActivityRequest = ActivityRequest & {
  children: ActivityRequest[];
  albumGrab: AlbumGrab;
};

export const DOWNLOAD_CLIENTS: Partial<Record<string, string>> = {
  slskd: "slskd",
  usenet: "Usenet",
  nzbget: "NZBGet",
  sabnzbd: "SABnzbd",
  tidarr: "Tidarr",
  deemix: "deemix",
  ytdlp: "yt-dlp",
  qbittorrent: "qBittorrent",
  share: "Aurral share",
};

const ALBUM_PHASE_LABELS: Partial<Record<string, string>> = {
  search: "Searching for album",
  download: "Downloading album",
  poll: "Downloading album",
  finalize: "Processing",
};

const ALBUM_TRACK_PHASE_LABELS: Partial<Record<string, string>> = {
  search: "Searching",
  download: "Downloading",
  poll: "Downloading",
  finalize: "Processing",
};

export const lookupLabel = (
  table: Partial<Record<string, string>>,
  key: string | null | undefined,
) => (key != null && Object.hasOwn(table, key) ? table[key] : undefined);

export const ACTIVITY_VIEW_IDS = ["queue", "history"] as const;
export type ActivityView = (typeof ACTIVITY_VIEW_IDS)[number];

const ACTIVITY_STATUS_LABELS = {
  searching: "Searching",
  downloading: "Downloading",
  queued: "Queued",
  review: "Review",
  downloaded: "Downloaded",
  upgraded: "Upgraded",
  failed: "Failed",
  cancelled: "Cancelled",
};

export type ActivityStatus = keyof typeof ACTIVITY_STATUS_LABELS;

const VIEW_STATUSES: Partial<Record<string, ActivityStatus[]>> = {
  queue: ["searching", "downloading", "queued", "review", "failed"],
  history: ["downloaded", "upgraded", "failed", "cancelled"],
};

const DOWNLOAD_KINDS = new Set(["track_download", "album_download"]);

type ActivityStatusInput = {
  status?: string;
  statusLabel?: string | null;
  kind?: string | null;
  inQueue?: boolean;
  upgrade?: unknown;
};

function processingActivityStatus(label: string): ActivityStatus | null {
  if (/queued/i.test(label)) return "queued";
  if (/search|requested/i.test(label)) return "searching";
  if (/download|waiting|moving|processing/i.test(label)) return "downloading";
  return null;
}

const DIRECT_ACTIVITY_STATUS: Record<string, ActivityStatus> = {
  blocked: "review",
  pending: "queued",
  failed: "failed",
  cancelled: "cancelled",
};

export function getActivityStatus(
  request: ActivityStatusInput | null | undefined,
): ActivityStatus | null {
  if (!request?.status) return null;
  const direct = DIRECT_ACTIVITY_STATUS[request.status];
  if (direct) return direct;
  const label = request.statusLabel ?? "";
  if (request.status === "processing") return processingActivityStatus(label);
  if (request.status === "completed" || request.status === "available") {
    if (request.upgrade) return "upgraded";
    return DOWNLOAD_KINDS.has(request.kind ?? "") || label === "Downloaded" ? "downloaded" : null;
  }
  return null;
}

export function getActivityStatusFilters(
  view: string,
  requests: readonly ActivityStatusInput[],
  active: ActivityStatus | null,
) {
  const counts = new Map<ActivityStatus, number>();
  for (const request of requests) {
    const status = getActivityStatus(request);
    if (status) counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  return (VIEW_STATUSES[view] ?? [])
    .map((id) => ({ id, label: ACTIVITY_STATUS_LABELS[id], count: counts.get(id) ?? 0 }))
    .filter((filter) => view !== "queue" || filter.count > 0 || filter.id === active);
}

export function normalizeActivityStatus(
  view: string,
  status: string | null | undefined,
): ActivityStatus | null {
  return VIEW_STATUSES[view]?.find((id) => id === status) ?? null;
}

export function isActivityQueueItem(request: ActivityStatusInput | null | undefined) {
  return (
    request?.status === "blocked" ||
    request?.inQueue === true ||
    request?.status === "processing" ||
    request?.status === "pending"
  );
}

export function matchesActivityView(request: ActivityStatusInput | null | undefined, view: string) {
  if (view === "queue") return isActivityQueueItem(request);
  if (view === "review") return false;
  if (view === "missing") return false;
  return !isActivityQueueItem(request) && request?.status !== "blocked";
}

export const isCancelableDownload = (request: ActivityRequest) =>
  request.kind === "track_download" &&
  !!request.jobId &&
  (request.status === "pending" || request.status === "processing");

export const RETRY_ALL_STATUSES = ["cancelled"] as const;
export type RetryAllStatus = (typeof RETRY_ALL_STATUSES)[number];

export const retryAllStatus = (status: ActivityStatus | null) =>
  RETRY_ALL_STATUSES.find((entry) => entry === status) ?? null;

export const countRetryable = (requests: ActivityRequest[], status: ActivityStatus | null) => {
  const retryStatus = retryAllStatus(status);
  if (!retryStatus) return 0;
  return requests.filter(
    (request) =>
      request.canControl &&
      request.kind === "track_download" &&
      !!request.jobId &&
      !request.jobRemoved &&
      request.status === retryStatus,
  ).length;
};

type AlbumGrabMeta = NonNullable<ActivityRequest["albumGrab"]>;

function resolveAlbumGrabStatus(summary: {
  blocked: boolean;
  active: boolean;
  processing: boolean;
  ready: number;
  total: number;
  missing: number;
  allCancelled: boolean;
  fallback: boolean;
  phase: string | null | undefined;
}) {
  if (summary.blocked) return { status: "blocked", statusLabel: "Needs review" };
  if (summary.active) {
    let activeLabel: string;
    if (summary.fallback) {
      activeLabel = summary.processing ? "Downloading tracks" : "Searching for tracks";
    } else {
      activeLabel = lookupLabel(ALBUM_PHASE_LABELS, summary.phase) || "Queued";
    }
    return { status: "processing", statusLabel: activeLabel };
  }
  if (summary.ready === summary.total) return { status: "completed", statusLabel: "Completed" };
  if (summary.allCancelled && !summary.missing) {
    return { status: "cancelled", statusLabel: "Cancelled" };
  }
  if (summary.ready > 0 || summary.missing) return { status: "failed", statusLabel: "Incomplete" };
  return { status: "failed", statusLabel: "Failed" };
}

function resolveAlbumSourceSummary(
  children: ActivityRequest[],
  active: boolean,
  grabSource: string | null | undefined,
) {
  const sources = [
    ...new Set(
      children
        .map((child) => child.actualDownloadSource)
        .filter((source): source is string => Boolean(source)),
    ),
  ];
  if (sources.length) {
    return sources.map((source) => lookupLabel(DOWNLOAD_CLIENTS, source) || source).join(", ");
  }
  if (active && grabSource) return lookupLabel(DOWNLOAD_CLIENTS, grabSource) || grabSource;
  return null;
}

function resolveDownloadMethodLabel(hasAlbumFiles: boolean, fallback: boolean) {
  if (hasAlbumFiles) return fallback ? "Album download with track fallback" : "Album download";
  return fallback ? "Album attempt with track fallback" : "Album attempt";
}

function buildAlbumGrabRow(
  id: string,
  first: ActivityRequest,
  grab: AlbumGrabMeta,
  sorted: ActivityRequest[],
): ActivityRequest {
  const total = grab.memberJobIds.length;
  const albumFiles = sorted.filter((child) => child.downloadMethod === "album").length;
  const trackFiles = sorted.some((child) => child.downloadMethod === "track");
  const fallback = grab.phase === "tracks" || Boolean(grab.fallbackReason) || trackFiles;
  const albumTrackLabel = fallback ? null : lookupLabel(ALBUM_TRACK_PHASE_LABELS, grab.phase);
  const children = albumTrackLabel
    ? sorted.map((child) =>
        child.status === "pending" || child.status === "processing"
          ? { ...child, status: "processing", statusLabel: albumTrackLabel }
          : child,
      )
    : sorted;
  const ready = children.filter(
    (child) => child.status === "completed" || child.status === "available",
  ).length;
  const missing = Math.max(0, total - children.length);
  const blocked = children.some((child) => child.status === "blocked");
  const processing = children.some((child) => child.status === "processing");
  const pending = children.some((child) => child.status === "pending");
  const active = blocked || processing || pending;
  const allCancelled = children.every((child) => child.status === "cancelled");
  const { status, statusLabel } = resolveAlbumGrabStatus({
    blocked,
    active,
    processing,
    ready,
    total,
    missing,
    allCancelled,
    fallback,
    phase: grab.phase,
  });
  const times = [grab.completedAt, ...children.map((child) => child.completedAt)]
    .map((value) => Date.parse(String(value)))
    .filter(Number.isFinite);
  const completedAt = !active && times.length ? new Date(Math.max(...times)).toISOString() : null;
  const progressLabel =
    `${ready} of ${total} tracks ready` +
    (missing ? ` · ${missing} track detail${missing === 1 ? "" : "s"} unavailable` : "");
  return {
    ...first,
    id,
    jobId: null,
    jobRemoved: false,
    canControl: false,
    canReview: false,
    progress: null,
    kind: "album_download",
    source: "aurral",
    trackName: null,
    title: first.albumName || "Album download",
    children,
    status,
    statusLabel,
    inQueue: active,
    requestedAt: grab.requestedAt,
    completedAt,
    progressLabel,
    sourceSummary: resolveAlbumSourceSummary(children, active, grab.source),
    downloadMethodLabel: resolveDownloadMethodLabel(albumFiles > 0, fallback),
    previousErrors: [...new Set(children.flatMap((child) => child.previousErrors || []))],
  };
}

function isGroupedLibraryAlbumTrack(request: ActivityRequest): boolean {
  const grab = request.albumGrab;
  return Boolean(
    request.kind === "track_download" &&
    request.playlistId === "library" &&
    grab?.id &&
    request.jobId != null &&
    grab.memberJobIds.includes(request.jobId),
  );
}

export function groupAlbumGrabRequests(requests: ActivityRequest[]) {
  const rows: ActivityRequest[] = [];
  const groups = new Map<string, Map<string, ActivityRequest>>();
  for (const request of requests) {
    if (!isGroupedLibraryAlbumTrack(request) || !request.albumGrab || request.jobId == null) {
      rows.push(request);
      continue;
    }
    const members = groups.get(request.albumGrab.id) ?? new Map<string, ActivityRequest>();
    groups.set(request.albumGrab.id, members);
    members.set(request.jobId, request);
  }
  const groupedRequestIds = new Set<string>();
  for (const [id, members] of groups) {
    const sorted = [...members.values()].sort(
      (left, right) =>
        Number(left.discNumber || 1) - Number(right.discNumber || 1) ||
        Number(left.trackNumber || 0) - Number(right.trackNumber || 0) ||
        String(left.jobId).localeCompare(String(right.jobId)),
    );
    const [first] = sorted;
    if (!first?.albumGrab) continue;
    if (first.requestGroupId) groupedRequestIds.add(first.requestGroupId);
    rows.push(buildAlbumGrabRow(id, first, first.albumGrab, sorted));
  }
  return rows.filter(
    (row) =>
      row.kind !== "album_requested" ||
      !row.requestGroupId ||
      !groupedRequestIds.has(row.requestGroupId),
  );
}

export const activityCauseKey = (
  cause: Pick<ActivityCause, "kind" | "playlistId"> | null | undefined,
) => {
  if (!cause) return null;
  return cause.playlistId ? `${cause.kind}:${cause.playlistId}` : cause.kind;
};

const causeSubject = ({ cause, artistName, albumName }: ActivityRequest) => {
  if (cause?.kind === "monitoring") return artistName;
  if (cause?.kind === "missing") return albumName;
  return null;
};

function summarizeActivityCauses(requests: ActivityRequest[]) {
  const groups = new Map<
    string,
    ActivityCause & { key: string; count: number; since: string; subjects: Set<string> }
  >();
  for (const request of requests) {
    const key = activityCauseKey(request.cause);
    if (!key || !request.cause) continue;
    const group = groups.get(key) ?? {
      ...request.cause,
      key,
      count: 0,
      since: request.requestedAt,
      subjects: new Set<string>(),
    };
    groups.set(key, group);
    group.count += 1;
    if (request.requestedAt < group.since) group.since = request.requestedAt;
    const subject = causeSubject(request);
    if (subject) group.subjects.add(subject);
  }
  return [...groups.values()]
    .toSorted((a, b) => b.count - a.count || a.key.localeCompare(b.key))
    .map(({ subjects, ...group }) => ({
      ...group,
      subjects: subjects.size,
      subject: subjects.size === 1 ? ([...subjects][0] ?? null) : null,
    }));
}

export type ActivityCauseGroup = ReturnType<typeof summarizeActivityCauses>[number];

const activityTime = (request: ActivityRequest) =>
  new Date(request.completedAt || request.requestedAt || 0).getTime();

export function buildActivityPage(
  requests: ActivityRequest[],
  {
    view,
    status,
    cause: causeFilter = null,
    offset = 0,
    limit,
  }: {
    view: ActivityView;
    status: ActivityStatus | null;
    cause?: string | null;
    offset?: number;
    limit: number;
  },
) {
  const viewRequests = groupAlbumGrabRequests(requests).filter((request) =>
    matchesActivityView(request, view),
  );
  const causes =
    view === "queue"
      ? summarizeActivityCauses(requests.filter((request) => matchesActivityView(request, view)))
      : [];
  const cause = causes.some((group) => group.key === causeFilter) ? causeFilter : null;
  const causeRequests = cause
    ? viewRequests.filter((row) =>
        (row.children ?? [row]).some(
          (request) =>
            matchesActivityView(request, view) && activityCauseKey(request.cause) === cause,
        ),
      )
    : viewRequests;
  const matching = status
    ? causeRequests.filter((request) => getActivityStatus(request) === status)
    : causeRequests;
  const times = new Map(matching.map((request) => [request, activityTime(request)]));
  const items = matching
    .toSorted(
      (a, b) =>
        (times.get(b) ?? 0) - (times.get(a) ?? 0) ||
        String(b.id || "").localeCompare(String(a.id || "")),
    )
    .slice(offset, offset + limit);
  return {
    view,
    items,
    causes,
    cause,
    total: causeRequests.length,
    matching: matching.length,
    filters: getActivityStatusFilters(view, causeRequests, status),
  };
}
