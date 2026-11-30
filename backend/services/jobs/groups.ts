export const WORKER_GROUP = "worker" as const;

export const WORKER_GROUPS = [WORKER_GROUP] as const;

export type WorkerGroup = (typeof WORKER_GROUPS)[number];
