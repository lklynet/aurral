import { db } from "../config/db-sqlite.ts";
import type { MetadataProviderBudgetRow } from "../db/rows.ts";

db.exec(`
  CREATE TABLE IF NOT EXISTS metadata_provider_budget (
    base_url TEXT PRIMARY KEY,
    next_request_at INTEGER NOT NULL DEFAULT 0,
    forbidden_until INTEGER NOT NULL DEFAULT 0,
    rate_limited_until INTEGER NOT NULL DEFAULT 0
  );
`);

const readBudget = db.prepare<[string], MetadataProviderBudgetRow>(
  "SELECT * FROM metadata_provider_budget WHERE base_url = ?",
);
const CLOCK_SLACK_MS = 2;

const reserve = db.prepare<
  [string, number, number],
  Pick<MetadataProviderBudgetRow, "next_request_at">
>(`
  INSERT INTO metadata_provider_budget(base_url, next_request_at) VALUES (?, ?)
  ON CONFLICT(base_url) DO UPDATE SET next_request_at = excluded.next_request_at
  WHERE metadata_provider_budget.next_request_at <= ?
  RETURNING next_request_at
`);

export function reserveMetadataProviderRequest(baseUrl: string, intervalMs: number) {
  const now = Date.now();
  if (reserve.get(baseUrl, now + intervalMs, now + CLOCK_SLACK_MS)) return 0;
  const bookedUntil = Number(readBudget.get(baseUrl)?.next_request_at || 0);
  return Math.max(1, bookedUntil - Date.now());
}
