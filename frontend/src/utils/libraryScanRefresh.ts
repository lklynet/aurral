import type { InfiniteData } from "@tanstack/react-query";
import type { InferResponseType } from "hono/client";
import type { staticPlaylistsClient } from "./api/clients/staticPlaylists.ts";
import { queryClient, queryKeys } from "../queryClient.ts";
import { invalidateLibraryViews } from "./api/endpoints/library.ts";
import type { ReadyQueueTrack } from "../../../backend/services/queueTracks.ts";
import type { WebSocketChannelMessage } from "../../../backend/services/websocketService.ts";

const LOOKUP_BY_ID = new Set(["lookup", "lookup-details", "artist"]);
const LOOKUP_BY_IDS = new Set(["lookup-batch", "album-lookup"]);

type Recommendations = InferResponseType<
  (typeof staticPlaylistsClient)["static-playlists"][":playlistId"]["recommendations"]["$get"],
  200
>;

function updateRecommendedTrack(track: Omit<ReadyQueueTrack, "jobId">) {
  queryClient.setQueriesData<InfiniteData<Recommendations>>(
    { queryKey: queryKeys.playlistRecommendations },
    (data) => {
      const matches = (song: Recommendations["tracks"][number]) =>
        song.trackMbid === track.trackMbid &&
        (!song.albumMbid || song.albumMbid === track.albumMbid);
      if (!data?.pages.some((page) => page.tracks.some(matches))) return;
      return {
        ...data,
        pages: data.pages.map((page) => ({
          ...page,
          tracks: page.tracks.map((song) => (matches(song) ? { ...song, owned: track } : song)),
        })),
      };
    },
  );
}

function recordReadyTracks(tracks: readonly ReadyQueueTrack[]) {
  const seeded = new Set<string>();
  for (const ready of tracks) {
    const { jobId, ...track } = ready;
    if (!jobId) continue;
    queryClient.setQueryData(queryKeys.readyDownload(jobId), ready);
    if (!track.trackMbid) continue;
    updateRecommendedTrack(track);
    for (const query of queryClient.getQueryCache().findAll({
      queryKey: ["library", "preview-track", { trackMbid: track.trackMbid }],
    })) {
      const lookup = query.queryKey[2];
      if (
        lookup &&
        typeof lookup === "object" &&
        "albumMbid" in lookup &&
        lookup.albumMbid &&
        lookup.albumMbid !== track.albumMbid
      )
        continue;
      void queryClient.cancelQueries({ queryKey: query.queryKey, exact: true });
      queryClient.setQueryData(query.queryKey, { owned: track });
      seeded.add(query.queryHash);
    }
  }
  return seeded;
}

const namesId = (ids: ReadonlySet<string> | null, id: unknown) =>
  ids === null || (typeof id === "string" && ids.has(id));

const listsLibraryState = ([scope, kind, id]: readonly unknown[]) => {
  if (scope === "search") return true;
  if (scope === "playlists") return kind === "status";
  if (scope !== "discovery") return false;
  return kind === "trending" || kind === "home" || (kind === "playlists" && id === "playlist");
};

const isChangedQuery = (queryKey: readonly unknown[], ids: ReadonlySet<string> | null) => {
  const [scope, kind, id] = queryKey;
  if (listsLibraryState(queryKey)) return true;
  if (scope === "artists")
    return (kind === "details" || kind === "listening") && namesId(ids, String(id));
  return (
    scope === "library" && typeof kind === "string" && libraryTrackQuery(kind, id, queryKey[3], ids)
  );
};

function libraryTrackQuery(
  kind: string,
  id: unknown,
  albumMbid: unknown,
  ids: ReadonlySet<string> | null,
) {
  if (kind === "releases" || kind === "preview-track") return true;
  if (kind === "tracks") return namesId(ids, albumMbid);
  if (LOOKUP_BY_ID.has(kind)) return namesId(ids, id);
  return (
    LOOKUP_BY_IDS.has(kind) &&
    (ids === null || (Array.isArray(id) && id.some((entry) => namesId(ids, entry))))
  );
}

export const handleScanMessage = (message: WebSocketChannelMessage) => {
  if (message.type !== "library_scan_completed") return;
  const { albumMbids, artistMbids, readyTracks } = message;
  const seeded = readyTracks?.length ? recordReadyTracks(readyTracks) : undefined;
  const fullScan = !albumMbids || !artistMbids;
  if (!fullScan && albumMbids.length === 0 && artistMbids.length === 0) return;
  refreshTrackAvailability(fullScan ? null : new Set([...albumMbids, ...artistMbids]), seeded);
};

export function refreshTrackAvailability(
  ids: ReadonlySet<string> | null = null,
  skipQueryHashes?: ReadonlySet<string>,
) {
  void invalidateLibraryViews();
  void queryClient.invalidateQueries({
    predicate: (query) =>
      !skipQueryHashes?.has(query.queryHash) && isChangedQuery(query.queryKey, ids),
  });
}
