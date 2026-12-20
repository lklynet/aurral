import { hc } from "hono/client";
import type fileDownloads from "../../../../../backend/routes/library/fileDownloads.ts";
import { API_BASE_URL, apiFetch } from "../core.ts";

export const libraryFileDownloadsClient = hc<typeof fileDownloads>(API_BASE_URL, {
  fetch: apiFetch,
}).library["file-downloads"];
