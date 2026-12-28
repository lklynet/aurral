import hub, { type Bindings } from "./index.ts";
import { sendTrialEmails } from "./trialEmails.ts";

export default {
  fetch: hub.fetch,
  scheduled: (_event: unknown, env: Bindings) => sendTrialEmails(env),
};
