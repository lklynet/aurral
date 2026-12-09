import { hc } from "hono/client";
import type labels from "../../../../../backend/routes/labels.ts";
import { API_BASE_URL, apiFetch } from "../core.ts";

export const labelsClient = hc<typeof labels>(API_BASE_URL, { fetch: apiFetch }).labels;
