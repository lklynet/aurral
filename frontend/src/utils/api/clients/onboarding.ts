import { hc } from "hono/client";
import type onboarding from "../../../../../backend/routes/onboarding.ts";
import { localServerFetch, onThisComputer } from "../../desktop.ts";
import { API_BASE_URL, apiFetch, apiFetchWithin } from "../core.ts";

export const onboardingClient = hc<typeof onboarding>(API_BASE_URL, {
  fetch: onThisComputer ? localServerFetch : apiFetch,
}).onboarding;

export const onboardingRestoreClient = hc<typeof onboarding>(API_BASE_URL, {
  fetch: onThisComputer ? localServerFetch : apiFetchWithin(30 * 60 * 1000),
}).onboarding.restore;
