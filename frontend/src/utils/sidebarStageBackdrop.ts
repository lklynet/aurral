import { serverScoped } from "./server.ts";

export const SIDEBAR_STAGE_BACKDROP_EVENT = "aurral:sidebar-stage-backdrop";

const getSidebarStageBackdropStorageKey = (userId: number | null | undefined) =>
  serverScoped(`sidebar-stage-backdrop:${userId ?? "anonymous"}`);

export function getSidebarStageBackdropEnabled(userId: number | null | undefined) {
  if (typeof window === "undefined") return true;
  try {
    return window.localStorage.getItem(getSidebarStageBackdropStorageKey(userId)) !== "false";
  } catch {
    return true;
  }
}

export function setSidebarStageBackdropEnabled(
  userId: number | null | undefined,
  enabled: boolean,
) {
  if (typeof window === "undefined") return enabled;
  try {
    window.localStorage.setItem(getSidebarStageBackdropStorageKey(userId), String(enabled));
  } catch {
    return enabled;
  }
  window.dispatchEvent(new CustomEvent(SIDEBAR_STAGE_BACKDROP_EVENT, { detail: { userId } }));
  return enabled;
}

export function resolveSidebarStageBackdropVariant(
  channel = import.meta.env.VITE_RELEASE_CHANNEL,
): "nightly" | "preview" | null {
  const normalized = String(channel || "stable")
    .trim()
    .toLowerCase();
  if (normalized === "nightly") return "nightly";
  if (normalized === "preview") return "preview";
  return null;
}
