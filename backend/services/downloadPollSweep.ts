import * as v from "valibot";
import { asAppError } from "../../lib/errors.ts";
import { getDownloadClient } from "./download/downloadClientSettings.ts";
import { nativeDownloadSource } from "./download/nativeSources.ts";
import { NATIVE_SOURCE_IDS, type DownloadSource } from "./download/downloadSource.ts";
import {
  POLL_SECONDS,
  hasQuickPollsLeft,
  isSourceContractStep,
  pollDeadline,
} from "./download/sourcePipeline.ts";
import { downloadTracker } from "./downloadJobs/downloadTracker.ts";
import { isPipelinePayloadActive } from "./downloadJobs/downloadCancellation.ts";
import { isDownloadSourceEnabled } from "./downloadSourceService.ts";
import {
  hasParkedJobs,
  listParkedJobs,
  settleParkedJobs,
  type Move,
  type Wake,
} from "./jobs/parkedJobs.ts";
import { downloadPipelineQueue } from "./jobs/queues.ts";
import { logger } from "./logger.ts";
import {
  POLL_DELAY_SECONDS,
  checkStaleSlskdPolls,
  observeSlskdPoll,
  slskdPollDeadline,
} from "./slskdOrchestrator.ts";
import type { PipelinePayload } from "./downloadPipeline.ts";
import { pipelinePayloadSchema } from "./pipelinePayloadSchema.ts";

export const pollSweepSchema = v.object({ phase: v.literal("sweep"), source: v.string() });
export type PollSweep = v.InferOutput<typeof pollSweepSchema>;
export type PipelineJob = PipelinePayload | PollSweep;

const slskdClient = getDownloadClient("slskd");

export const isPollSweep = (payload: PipelineJob): payload is PollSweep =>
  v.is(pollSweepSchema, payload);

const interval = (source: string) => (source === "slskd" ? POLL_DELAY_SECONDS : POLL_SECONDS);

const observableSources = () => [
  "slskd",
  ...NATIVE_SOURCE_IDS.filter((id) => nativeDownloadSource(id)?.inFlight),
];

// A poll of a source that lists its transfers waits parked until its deadline
// or until a sweep of the source finds it needs its own poll.
export function pollParking(payload: PipelinePayload) {
  if (payload.phase !== "poll") return null;
  if (payload.source === "slskd") {
    const runAt = slskdPollDeadline(payload);
    return runAt ? { source: payload.source, runAt } : null;
  }
  if (!isSourceContractStep(payload) || hasQuickPollsLeft(payload)) return null;
  const native = nativeDownloadSource(payload.source);
  const runAt = native && pollDeadline(payload, native);
  return native && runAt ? { source: native.id, runAt, sweepSeconds: payload.delaySeconds } : null;
}

// One pending sweep per source: the dedupe key holds a running sweep too, so a
// sweep arms its successor from the worker once it has settled.
export function armPollSweep(source: string, delaySeconds = interval(source)) {
  downloadPipelineQueue.enqueue(
    { phase: "sweep", source },
    { delayMs: delaySeconds * 1000, dedupeKey: `sweep:${source}` },
  );
}

export function rearmPollSweep(source: string, delaySeconds?: number) {
  if (hasParkedJobs(downloadPipelineQueue.name, source)) armPollSweep(source, delaySeconds);
}

export function rearmPollSweeps() {
  for (const source of observableSources()) rearmPollSweep(source, 0);
}

type Parked = { id: number; runAt: number; payload: PipelinePayload };

const failure = (error: unknown) => asAppError(error)?.message || String(error);

// A row whose check throws is woken, so its own poll decides what happens.
function checked<T>({ id, payload }: Parked, fallback: T, check: () => T) {
  try {
    return check();
  } catch (error) {
    logger.info("download-pipeline", "Could not check a parked poll; waking it", {
      rowId: id,
      jobId: payload.jobId,
      error: failure(error),
    });
    return fallback;
  }
}

function needsOwnPoll(payload: PipelinePayload) {
  const job = downloadTracker.getJob(payload.jobId);
  return (
    !isPipelinePayloadActive(payload) || !job || job.status === "failed" || job.status === "done"
  );
}

const pendingIdOf = (payload: PipelinePayload) =>
  "pendingId" in payload && payload.pendingId ? payload.pendingId : "";

async function sweepContractSource(source: DownloadSource, rows: Parked[]) {
  const none = new Map<string, number | null>();
  const named = await (
    source.inFlight?.([...new Set(rows.map(({ payload }) => pendingIdOf(payload)))]) ??
    Promise.resolve(none)
  ).catch(() => none);
  const wakes: number[] = [];
  const moves: Move[] = [];
  for (const { id, runAt, payload } of rows) {
    const pendingId = pendingIdOf(payload);
    if (!named.has(pendingId)) {
      wakes.push(id);
      continue;
    }
    const progress = named.get(pendingId) ?? null;
    const unread = "unreadPolls" in payload && Number(payload.unreadPolls) > 0;
    if (unread || (payload.progress ?? null) !== progress)
      moves.push({ id, runAt, patch: { progress, unreadPolls: 0 } });
  }
  return { wakes, moves };
}

type WaitObservation = Extract<ReturnType<typeof observeSlskdPoll>, { kind: "wait" }>;

const movedWindow = (
  payload: Parameters<typeof observeSlskdPoll>[0],
  runAt: number,
  seen: WaitObservation,
) =>
  seen.runAt !== runAt ||
  payload.lastProgress !== seen.patch.lastProgress ||
  payload.lastProgressAt !== seen.patch.lastProgressAt ||
  (payload.progress ?? null) !== seen.patch.progress ||
  (payload.tailSince ?? null) !== seen.patch.tailSince;

async function sweepSlskd(rows: Parked[], now: number) {
  let listed: Map<string, Awaited<ReturnType<typeof slskdClient.listDownloads>>[number]>;
  try {
    listed = new Map(
      (await slskdClient.listDownloads()).map((transfer) => [transfer.id, transfer]),
    );
  } catch {
    return { wakes: rows.map(({ id }) => id), moves: [] };
  }
  const wakes: Wake[] = [];
  const moves: Move[] = [];
  const pending = [];
  for (const row of rows) {
    const { id, runAt, payload } = row;
    const seen =
      payload.source === "slskd"
        ? checked(row, { kind: "wake" as const }, () => observeSlskdPoll(payload, listed, now))
        : { kind: "wake" as const };
    if (seen.kind === "wake") {
      wakes.push(seen.patch ? { id, patch: seen.patch } : id);
    } else if (payload.source === "slskd" && seen.checkEvents) {
      pending.push({ id, payload, runAt: seen.runAt, patch: seen.patch });
    } else if (payload.source === "slskd" && movedWindow(payload, runAt, seen)) {
      moves.push({ id, runAt: seen.runAt, patch: seen.patch });
    }
  }
  const stale = await checkStaleSlskdPolls(pending, now);
  wakes.push(...stale.wakes);
  moves.push(...stale.moves);
  return { wakes, moves };
}

export async function runPollSweep({ source }: PollSweep) {
  const rows = listParkedJobs(downloadPipelineQueue.name, source).flatMap(
    ({ id, runAt, payload }): Parked[] => {
      const parsed = v.safeParse(pipelinePayloadSchema, payload);
      return parsed.success ? [{ id, runAt, payload: parsed.output }] : [];
    },
  );
  if (rows.length === 0) return;
  const now = Date.now();
  const own = rows.filter((row) => checked(row, true, () => needsOwnPoll(row.payload)));
  const waiting = rows.filter((row) => !own.includes(row));
  const native = nativeDownloadSource(source);
  const ready =
    source === "slskd"
      ? isDownloadSourceEnabled(source) && slskdClient.isConfigured()
      : Boolean(native) && isDownloadSourceEnabled(source);
  const wakes: Wake[] = own.map(({ id }) => id);
  const moves: Move[] = [];
  if (!ready) wakes.push(...waiting.map(({ id }) => id));
  else if (source === "slskd") {
    const swept = await sweepSlskd(waiting, now);
    wakes.push(...swept.wakes);
    moves.push(...swept.moves);
  } else if (native) {
    const swept = await sweepContractSource(native, waiting);
    wakes.push(...swept.wakes);
    moves.push(...swept.moves);
  }
  settleParkedJobs(downloadPipelineQueue.name, { moves, wakes }, now);
}
