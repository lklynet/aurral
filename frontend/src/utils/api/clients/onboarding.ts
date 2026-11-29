import { hc } from "hono/client";
import type onboarding from "../../../../../backend/routes/onboarding.ts";
import { localServerFetch, onThisComputer } from "../../desktop.ts";
import { API_BASE_URL, apiFetch } from "../core.ts";

export const onboardingClient = hc<typeof onboarding>(API_BASE_URL, {
  fetch: onThisComputer ? localServerFetch : apiFetch,
}).onboarding;
