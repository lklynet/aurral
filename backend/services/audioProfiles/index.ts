import { audioAnalysisEnabled } from "../../config/constants.ts";
import { db } from "../../config/db-sqlite.ts";
import { pendingGroups } from "../soundGroups/store.ts";
import { audioAnalysisQueue } from "../jobs/queues.ts";

const hasPending = db.prepare("SELECT 1 FROM audio_profiles WHERE bpm IS NULL LIMIT 1");

export type AnalysisSchedule = { delayMs: number; waitingForResources?: boolean };

export function scheduleAudioAnalysis(
  { delayMs, waitingForResources }: AnalysisSchedule = { delayMs: 60_000 },
) {
  if (audioAnalysisEnabled && (hasPending.get() || pendingGroups(false))) {
    audioAnalysisQueue.enqueue(
      { waitingForResources },
      { dedupeKey: "analyze", delayMs, priority: -10 },
    );
  }
}
