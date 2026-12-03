import { hc } from "hono/client";
import type downloadClientSettings from "../../../../../backend/routes/settings/downloadClients.ts";
import { API_BASE_URL, apiFetch, apiFetchWithin } from "../core.ts";

const MANAGED_SLSKD_INSTALL_TIMEOUT_MS = 6 * 60 * 1000;

export const downloadClientSettingsClient = hc<typeof downloadClientSettings>(API_BASE_URL, {
  fetch: apiFetch,
}).settings;

export const managedSlskdInstallClient = hc<typeof downloadClientSettings>(API_BASE_URL, {
  fetch: apiFetchWithin(MANAGED_SLSKD_INSTALL_TIMEOUT_MS),
}).settings.slskd.managed;
