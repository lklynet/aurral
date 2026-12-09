import * as v from "valibot";
import { dbOps } from "../db/helpers/index.ts";

const LIBRARY_SCAN_PROGRESS_KEY = "libraryScanProgress";
const SAVE_INTERVAL_MS = 1000;

const storedProgressSchema = v.object({
  jobId: v.number(),
  stage: v.picklist(["counting", "files", "finishing"]),
  done: v.number(),
  total: v.number(),
});

type StoredProgress = v.InferOutput<typeof storedProgressSchema>;
export type LibraryScanProgress = Omit<StoredProgress, "jobId">;

export function readLibraryScanProgress(jobId: number): LibraryScanProgress | null {
  const stored = dbOps.getJSONSetting(LIBRARY_SCAN_PROGRESS_KEY, storedProgressSchema);
  if (stored?.jobId !== jobId) return null;
  return { stage: stored.stage, done: stored.done, total: stored.total };
}

export type LibraryScanPart = {
  total(count: number): void;
  done(count: number): void;
};

// Each folder a scan walks is a part. Its total starts as an estimate and
// becomes exact once the scan has listed or walked the folder.
export function createLibraryScanProgress(jobId: number, finishingSteps: number, now = Date.now) {
  const parts = new Map<string, { done: number; total: number }>();
  let stage: StoredProgress["stage"] = "files";
  let counting = { done: 0, total: 0 };
  let stepsDone = 0;
  let savedAt = -Infinity;
  const totals = () => {
    if (stage === "counting") return counting;
    if (stage === "finishing") return { done: stepsDone, total: finishingSteps };
    let done = 0;
    let total = 0;
    for (const part of parts.values()) {
      done += part.done;
      total += Math.max(part.total, part.done);
    }
    return { done, total };
  };
  const save = (force: boolean) => {
    const time = now();
    if (!force && time - savedAt < SAVE_INTERVAL_MS) return;
    savedAt = time;
    dbOps.setJSONSetting(LIBRARY_SCAN_PROGRESS_KEY, { jobId, stage, ...totals() });
  };
  const enter = (next: StoredProgress["stage"]) => {
    if (stage === next) return false;
    stage = next;
    return true;
  };
  return {
    counted(done: number, total: number) {
      counting = { done, total };
      save(enter("counting"));
    },
    part(key: string): LibraryScanPart {
      let part = parts.get(key);
      if (!part) parts.set(key, (part = { done: 0, total: 0 }));
      const entry = part;
      return {
        total(count) {
          entry.total = count;
          save(enter("files"));
        },
        done(count) {
          entry.done += count;
          save(enter("files"));
        },
      };
    },
    step() {
      enter("finishing");
      stepsDone = Math.min(finishingSteps, stepsDone + 1);
      save(true);
    },
  };
}

export type LibraryScanProgressTracker = ReturnType<typeof createLibraryScanProgress>;

const noPart: LibraryScanPart = { total() {}, done() {} };

export const untrackedLibraryScan: LibraryScanProgressTracker = {
  counted() {},
  part: () => noPart,
  step() {},
};
