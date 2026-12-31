import { db } from "../../config/db-sqlite.ts";
import type { JobsRow } from "../../db/rows.ts";
import { dbOps } from "../../db/helpers/index.ts";
import type { PipelinePayload } from "../downloadPipeline.ts";
import { wakeQueue } from "../jobs/queue.ts";
import { downloadPipelineQueue } from "../jobs/queues.ts";

// slskd starts one search every 7 seconds and runs each for up to a minute, so a track holds its
// place there far longer than at any other source. A track that moves on to slskd from another
// source therefore doesn't count toward the worker's search limit. It waits until slskd has a
// place free, and the oldest one goes on when a search ends.
const WAIT_LIMIT_MS = 7 * 24 * 60 * 60 * 1000;

const countSearchingStmt = db.prepare<[string], { slskd: number; limited: number }>(`
  SELECT COUNT(*) FILTER (WHERE source = 'slskd') AS slskd,
    COUNT(*) FILTER (WHERE source IS NOT 'slskd' OR tried = 0) AS limited
  FROM (
    SELECT json_extract(payload, '$.source') AS source,
      COALESCE(json_array_length(payload, '$.triedSources'), 0) AS tried
    FROM jobs
    WHERE queue = ? AND state IN ('pending', 'running')
      AND json_extract(payload, '$.phase') = 'search'
  )
`);
const waitingWhere = `
  queue = ? AND state = 'pending' AND json_extract(payload, '$.waitsForSlskd') = 1
`;
const hasWaitingStmt = db.prepare<[string], { found: number }>(
  `SELECT 1 AS found FROM jobs WHERE ${waitingWhere} LIMIT 1`,
);
const wakeOldestStmt = db.prepare<[number, string, number], Pick<JobsRow, "id">>(`
  UPDATE jobs SET run_at = ?,
    payload = json_set(json_remove(payload, '$.waitsForSlskd'), '$.phase', 'search')
  WHERE id IN (SELECT id FROM jobs WHERE ${waitingWhere} ORDER BY priority DESC, id LIMIT ?)
  RETURNING id
`);

const countSearching = () =>
  countSearchingStmt.get(downloadPipelineQueue.name) ?? { slskd: 0, limited: 0 };

const freePlaces = () => dbOps.getSettings().playlistWorker.concurrency - countSearching().slskd;

// The searches that keep the worker from starting another track.
export const countLimitedSearches = () => countSearching().limited;

export const mustWaitForSlskd = (payload: PipelinePayload) =>
  payload.source === "slskd" &&
  payload.phase === "search" &&
  !payload.searchQueries &&
  Boolean(payload.triedSources?.length) &&
  freePlaces() <= 0;

export function enqueueSlskdWait(payload: PipelinePayload) {
  downloadPipelineQueue.enqueue(
    { ...payload, phase: "waiting", waitsForSlskd: true },
    { delayMs: WAIT_LIMIT_MS },
  );
}

export function startWaitingSlskdSearches() {
  const queue = downloadPipelineQueue.name;
  if (!hasWaitingStmt.get(queue)) return;
  const free = freePlaces();
  if (free > 0 && wakeOldestStmt.all(Date.now(), queue, free).length > 0) wakeQueue(queue);
}
