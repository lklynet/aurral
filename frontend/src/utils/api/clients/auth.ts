import { hc } from "hono/client";
import type auth from "../../../../../backend/routes/auth.ts";
import type { SavedServer } from "../../server.ts";
import { API_BASE_URL, apiFetch } from "../core.ts";

export const authClient = hc<typeof auth>(API_BASE_URL, { fetch: apiFetch }).auth;

export const authClientFor = ({ address, token }: SavedServer) =>
  hc<typeof auth>(`${address}/api`, { headers: { Authorization: `Bearer ${token}` } }).auth;
