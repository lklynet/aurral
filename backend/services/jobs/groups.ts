export const WORKER_GROUP = "worker" as const;
export const MEDIA_WORKER_GROUP = "media" as const;

export const WORKER_GROUPS = [WORKER_GROUP, MEDIA_WORKER_GROUP] as const;

export type WorkerGroup = (typeof WORKER_GROUPS)[number];
