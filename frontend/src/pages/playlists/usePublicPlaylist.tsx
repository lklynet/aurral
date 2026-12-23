import { GUEST } from "../../utils/server.ts";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { ConfirmModal } from "../../components/ConfirmModal";
import { useAuth } from "../../contexts/AuthContext";
import { useToast } from "../../contexts/ToastContext";
import { useSettingsRoute } from "../../navigation/settingsRoute.tsx";
import { queryKeys } from "../../queryClient.ts";
import { hubLinkClient } from "../../utils/api/clients/hubLink.ts";
import { readApiError } from "../../utils/api/errors.ts";
import type { StaticPlaylist } from "../../utils/playlistStats.ts";
import { Globe } from "../../components/icons";

function buildPublicConfirmProps(handle: string | null, playlistName: string) {
  if (handle) {
    return {
      title: `Make ${playlistName} public?`,
      body: `Anyone using Aurral can find it on Discover and add it. It shows as @${handle}, with its title and tracks. No files are shared.`,
      confirmLabel: "Make public",
    };
  }
  return {
    title: "Link aurral.org first",
    body: "Public playlists show your aurral.org handle. Link an account in Profile, then try again.",
    confirmLabel: "Open Profile",
  };
}

function buildPublicModalProps(
  handle: string | null,
  playlistName: string,
  problem: { message: string; rename: boolean } | null,
) {
  return {
    ...buildPublicConfirmProps(handle, playlistName),
    cancelLabel: problem?.rename ? "Edit details" : "Cancel",
    error: problem?.message,
  };
}

export function usePublicPlaylist(playlist: StaticPlaylist, onEditDetails: () => void) {
  const { user } = useAuth();
  const { showError, showSuccess } = useToast();
  const settings = useSettingsRoute();
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [problem, setProblem] = useState<{ message: string; rename: boolean } | null>(null);
  const userId = user?.id;
  const queryKey = queryKeys.publicPlaylists(userId);
  const eligible = !GUEST && playlist.ownerUserId === userId;
  const state = useQuery({
    queryKey,
    queryFn: () => parseResponse(hubLinkClient["public-playlists"].$get()),
    enabled: eligible,
  });
  const param = { param: { playlistId: encodeURIComponent(playlist.id) } };
  const settle = (next: NonNullable<typeof state.data>) => {
    queryClient.setQueryData(queryKey, next);
    void queryClient.invalidateQueries({ queryKey: queryKeys.communityPlaylists(userId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.hubLink(userId), exact: true });
  };
  const publish = useMutation({
    mutationFn: () => parseResponse(hubLinkClient["public-playlists"][":playlistId"].$put(param)),
    onSuccess: (next) => {
      settle(next);
      setConfirming(false);
      showSuccess(`${playlist.name} is public.`);
    },
    onError: (error) => {
      const { status, error: message } = readApiError(error);
      setProblem({
        message: message || "Couldn't reach aurral.org. Try again.",
        rename: status === 422,
      });
    },
  });
  const hide = useMutation({
    mutationFn: () =>
      parseResponse(hubLinkClient["public-playlists"][":playlistId"].$delete(param)),
    onSuccess: (next) => {
      settle(next);
      showSuccess(`${playlist.name} is private.`);
    },
    onError: (error) => showError(readApiError(error).error || "Couldn't reach aurral.org."),
  });

  const isSynced = playlist.importSource?.syncEnabled === true;
  const { playlistIds, available, handle = null } = state.data ?? {};
  const isPublic = Boolean(playlistIds?.includes(playlist.id));
  const shown = eligible && (isPublic || (!isSynced && available));
  const close = () => {
    setConfirming(false);
    setProblem(null);
  };
  const modalCopy = buildPublicModalProps(handle, playlist.name, problem);

  return {
    isPublic,
    menuItem: shown
      ? {
          id: "public",
          label: isPublic ? "Make private" : "Make public",
          icon: Globe,
          onSelect: () => {
            if (isPublic) return hide.mutate();
            setConfirming(true);
            void state.refetch();
          },
        }
      : null,
    modal: (
      <ConfirmModal
        open={confirming}
        title={modalCopy.title}
        body={modalCopy.body}
        confirmLabel={modalCopy.confirmLabel}
        cancelLabel={modalCopy.cancelLabel}
        busyLabel="Publishing…"
        tone="primary"
        busy={publish.isPending}
        error={modalCopy.error}
        onCancel={() => {
          const rename = problem?.rename;
          close();
          if (rename) onEditDetails();
        }}
        onConfirm={() => {
          if (!handle) {
            close();
            settings.open("profile");
            return;
          }
          setProblem(null);
          publish.mutate();
        }}
      />
    ),
  };
}
