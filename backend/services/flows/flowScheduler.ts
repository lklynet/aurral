import { asAppError } from "../../../lib/errors.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";

import { playlistOperationQueue } from "../playlists/playlistOperationQueue.ts";
import { ownerCan } from "../downloadJobs/playlistOwnerStatus.ts";
import {
  createPlaylistOperationToken,
  markLatestPlaylistOperationToken,
} from "../playlists/playlistOperations.ts";

export async function runScheduledFlowRefresh() {
  const due = flowPlaylistConfig.getDueForRefresh();
  if (due.length === 0) return;

  for (const flow of due) {
    if (!ownerCan(flow.ownerUserId, "accessFlows")) continue;
    try {
      const token = createPlaylistOperationToken();
      const tokenScope = `flow:${flow.id}:scheduled`;
      markLatestPlaylistOperationToken(tokenScope, token);
      await playlistOperationQueue.enqueuePayload({
        kind: "scheduled-flow-refresh",
        label: `scheduled:${flow.id}`,
        flowId: flow.id,
        tokenScope,
        token,
      });
    } catch (error) {
      console.error(`[FlowScheduler] Failed to refresh ${flow.id}:`, asAppError(error)?.message);
    }
  }
}
