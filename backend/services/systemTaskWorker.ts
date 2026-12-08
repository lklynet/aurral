import { createJobWorker, type TypedJob } from "./jobs/worker.ts";
import {
  SYSTEM_TASK_QUEUES,
  systemTask,
  systemTaskSchema,
  type SystemTask,
} from "./jobs/systemTasks.ts";
import { asAppError, isPermanentError } from "../../lib/errors.ts";

type RunContext = Omit<Parameters<ReturnType<typeof systemTask>["run"]>[1], "job">;

// A server that cannot answer the task spends its attempts on nothing.
export const resolveSystemTaskRetry = (error: unknown) =>
  isPermanentError(error)
    ? { action: "fail" as const, message: asAppError(error)?.message || String(error) }
    : undefined;

export async function processSystemTask(
  payload: SystemTask,
  job: TypedJob<SystemTask> | null = null,
  context: RunContext = {},
) {
  return systemTask(payload.kind).run(payload, { job, ...context });
}

const workers = new Map(
  SYSTEM_TASK_QUEUES.map((queue) => [
    queue.name,
    createJobWorker(queue, {
      schema: systemTaskSchema,
      processJob: processSystemTask,
      prepareJob: (payload, _job, context) => systemTask(payload.kind).prepare?.(context) ?? null,
      interruptible: (payload) => systemTask(payload.kind).interruptible === true,
      resolveRetry: resolveSystemTaskRetry,
      onJobSuccess(payload) {
        const cache = systemTask(payload.kind).invalidates;
        if (cache && process.connected && process.send) {
          process.send({ type: "cache-invalidate", cache });
        }
      },
    }),
  ]),
);

export function startSystemTaskWorker(name: string) {
  return workers.get(name)?.start();
}
