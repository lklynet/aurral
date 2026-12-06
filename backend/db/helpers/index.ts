import { settingsOps, type DbOps } from "./settings.ts";
import { userOps } from "./users.ts";
import { userIdentityOps } from "./userIdentities.ts";
import { cacheOps } from "./cache.ts";
import { discoveryOps } from "./discovery.ts";
import { overrideOps } from "./overrides.ts";
import { historyOps } from "./history.ts";
import { inboxOps } from "./inbox.ts";

export const dbOps: DbOps = {
  ...settingsOps,
  ...cacheOps,
  ...discoveryOps,
  ...overrideOps,
  ...historyOps,
  ...inboxOps,
};

export { userOps, userIdentityOps };
