import { useMemo, useState } from "react";
import { parseResponse, type InferResponseType } from "hono/client";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { queryClient } from "../queryClient.ts";
import { friendLibrariesClient } from "../utils/api/clients/friendLibraries.ts";
import { readApiError } from "../utils/api/errors.ts";
import { firstAvailableFile, type LibraryTrack } from "../utils/libraryPageData.ts";

export type ConnectedFriendLibrary = InferResponseType<
  typeof friendLibrariesClient.connected.$get,
  200
>["libraries"][number];

export type FriendLibrariesOverview = InferResponseType<typeof friendLibrariesClient.$get, 200>;

export const friendLibrariesQueryKeys = {
  all: ["friend-libraries"] as const,
  connected: ["friend-libraries", "connected"] as const,
  overview: ["friend-libraries", "overview"] as const,
};

export function refreshFriendLibraries() {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: friendLibrariesQueryKeys.all }),
    queryClient.invalidateQueries({ queryKey: ["library"] }),
  ]);
}

const EMPTY_LIBRARIES: ConnectedFriendLibrary[] = [];

export function useConnectedFriendLibraries(enabled = true) {
  const { hasFeature } = useAuth();
  const query = useQuery({
    queryKey: friendLibrariesQueryKeys.connected,
    enabled: enabled && hasFeature("friendLibraries"),
    staleTime: 60_000,
    queryFn: ({ signal }) =>
      parseResponse(friendLibrariesClient.connected.$get({}, { init: { signal } })),
  });
  const libraries = query.data?.libraries ?? EMPTY_LIBRARIES;
  const byId = useMemo(
    () => new Map(libraries.map((library) => [library.id, library])),
    [libraries],
  );
  return { ...query, libraries, byId };
}

export function useFriendLibrariesOverview(enabled = true) {
  const { hasFeature } = useAuth();
  return useQuery({
    queryKey: friendLibrariesQueryKeys.overview,
    enabled: enabled && hasFeature("friendLibraries"),
    staleTime: 15_000,
    queryFn: ({ signal }) => parseResponse(friendLibrariesClient.$get({}, { init: { signal } })),
  });
}

export function isFriendOnlySources(sources: readonly string[] | null | undefined) {
  if (!sources?.length) return false;
  return sources.includes("friend") && !sources.includes("aurral") && !sources.includes("readonly");
}

export function resolveEntityFriend(
  entity: { sources?: readonly string[]; friendLibraryIds?: readonly string[] } | null | undefined,
  byId: ReadonlyMap<string, ConnectedFriendLibrary>,
) {
  if (!entity || !isFriendOnlySources(entity.sources)) return null;
  const ids = entity.friendLibraryIds ?? [];
  for (const id of ids) {
    const friend = byId.get(id);
    if (friend) return friend;
  }
  return null;
}

export function resolveTrackFriend(
  track: LibraryTrack | null | undefined,
  albumId: string | number | null | undefined,
  byId: ReadonlyMap<string, ConnectedFriendLibrary>,
) {
  if (!track) return null;
  const file = firstAvailableFile(track, albumId ?? null);
  if (!file || file.source !== "friend") return null;
  const friendId = file.friendLibraryId ?? track.friendLibraryIds?.[0];
  return friendId ? (byId.get(friendId) ?? null) : null;
}

export function useCopyFromFriend() {
  const { showError, showSuccess } = useToast();
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const copyFromFriend = async ({
    albumId,
    trackId,
    friendLibraryId,
    label,
  }: {
    albumId: number;
    trackId?: number;
    friendLibraryId?: string;
    label?: string;
  }) => {
    const key = trackId ? `${albumId}:${trackId}` : String(albumId);
    setBusyKey(key);
    try {
      const result = await parseResponse(
        friendLibrariesClient.copy.$post({
          json: {
            albumId,
            ...(trackId && { trackId }),
            ...(friendLibraryId && { friendLibraryId }),
          },
        }),
      );
      const count = result.queued;
      showSuccess(
        label
          ? `Copying ${label} from @${result.friendHandle}`
          : `Copying ${count} track${count === 1 ? "" : "s"} from @${result.friendHandle}`,
      );
      void queryClient.invalidateQueries({ queryKey: ["downloads"] });
    } catch (error) {
      const failure = readApiError(error);
      showError(failure.message || failure.text || "Could not copy from friend.");
    } finally {
      setBusyKey((current) => (current === key ? null : current));
    }
  };

  return { busyKey, copyFromFriend };
}
