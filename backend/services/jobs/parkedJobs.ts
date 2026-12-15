import { db } from "../../config/db-sqlite.ts";
import type { JobsRow } from "../../db/rows.ts";
import { parseJobPayload, wakeQueue, type JsonObject } from "./queue.ts";

// A parked job is a pending job whose payload says `parked` and whose run_at is
// its deadline. A retry has attempts above 0 and is left to its own delay.
const parkedWhere = `
  WHERE queue = ? AND state = 'pending' AND attempts = 0
    AND json_extract(payload, '$.parked') = 1 AND json_extract(payload, '$.source') = ?
`;
const listStatement = db.prepare<[string, string], Pick<JobsRow, "id" | "payload" | "run_at">>(
  `SELECT id, payload, run_at FROM jobs ${parkedWhere} ORDER BY id`,
);
const existsStatement = db.prepare<[string, string], { found: number }>(
  `SELECT 1 AS found FROM jobs ${parkedWhere} LIMIT 1`,
);
const settleStatement = db.prepare<{ id: number; runAt: number; patch: string }>(`
  UPDATE jobs SET run_at = @runAt, payload = json_patch(payload, @patch)
  WHERE id = @id AND state = 'pending' AND attempts = 0
`);

export type ParkedJob = { id: number; runAt: number; payload: JsonObject };
export type Move = { id: number; runAt: number; patch: JsonObject };
export type Wake = number | { id: number; patch?: JsonObject };

export function listParkedJobs(queue: string, source: string) {
  return listStatement.all(queue, source).flatMap((row): ParkedJob[] => {
    const payload = parseJobPayload(row.payload);
    return payload ? [{ id: row.id, runAt: row.run_at, payload }] : [];
  });
}

export const hasParkedJobs = (queue: string, source: string) =>
  existsStatement.get(queue, source) !== undefined;

const settle = (id: number, runAt: number, patch: JsonObject) =>
  settleStatement.run({ id, runAt, patch: JSON.stringify(patch) }).changes > 0;

// Moves deadlines and wakes jobs in one transaction, then wakes the worker
// once the transaction has committed.
export function settleParkedJobs(
  queue: string,
  { moves, wakes }: { moves: Move[]; wakes: Wake[] },
  now: number,
) {
  const woken = db.transaction(() => {
    for (const { id, runAt, patch } of moves) settle(id, runAt, patch);
    return wakes.filter((wake) =>
      typeof wake === "number"
        ? settle(wake, now, { parked: null })
        : settle(wake.id, now, { ...wake.patch, parked: null }),
    );
  })();
  if (woken.length > 0) wakeQueue(queue);
  return woken.length;
}
