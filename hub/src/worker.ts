import hub, { type Bindings } from "./index.ts";
import { expireBackups } from "./backups.ts";
import { sendTrialEmails } from "./trialEmails.ts";

export default {
  fetch: hub.fetch,
  async scheduled(_event: unknown, env: Bindings) {
    const results = await Promise.allSettled([sendTrialEmails(env), expireBackups(env)]);
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  },
};
