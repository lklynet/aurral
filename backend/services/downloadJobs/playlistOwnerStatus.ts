import { hasPermission } from "../../../lib/permissions.ts";
import { userOps } from "../../db/helpers/index.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import type { JobFields } from "./downloadTracker.ts";

function allowedOwner(ownerId: unknown, permission: "accessFlows" | "accessPlaylists") {
  const owner = userOps.getUserAuthById(Number(ownerId));
  return owner?.status === "active" && hasPermission(owner, permission) ? owner : null;
}

export function playlistDownload(ownerId: unknown, downloadMissing = true) {
  if (!downloadMissing || ownerId == null) return { download: downloadMissing };
  const requester = allowedOwner(ownerId, "accessPlaylists");
  return { download: hasPermission(requester, "addAlbum"), requester };
}

export function ownerCan(
  ownerId: unknown,
  permission: "accessFlows" | "accessPlaylists",
  download = false,
) {
  if (ownerId == null) return true;
  const owner = allowedOwner(ownerId, permission);
  return !!owner && (!download || hasPermission(owner, "addAlbum"));
}

export function isPlaylistOwnerActive(playlistType: string | null | undefined) {
  const key = String(playlistType || "").trim();
  if (!key || key === "library") return true;
  const flow = flowPlaylistConfig.getFlow(key);
  if (flow) return ownerCan(flow.ownerUserId, "accessFlows", true);
  return ownerCan(
    flowPlaylistConfig.getStaticPlaylistDetails(key)?.ownerUserId,
    "accessPlaylists",
    true,
  );
}

export function deferForInactiveOwner<Payload extends object>(
  payload: Payload,
  job: JobFields<"playlistId" | "playlistType"> | null | undefined,
) {
  if (isPlaylistOwnerActive(job?.playlistId || job?.playlistType)) return null;
  return { ...payload, delaySeconds: 30 };
}
