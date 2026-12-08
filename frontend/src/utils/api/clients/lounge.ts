import { hc } from "hono/client";
import type lounge from "../../../../../backend/routes/lounge.ts";
import { API_BASE_URL, apiFetch } from "../core.ts";

export const loungeClient = hc<typeof lounge>(API_BASE_URL, { fetch: apiFetch }).lounge;
