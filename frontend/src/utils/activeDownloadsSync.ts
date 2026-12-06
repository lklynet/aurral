import { hashKey } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { queryClient, queryKeys } from "../queryClient.ts";
import { libraryDownloadsClient } from "./api/clients/libraryDownloads.ts";
import { invalidateLibraryViews } from "./api/endpoints/library.ts";
import { isWebSocketOpen } from "./webSocketConnection.ts";
import {
  activeDownloadsFromList,
  activeDownloadsFromRefs,
  applyActiveDownloadsChange,
  createActiveDownloads,
  hasActiveDownloads,
  type ActiveDownloads,
} from "./activeDownloads.ts";
import type { LibraryDownloadRef } from "../../../backend/services/downloadJobs/libraryDownloadEvents.ts";
import type { WebSocketChannelMessage } from "../../../backend/services/websocketService.ts";

let snapshotChunks: LibraryDownloadRef[] = [];

export const fetchActiveDownloads = async ({ signal }: { signal: AbortSignal }) => {
  const list = await parseResponse(
    libraryDownloadsClient.downloads.active.$get(undefined, { init: { signal } }),
  );
  const current = queryClient.getQueryData<ActiveDownloads>(queryKeys.activeDownloads);
  if (isWebSocketOpen()) return current ?? createActiveDownloads();
  return activeDownloadsFromList(list, current);
};

const DISCONNECTED_POLL_MS = 5_000;

export const activeDownloadsQuery = {
  queryKey: queryKeys.activeDownloads,
  queryFn: fetchActiveDownloads,
  staleTime: Infinity,
  refetchInterval: (query: { state: { data: ActiveDownloads | undefined } }) =>
    hasActiveDownloads(query.state.data) ? DISCONNECTED_POLL_MS : false,
};

export const handleDownloadsMessage = (message: WebSocketChannelMessage) => {
  if (message.type === "library_downloads_snapshot") {
    if (message.first) snapshotChunks = [];
    snapshotChunks.push(...message.jobs);
    if (!message.complete) return;
    const refs = snapshotChunks;
    snapshotChunks = [];
    queryClient.setQueryData<ActiveDownloads>(queryKeys.activeDownloads, (current) =>
      activeDownloadsFromRefs(refs, current),
    );
  } else if (message.type === "library_downloads_changed") {
    queryClient.setQueryData<ActiveDownloads>(queryKeys.activeDownloads, (current) =>
      applyActiveDownloadsChange(current ?? createActiveDownloads(), message),
    );
  }
};

const LOOKUP_BY_ID = new Set(["lookup", "lookup-details", "artist"]);
const LOOKUP_BY_IDS = new Set(["lookup-batch", "album-lookup"]);

const namesId = (ids: ReadonlySet<string> | null, id: unknown) =>
  ids === null || (typeof id === "string" && ids.has(id));

const isChangedQuery = (queryKey: readonly unknown[], ids: ReadonlySet<string> | null) => {
  const [scope, kind, id] = queryKey;
  if (scope === "search") return true;
  if (scope === "artists") return kind === "details" && namesId(ids, String(id));
  if (scope !== "library" || typeof kind !== "string") return false;
  if (LOOKUP_BY_ID.has(kind)) return namesId(ids, id);
  return (
    LOOKUP_BY_IDS.has(kind) &&
    (ids === null || (Array.isArray(id) && id.some((entry) => namesId(ids, entry))))
  );
};

export const handleScanMessage = (message: WebSocketChannelMessage) => {
  if (message.type !== "library_scan_completed") return;
  const { albumMbids, artistMbids } = message;
  const fullScan = !albumMbids || !artistMbids;
  if (!fullScan && albumMbids.length === 0 && artistMbids.length === 0) return;
  const ids = fullScan ? null : new Set([...albumMbids, ...artistMbids]);
  void invalidateLibraryViews({ refetch: false });
  void queryClient.invalidateQueries({
    predicate: (query) => isChangedQuery(query.queryKey, ids),
  });
};

queryClient.getQueryCache().subscribe((event) => {
  if (event.type === "removed" && event.query.queryHash === hashKey(queryKeys.activeDownloads)) {
    snapshotChunks = [];
  }
});
