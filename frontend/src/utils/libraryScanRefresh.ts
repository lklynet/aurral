import { queryClient } from "../queryClient.ts";
import { invalidateLibraryViews } from "./api/endpoints/library.ts";
import type { WebSocketChannelMessage } from "../../../backend/services/websocketService.ts";

const LOOKUP_BY_ID = new Set(["lookup", "lookup-details", "artist"]);
const LOOKUP_BY_IDS = new Set(["lookup-batch", "album-lookup"]);

const namesId = (ids: ReadonlySet<string> | null, id: unknown) =>
  ids === null || (typeof id === "string" && ids.has(id));

const listsLibraryState = (scope: unknown, kind: unknown) =>
  scope === "search" || (scope === "discovery" && (kind === "trending" || kind === "home"));

const isChangedQuery = (queryKey: readonly unknown[], ids: ReadonlySet<string> | null) => {
  const [scope, kind, id] = queryKey;
  if (listsLibraryState(scope, kind)) return true;
  if (scope === "artists") return kind === "details" && namesId(ids, String(id));
  if (scope !== "library" || typeof kind !== "string") return false;
  if (kind === "releases") return true;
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
  void invalidateLibraryViews();
  void queryClient.invalidateQueries({
    predicate: (query) => isChangedQuery(query.queryKey, ids),
  });
};
