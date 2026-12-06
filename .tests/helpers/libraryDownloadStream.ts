import { isRecord } from "../../lib/isRecord.ts";
import type { LibraryDownloadsChange } from "../../backend/services/downloadJobs/libraryDownloadEvents.ts";
import type { WebSocketClient, websocketService } from "../../backend/services/websocketService.ts";

type Service = typeof websocketService;

export const libraryDownloadStream = (service: Service) => {
  const received: Record<string, unknown>[] = [];
  const client = {
    id: "library-downloads-test",
    user: null,
    subscriptions: new Set<string>(),
    ws: {
      readyState: 1,
      send: (data: string) => {
        const message: unknown = JSON.parse(data);
        if (isRecord(message)) received.push(message);
      },
    },
  } as unknown as WebSocketClient;
  const drain = () => new Promise<void>((resolve) => setImmediate(resolve));
  const changes = async () => {
    await drain();
    return received
      .splice(0)
      .filter((message) => message.type === "library_downloads_changed")
      .map(({ started, finished }) => ({ started, finished }) as LibraryDownloadsChange);
  };
  return {
    client,
    received,
    async reset() {
      service.clients.delete(client);
      client.subscriptions.clear();
      await drain();
      received.length = 0;
      client.subscriptions.add("library-downloads");
      service.clients.add(client);
    },
    stop: () => service.clients.delete(client),
    drain,
    changes,
    settled: async () =>
      (await changes()).map((change) => ({
        started: change.started.map((ref) => ref.id),
        finished: change.finished,
      })),
  };
};
