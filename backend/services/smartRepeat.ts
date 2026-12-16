import { stat } from "node:fs/promises";
import PQueue from "p-queue";
import { parseSmartRepeat, type RepeatPlan } from "../../lib/smartRepeat.ts";
import { db } from "../config/db-sqlite.ts";
import type { SmartRepeatPlansRow } from "../db/rows.ts";
import { logger } from "./logger.ts";
import { mediaWorkerCommands } from "./mediaWorkerCommands.ts";
import { requestMediaWorker, shouldOffloadMedia } from "./mediaWorkerClient.ts";

const getPlan = db.prepare<[string], SmartRepeatPlansRow>(
  "SELECT * FROM smart_repeat_plans WHERE path = ?",
);
const savePlan = db.prepare<[string, number, number, string]>(
  `INSERT INTO smart_repeat_plans (path, size, mtime_ms, plan) VALUES (?, ?, ?, ?)
   ON CONFLICT(path) DO UPDATE SET size = excluded.size, mtime_ms = excluded.mtime_ms, plan = excluded.plan`,
);
const queue = new PQueue({ concurrency: 1 });
const inflight = new Map<string, Promise<RepeatPlan | null>>();

export async function smartRepeatPlan(path: string) {
  const file = await stat(path).catch(() => null);
  if (!file?.isFile()) return null;
  const mtime = file.mtimeMs;
  const cached = getPlan.get(path);
  if (cached?.size === file.size && cached.mtime_ms === mtime) {
    return parseSmartRepeat(JSON.parse(cached.plan));
  }

  const key = JSON.stringify([path, file.size, mtime]);
  const pending = inflight.get(key);
  if (pending) return pending;
  const task = queue
    .add(async () => {
      const analysis = shouldOffloadMedia()
        ? requestMediaWorker("analyzeSmartRepeat", [path], { timeoutMs: 310_000 })
        : mediaWorkerCommands.analyzeSmartRepeat(path);
      const result = await analysis.catch((error: unknown) => {
        logger.warn("media", "Smart Repeat analysis unavailable", error ?? undefined);
        return null;
      });
      if (!result) return null;
      const current = await stat(path).catch(() => null);
      if (current?.size !== file.size || current.mtimeMs !== file.mtimeMs) return null;
      savePlan.run(path, file.size, mtime, JSON.stringify(result));
      return result.plan;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, task);
  return task;
}
