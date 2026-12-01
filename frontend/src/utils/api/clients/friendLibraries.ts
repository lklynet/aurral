import { hc } from "hono/client";
import type friendLibraries from "../../../../../backend/routes/friendLibraries.ts";
import { API_BASE_URL, apiFetch } from "../core.ts";

export const friendLibrariesClient = hc<typeof friendLibraries>(API_BASE_URL, {
  fetch: apiFetch,
})["friend-libraries"];
