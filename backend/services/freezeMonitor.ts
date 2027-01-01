import type { Server, ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";
import { logger } from "./logger.ts";
import { safePath } from "./logs.ts";

const MB = 1024 * 1024;
const MAX_LISTED_REQUESTS = 5;

/** Logs when something kept the server too busy to answer anyone, and what it was working on. */
export function startFreezeMonitor(
  server: Server,
  {
    log = logger,
    checkEveryMs = 1000,
    frozenMs = 2000,
  }: { log?: Pick<typeof logger, "warn">; checkEveryMs?: number; frozenMs?: number } = {},
) {
  // A request that froze the server can be done by the time this notices, so keep it one check longer.
  const requests = new Map<ServerResponse, string>();
  server.on("request", (req, res) => {
    requests.set(res, `${req.method} ${req.url?.split("?", 1)[0]}`);
  });

  let checkedAt = performance.now();
  let loop = performance.eventLoopUtilization();
  let cpu = process.cpuUsage();

  const timer = setInterval(() => {
    const now = performance.now();
    const lateMs = now - checkedAt - checkEveryMs;
    // A computer that was asleep is late too, but wasn't busy.
    const busyMs = performance.eventLoopUtilization(loop).active;
    if (lateMs >= frozenMs && busyMs >= lateMs) {
      const { user, system } = process.cpuUsage(cpu);
      const { rss, heapUsed } = process.memoryUsage();
      log.warn("system", `Aurral froze for ${(lateMs / 1000).toFixed(1)} seconds`, {
        cpuSeconds: Number(((user + system) / 1_000_000).toFixed(1)),
        memoryMb: Math.round(rss / MB),
        heapMb: Math.round(heapUsed / MB),
        requests: [...new Set(requests.values())].slice(0, MAX_LISTED_REQUESTS).map(safePath),
      });
    }
    for (const response of requests.keys()) if (response.closed) requests.delete(response);
    checkedAt = now;
    loop = performance.eventLoopUtilization();
    cpu = process.cpuUsage();
  }, checkEveryMs);
  timer.unref();
  return () => clearInterval(timer);
}
