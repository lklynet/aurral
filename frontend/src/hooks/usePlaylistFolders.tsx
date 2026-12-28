import { lazy, Suspense, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { playlistOrderQueryOptions } from "../utils/playlistOrderQuery.ts";
import { usersClient } from "../utils/api/clients/users.ts";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { moveToFolder, type SidebarOrder, type SidebarFolder } from "../utils/sidebarFolders";
import { Folder, Plus } from "../components/icons";
import type { LibraryMenuItem } from "../components/LibraryItemMenu";
import type { PlaylistStatus } from "../utils/playlistStats.ts";

const SidebarFolderEditor = lazy(() => import("../components/SidebarFolderEditor"));

function usePlaylistOrder() {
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
  const order = data?.ids ?? [];
  const saveOrder = (ids: string[], nextFolders = folders) => {
    mutate({ ids, ...(canGroup && { folders: nextFolders }) });
  };
  return { order, folders, canGroup, isLoading, saveOrder };
}

export function usePlaylistFolders(status: PlaylistStatus | null | undefined) {
  const { order, folders, canGroup, isLoading, saveOrder } = usePlaylistOrder();
  const [draft, setDraft] = useState<SidebarFolder | null>(null);
  const saveFolders = (next: SidebarFolder[]) => saveOrder(order, next);
  const newFolder = (label: string, ids: string[]): LibraryMenuItem => ({
    id: "new-folder",
    label,
    icon: Folder,
    closeBeforeSelect: true,
    onSelect: () => setDraft({ name: "", collapsed: false, ids }),
  });
  const moveItem = (id: string): LibraryMenuItem | undefined => {
    if (!canGroup) return undefined;
    const current = folders.find((folder) => folder.ids.includes(id));
    return {
      id: "move",
      label: "Move to folder",
      icon: Folder,
      submenuItems: [
        { ...newFolder("New folder…", [id]), icon: Plus },
        ...folders.map((folder) => ({
          id: `folder-${folder.name}`,
          label: folder.name,
          selected: folder === current,
          radio: true,
          onSelect: () => saveFolders(moveToFolder(folders, [id], folder.name)),
        })),
        ...(current
          ? [
              {
                id: "remove",
                label: "Remove from folder",
                separatorBefore: true,
                onSelect: () => saveFolders(moveToFolder(folders, [id])),
              },
            ]
          : []),
      ],
    };
  };
  return {
    order,
    folders,
    isLoading,
    saveOrder,
    saveFolders,
    moveItem,
    editFolder: setDraft,
    createItems: canGroup && status ? [newFolder("New folder", [])] : [],
    editor:
      draft && status ? (
        <Suspense fallback={null}>
          <SidebarFolderEditor
            draft={draft}
            folders={folders}
            status={status}
            onSave={saveFolders}
            onClose={() => setDraft(null)}
          />
        </Suspense>
      ) : null,
  };
}
