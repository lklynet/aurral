import { websocketService, type WebSocketClient } from "../websocketService.ts";
import {
  LIBRARY_DOWNLOADS_CHANNEL,
  LIBRARY_DOWNLOADS_CHUNK,
  forgetAnnouncedLibraryDownloads,
  getActiveLibraryRefs,
} from "./libraryDownloadEvents.ts";

type SnapshotTransport = Pick<typeof websocketService, "on" | "off" | "send">;

// Sent in one synchronous run, so no event can land between the chunks.
function sendSnapshot(websocket: SnapshotTransport, client: WebSocketClient) {
  const jobs = getActiveLibraryRefs();
  let from = 0;
  do {
    const to = from + LIBRARY_DOWNLOADS_CHUNK;
    websocket.send(client, {
      channel: LIBRARY_DOWNLOADS_CHANNEL,
      timestamp: Date.now(),
      type: "library_downloads_snapshot",
      jobs: jobs.slice(from, to),
      first: from === 0,
      complete: to >= jobs.length,
    });
    from = to;
  } while (from < jobs.length);
}

export function startLibraryDownloadSnapshots({
  websocket = websocketService,
}: { websocket?: SnapshotTransport } = {}) {
  forgetAnnouncedLibraryDownloads();
  const onSubscribed = (client: WebSocketClient, channels: string[]) => {
    if (channels.includes(LIBRARY_DOWNLOADS_CHANNEL)) sendSnapshot(websocket, client);
  };
  websocket.on("subscribed", onSubscribed);
  return () => {
    websocket.off("subscribed", onSubscribed);
  };
}
