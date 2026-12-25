import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { playlistOrderQueryOptions } from "../utils/playlistOrderQuery.ts";
import { usersClient } from "../utils/api/clients/users.ts";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { moveToFolder, type SidebarOrder, type SidebarFolder } from "../utils/sidebarFolders";
import { Folder, Plus } from "../components/icons";
import type { LibraryMenuItem } from "../components/LibraryItemMenu";
export function usePlaylistOrder() {
  const { user, hasFeature } = useAuth();
  const { showError } = useToast();
  const queryClient = useQueryClient();
  const options = playlistOrderQueryOptions(user?.id);
  const { data, isLoading } = useQuery(options);
  const mutationKey = ["save-playlist-order", user?.id];
  const { mutate } = useMutation({
    mutationKey,
    scope: { id: "playlist-order" },
    mutationFn: (json: SidebarOrder) =>
      parseResponse(usersClient.me["playlist-order"].$put({ json })),
    onMutate: async (next) => {
      await queryClient.cancelQueries({ queryKey: options.queryKey });
      const previous = queryClient.getQueryData(options.queryKey);
      queryClient.setQueryData(options.queryKey, next);
      return { previous };
    },
    onSuccess: (saved) => {
      if (queryClient.isMutating({ mutationKey }) === 1)
        queryClient.setQueryData(options.queryKey, saved);
    },
    onError: (_error, _order, context) => {
      if (queryClient.isMutating({ mutationKey }) === 1) {
        if (context?.previous) queryClient.setQueryData(options.queryKey, context.previous);
        void queryClient.invalidateQueries({ queryKey: options.queryKey });
      }
      showError("Couldn't save playlist order");
    },
  });

  const canGroup = !!data && hasFeature("playlistFolders");
  const folders = canGroup ? (data.folders ?? []) : [];
  const ids = data?.ids ?? [];
  const saveOrder = (nextIds: string[], nextFolders = folders) => {
    mutate({ ids: nextIds, ...(canGroup && { folders: nextFolders }) });
  };
  return { order: ids, folders, canGroup, isLoading, saveOrder };
}

export function moveMenu(
  id: string,
  folders: SidebarFolder[],
  save: (folders: SidebarFolder[]) => void,
  create: (ids: string[]) => void,
): LibraryMenuItem {
  return {
    id: "move",
    label: "Move to folder",
    icon: Folder,
    submenuItems: [
      {
        id: "new-folder",
        label: "New folder…",
        icon: Plus,
        closeBeforeSelect: true,
        onSelect: () => create([id]),
      },
      ...folders.map((folder) => ({
        id: "folder-" + folder.name,
        label: folder.name,
        selected: folder.ids.includes(id),
        radio: true,
        onSelect: () => save(moveToFolder(folders, [id], folder.name)),
      })),
      ...(folders.some((folder) => folder.ids.includes(id))
        ? [
            {
              id: "remove",
              label: "Remove from folder",
              separatorBefore: true,
              onSelect: () => save(moveToFolder(folders, [id])),
            },
          ]
        : []),
    ],
  };
}
