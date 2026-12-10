import { hc } from "hono/client";
import type sonosLinks from "../../../../../backend/routes/sonosLinks.ts";
import { API_BASE_URL, apiFetch } from "../core.ts";

export const sonosClient = hc<typeof sonosLinks>(API_BASE_URL, { fetch: apiFetch }).sonos;
