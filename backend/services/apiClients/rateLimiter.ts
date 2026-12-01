import { reserveMetadataProviderRequest } from "../metadataProviderBudget.ts";
import createLocalRateLimiter from "./localRateLimiter.ts";

// Background workers are separate processes, so a service's pace is booked in
// SQLite by wall clock. A booking more than one turn ahead means the clock went
// back, and the process paces itself alone instead of waiting it out.
export default function createRateLimiter(
  minTime: number,
  {
    maxQueue = Infinity,
    check,
    shared,
  }: { maxQueue?: number; check?: () => void; shared?: string } = {},
) {
  return createLocalRateLimiter(minTime, {
    maxQueue,
    check,
    ...(shared && {
      reserveTurn: (intervalMs: number) => reserveMetadataProviderRequest(shared, intervalMs),
    }),
  });
}
