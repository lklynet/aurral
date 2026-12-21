import { db } from "../config/db-sqlite.ts";
import { dbOps } from "../db/helpers/index.ts";
import type { RequestUser } from "../middleware/requestUser.ts";
import { hasPermission } from "../../lib/permissions.ts";
import { audioAnalysisEnabled } from "../config/constants.ts";
import { playbackSignal } from "./playbackActivity.ts";
import { MAX_AGE_MS } from "./aurralHistoryService.ts";
import {
  ACTIVITY_HIDDEN_KINDS,
  FAILED_RETENTION_MS,
  activityRows,
  playlistSyncSources,
} from "./aurralHistoryRequests.ts";

const sources = `sources AS (
  SELECT id, name, 'playlist' AS kind FROM playlists p
  WHERE @admin OR (@playlists AND (owner_user_id=@user OR EXISTS (
    SELECT 1 FROM playlist_members WHERE playlist_id=p.id AND user_id=@user
  )))
  UNION ALL
  SELECT id, name, 'flow' FROM flows WHERE @admin OR (@flows AND owner_user_id=@user)
)`;
const active = "('pending','downloading','cancel_requested')";
const groupKey = `CASE
  WHEN j.upgrade_for_job_id IS NOT NULL AND NOT j.manual_replacement_search THEN 'upgrades'
  WHEN s.id IS NOT NULL THEN s.kind || ':' || s.id
  WHEN j.cause='missing' THEN 'background'
  WHEN j.request_kind='track' AND (j.request_group_id IS NULL OR j.cause IS NOT NULL) THEN 'track:' || j.id
  WHEN j.request_group_id IS NOT NULL THEN 'request:' || j.request_group_id
  WHEN j.album_mbid IS NOT NULL THEN 'album:' || j.album_mbid
  WHEN j.album_name IS NOT NULL THEN 'album:' || json_array(j.artist_name,j.album_name)
  ELSE 'track:' || j.id END`;
const sourceJoin = `LEFT JOIN sources s ON s.id=CASE WHEN j.owner_id!='library' THEN j.owner_id
  ELSE coalesce(j.cause_playlist_id,j.started_by_playlist) END`;
const visibleHistory = `(@admin OR CASE WHEN json_type(h.metadata,'$.ownerUserId') IS NOT NULL
  THEN h.metadata->>'$.ownerUserId'=@user ELSE
  coalesce(h.metadata->>'$.playlistId',h.metadata->>'$.playlistType','') IN ('','library') OR coalesce(h.metadata->>'$.playlistId',h.metadata->>'$.playlistType') IN (SELECT id FROM sources) END)`;
const visibleJob = `(@admin OR ((j.owner_id='library' OR s.id IS NOT NULL) AND NOT EXISTS (
  SELECT 1 FROM aurral_history h WHERE h.id='aurral-track_download-'||j.id AND ${visibleHistory} IS NOT TRUE
)))`;
const searchJob = `(@q='' OR instr(lower(j.artist_name),@q) OR instr(lower(j.track_name),@q)
  OR instr(lower(j.album_name),@q) OR instr(lower(s.name),@q))`;

type Page = { q?: string; offset?: number };
type Group = {
  key: string;
  title: string;
  subtitle: string;
  remaining: number;
  added: number | null;
  artistName: string | null;
  albumMbid: string | null;
  playlistId: string | null;
};

const viewer = (user: RequestUser) => ({
  playlists: Number(hasPermission(user, "accessPlaylists")),
  flows: Number(hasPermission(user, "accessFlows")),
  user: user.id,
  admin: Number(user.role === "admin"),
});
const params = (user: RequestUser, page: Page, limit: number) => ({
  ...viewer(user),
  q: page.q?.trim().toLowerCase() ?? "",
  offset: page.offset ?? 0,
  limit,
});

const pendingImports = `FROM jobs WHERE queue='playlist-operation' AND kind='static-playlist-create'
        AND state IN ('pending','running') AND NOT cancel_requested
        AND (@admin OR payload->>'$.ownerUserId'=@user)`;

const knownProgress = `CASE WHEN count(*) FILTER (WHERE d.status NOT IN ('pending','downloading','cancel_requested','done'))=0
  THEN count(*) FILTER (WHERE d.status='done') END`;
const groupOrder =
  "CASE WHEN key IN ('background','upgrades') THEN 2 WHEN kind='flow' THEN 1 ELSE 0 END, downloading DESC,latest DESC,key";

const activityGroupsStmt = db.prepare<
  ReturnType<typeof params>,
  (Group | { key: null }) & { total: number }
>(`
    WITH ${sources}, grouped AS MATERIALIZED (
      SELECT ${groupKey} AS key, count(*) AS remaining, max(j.created_at) AS latest,max(j.status='downloading') AS downloading,
        j.album_name, j.album_mbid, j.track_name, j.artist_name, j.request_group_id, j.cause,
        s.id AS sourceId, s.name, s.kind
      FROM download_jobs j ${sourceJoin}
      WHERE j.status IN ${active} AND ${visibleJob}
      GROUP BY key
      HAVING max(${searchJob})
      UNION ALL
      SELECT 'import:'||id, coalesce(json_array_length(payload,'$.tracks'),0), created_at,0,
        NULL,NULL,NULL,NULL,NULL,NULL,NULL, coalesce(payload->>'$.name','Playlist'), 'import'
      ${pendingImports}
        AND (@q='' OR instr(lower(payload->>'$.name'),@q))
    ), page AS (
      SELECT * FROM grouped ORDER BY ${groupOrder}
      LIMIT @limit OFFSET @offset
    )
    SELECT key,remaining,total,
      CASE WHEN key='upgrades' THEN 'Quality upgrades' WHEN key='background' THEN 'Missing tracks'
        WHEN key LIKE 'track:%' THEN track_name ELSE coalesce(name,album_name,track_name) END AS title,
      CASE WHEN key='upgrades' THEN 'Below your quality cutoff' WHEN key='background' THEN 'Searching again'
        WHEN kind='import' THEN 'Preparing playlist' WHEN kind='flow' THEN 'Flow refresh'
        WHEN kind='playlist' THEN 'Added to playlist'
        WHEN cause='monitoring' THEN artist_name || ' · Followed artist'
        WHEN cause='share' THEN artist_name || ' · From a share link'
        ELSE artist_name END AS subtitle,
      CASE WHEN kind='playlist' AND key LIKE 'playlist:%' THEN (
        SELECT ${knownProgress}
        FROM (SELECT DISTINCT canonical_job_id FROM playlist_tracks WHERE playlist_id=page.sourceId) members
        CROSS JOIN download_jobs d ON d.id=members.canonical_job_id
        WHERE d.upgrade_for_job_id IS NULL
          AND (d.owner_id=page.sourceId OR (d.owner_id='library' AND coalesce(d.cause_playlist_id,d.started_by_playlist)=page.sourceId))
      ) WHEN key LIKE 'request:%' THEN (
        SELECT ${knownProgress} FROM download_jobs d WHERE d.request_group_id=page.request_group_id
        AND +d.owner_id='library' AND d.upgrade_for_job_id IS NULL
      ) END AS added,
      CASE WHEN key NOT IN ('upgrades','background') THEN sourceId END AS playlistId,
      CASE WHEN key LIKE 'request:%' OR key LIKE 'album:%' THEN artist_name END AS artistName,
      CASE WHEN key NOT IN ('upgrades','background') THEN album_mbid END AS albumMbid
    FROM (SELECT count(*) AS total FROM grouped) LEFT JOIN page ON true ORDER BY ${groupOrder}`);

export function activityGroups(user: RequestUser, page: Page = {}, limit = 25) {
  const rows = activityGroupsStmt.all(params(user, page, limit));
  const groups = rows.flatMap(({ total: _, ...group }) => (group.key === null ? [] : [group]));
  const syncSources = playlistSyncSources(
    groups.flatMap((group) => (group.playlistId ? [group.playlistId] : [])),
  );
  const singles = groups.flatMap(({ key }) => {
    if (!key.startsWith("track:")) return [];
    const jobId = key.slice("track:".length);
    return [{ id: "aurral-track_download-" + jobId, jobId, name: null }];
  });
  const tracks = new Map(
    singles.length ? activityRows(user, singles).map((item) => ["track:" + item.jobId, item]) : [],
  );
  return {
    total: rows[0]?.total ?? 0,
    items: groups.map((group) => {
      const source = group.playlistId && syncSources.get(group.playlistId);
      return {
        ...group,
        subtitle: source ? "Synced from " + source : group.subtitle,
        track: tracks.get(group.key),
      };
    }),
  };
}

export const itemViews = ["queue", "review", "group", "recent", "search"] as const;
type ItemPage = Page & {
  view: (typeof itemViews)[number] | "added";
  group?: string;
  remaining?: string;
  status?: string;
};
const historySource = `LEFT JOIN sources s ON s.id=coalesce(j.cause_playlist_id,j.started_by_playlist,h.metadata->>'$.playlistId',h.metadata->>'$.playlistType')`;
const historyRows = `SELECT h.id, h.metadata->>'$.jobId' AS jobId,s.name,h.created_at AS stamp,0 AS disc,0 AS track,0 AS downloading
  FROM aurral_history h
  LEFT JOIN download_jobs j ON j.id=h.metadata->>'$.jobId'
  ${historySource}
  WHERE h.created_at>=@since AND h.kind NOT IN (SELECT value FROM json_each(@hidden))
    AND NOT (h.kind='album_requested' AND EXISTS (
      SELECT 1 FROM download_jobs d WHERE d.request_group_id=h.metadata->>'$.requestGroupId'
      AND d.status IN ${active}
    ))
    AND (h.status!='failed' OR h.created_at>@failedSince)
    AND (j.id IS NULL OR (j.status NOT IN ('blocked','pending','downloading','cancel_requested')
      AND (@admin OR j.owner_id='library' OR j.owner_id IN (SELECT id FROM sources))))
    AND (h.status NOT IN ('pending','processing','blocked') OR j.id IS NOT NULL)
    AND ${visibleHistory} AND (@status='' OR h.status=@status)
    AND (@q='' OR instr(lower(h.title),@q) OR instr(lower(h.subtitle),@q)
      OR instr(lower(h.metadata->>'$.artistName'),@q) OR instr(lower(h.metadata->>'$.trackName'),@q)
      OR instr(lower(h.metadata->>'$.albumName'),@q) OR instr(lower(s.name),@q))`;

const jobSelection = `SELECT 'aurral-track_download-'||j.id AS id,j.id AS jobId,s.name,j.created_at AS stamp,
  j.disc_number AS disc,j.track_number AS track,j.status='downloading' AS downloading FROM download_jobs j ${sourceJoin}
  WHERE ${visibleJob} AND ${searchJob}`;
function itemSelection(view: ItemPage["view"], group: string, remaining: boolean) {
  switch (view) {
    case "queue":
      return `${jobSelection} AND j.status IN ${active}`;
    case "added":
      return `${historyRows} AND h.kind='track_download' AND h.status='completed'`;
    case "recent":
      return historyRows;
    case "review":
      return `${jobSelection} AND j.status='blocked' AND @review AND (@admin OR j.owner_id!='library' OR EXISTS (
        SELECT 1 FROM aurral_history WHERE id='aurral-track_download-'||j.id AND metadata->>'$.userId'=@user))`;
    case "search":
      return `${jobSelection} AND j.status IN ('blocked','pending','downloading','cancel_requested') UNION ALL ${historyRows}`;
    case "group": {
      let added = "";
      if (!remaining && group.startsWith("request:"))
        added = "OR (j.request_group_id=@request AND j.status='done')";
      if (!remaining && group.startsWith("playlist:"))
        added =
          "OR (j.status='done' AND j.id IN (SELECT canonical_job_id FROM playlist_tracks WHERE playlist_id=@playlist))";
      return `${jobSelection} AND (j.status IN ${active} ${added}) AND ${groupKey}=@group`;
    }
  }
}

export function activityItems(user: RequestUser, page: ItemPage, limit = 25) {
  const { view, group = "" } = page;
  const now = Date.now();
  const args = {
    ...params(user, page, limit),
    group,
    playlist: group.slice("playlist:".length),
    request: group.slice("request:".length),
    since: now - MAX_AGE_MS,
    failedSince: now - FAILED_RETENTION_MS,
    hidden: JSON.stringify([...ACTIVITY_HIDDEN_KINDS]),
    status: page.status ?? "",
    review: Number(hasPermission(user, "addAlbum")),
  };
  const select = itemSelection(view, group, page.remaining === "1");
  if (!limit) {
    const row = db
      .prepare<typeof args, { total: number }>(
        `WITH ${sources} SELECT count(*) AS total FROM (${select})`,
      )
      .get(args);
    return { total: row?.total ?? 0, items: [] };
  }
  let order = "stamp DESC,id";
  if (view === "queue") order = "downloading DESC,stamp,id";
  if (view === "group") order = "disc,track,stamp DESC,id";
  const rows = db
    .prepare<
      typeof args,
      ({ id: string; jobId: string | null; name: string | null } | { id: null }) & { total: number }
    >(`
    WITH ${sources}, matches AS MATERIALIZED (${select}),
      page AS (SELECT * FROM matches ORDER BY ${order} LIMIT @limit OFFSET @offset)
    SELECT id,jobId,name,total FROM (SELECT count(*) AS total FROM matches)
    LEFT JOIN page ON true ORDER BY ${order}`)
    .all(args);
  return {
    total: rows[0]?.total ?? 0,
    items: activityRows(
      user,
      rows.filter((row) => row.id !== null),
    ),
  };
}

const analysisCounts = db.prepare<[], { total: number; remaining: number; waiting: number }>(`
  SELECT (SELECT count(*) FROM audio_profiles) AS total,
         (SELECT count(*) FROM audio_profiles WHERE bpm IS NULL) AS remaining,
         EXISTS (SELECT 1 FROM jobs WHERE queue='audio-analysis' AND state='pending'
           AND payload->>'$.waitingForResources'=1) AS waiting
  WHERE EXISTS (SELECT 1 FROM audio_profiles WHERE bpm IS NULL)`);

function audioAnalysisProgress() {
  const counts = audioAnalysisEnabled && analysisCounts.get();
  if (!counts) return null;
  const paused = playbackSignal().aborted;
  return {
    completed: counts.total - counts.remaining,
    total: counts.total,
    paused,
    ...(counts.waiting && !paused && { waitingForResources: true }),
  };
}

export function activityOverview(user: RequestUser) {
  const groups = activityGroups(user, {}, 2);
  const review = activityItems(user, { view: "review" }, 3);
  const recent = activityItems(user, { view: "recent" }, groups.total || review.total ? 2 : 5);
  return {
    groups,
    review,
    recent,
    paused: dbOps.getSettings().playlistWorker.paused,
    analysis: audioAnalysisProgress(),
  };
}

const snapshotImportsStmt = db.prepare<ReturnType<typeof viewer>, { name: string; total: number }>(
  `SELECT coalesce(payload->>'$.name','Playlist') AS name, count(*) OVER () AS total
      ${pendingImports} ORDER BY created_at, id LIMIT 1`,
);

export function activitySnapshot(user: RequestUser, countsOnly = false) {
  const imports = snapshotImportsStmt.get(viewer(user));
  return {
    queue: activityItems(user, { view: "queue" }, countsOnly ? 0 : 2),
    review: activityItems(user, { view: "review" }, countsOnly ? 0 : 3),
    added: countsOnly ? [] : activityItems(user, { view: "added" }, 2).items,
    imports: imports ?? null,
    paused: dbOps.getSettings().playlistWorker.paused,
    analysis: audioAnalysisProgress(),
  };
}

const downloadControlsStmt = db.prepare<
  ReturnType<typeof viewer>,
  { cancelable: number; retryable: number }
>(`
    WITH ${sources}
    SELECT count(*) FILTER (WHERE status IN ('pending','downloading')) AS cancelable,
      count(*) FILTER (WHERE status='cancelled') AS retryable
    FROM download_jobs j
    WHERE status IN ('pending','downloading','cancelled') AND (
      (owner_id='library' AND (@admin OR EXISTS (
        SELECT 1 FROM aurral_history WHERE id='aurral-track_download-'||j.id AND metadata->>'$.userId'=@user
      ))) OR owner_id IN (SELECT id FROM sources)
    )`);

export function downloadControls(user: RequestUser) {
  const counts = downloadControlsStmt.get(viewer(user));
  return {
    cancelable: counts?.cancelable ?? 0,
    retryable: hasPermission(user, "addAlbum") ? (counts?.retryable ?? 0) : 0,
    paused: dbOps.getSettings().playlistWorker.paused,
  };
}
