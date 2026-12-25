import { GUEST } from "../utils/server.ts";
import { createContext, use, useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { parseResponse, type InferRequestType, type InferResponseType } from "hono/client";
import type { LibraryMenuItem } from "../components/LibraryItemMenu";
import { Puzzle } from "../components/icons";
import { useAuth } from "../contexts/AuthContext";
import { useAudioQueueActions } from "../contexts/audioQueueContext";
import { useToast } from "../contexts/ToastContext";
import { queryClient as sharedQueryClient, queryKeys } from "../queryClient.ts";
import { normalizeStreamQueueTrack } from "../utils/audioQueue.ts";
import { pluginsClient } from "../utils/api/clients/plugins.ts";
import { useWebSocketChannel } from "./useWebSocket";
import { readApiError } from "../utils/api/errors.ts";
import { PLUGIN_ACTION_MAX_TRACKS } from "../../../lib/pluginActions.ts";
import { desktop } from "../utils/desktop.ts";

const ACTIONS_STALE_MS = 5 * 60_000;

const runAction = pluginsClient[":id"].actions[":action"].$post;
export type PluginActionRequestBody = InferRequestType<typeof runAction>["json"];
export type ActionTargetInput = Omit<PluginActionRequestBody, "input" | "values">;
type ActionTarget = "playlist" | "playlists" | "album" | "artist" | "track" | "page";

type ActionsQueryData = InferResponseType<typeof pluginsClient.actions.$get, 200>;
export type PluginAction = ActionsQueryData["actions"][number];
export type PluginPlacements = ActionsQueryData["placements"];
export type PluginPageData = InferResponseType<(typeof pluginsClient)[":id"]["page"]["$get"], 200>;
export type PluginSectionsData = InferResponseType<
  (typeof pluginsClient)["sections"][":placement"]["$get"],
  200
>;
export type PluginSearchData = InferResponseType<typeof pluginsClient.search.$get, 200>;
export type PluginDestinationValue = NonNullable<PluginPageData["header"]["destination"]>;
export type PluginActionField = NonNullable<PluginAction["fields"]>[number];
export type PluginActionConfirm = NonNullable<PluginAction["confirm"]>;

export type RunnablePluginAction = {
  pluginId: string;
  pluginName: string;
  id: string;
  label: string;
  target: ActionTarget;
  input?: PluginAction["input"];
  fields?: PluginActionField[];
  confirm?: PluginActionConfirm | null;
};

export type PluginActionPrompt = {
  action: RunnablePluginAction;
  target: ActionTargetInput;
};

export type PluginPlaylistPreviewRequest = {
  provider: string;
  url: string;
  sourceLabel: string;
  title?: string;
};

let openPrompt: PluginActionPrompt | null = null;
const promptListeners = new Set<() => void>();
function setPrompt(next: PluginActionPrompt | null) {
  openPrompt = next;
  for (const listener of promptListeners) listener();
}
const subscribePrompt = (listener: () => void) => {
  promptListeners.add(listener);
  return () => promptListeners.delete(listener);
};

export function openPluginActionPrompt(prompt: PluginActionPrompt) {
  setPrompt(prompt);
}

export function usePluginActionPrompt() {
  return {
    prompt: useSyncExternalStore(subscribePrompt, () => openPrompt),
    close: () => setPrompt(null),
  };
}

let openPlaylistPreview: PluginPlaylistPreviewRequest | null = null;
const previewListeners = new Set<() => void>();
function setPlaylistPreview(next: PluginPlaylistPreviewRequest | null) {
  openPlaylistPreview = next;
  for (const listener of previewListeners) listener();
}
const subscribePlaylistPreview = (listener: () => void) => {
  previewListeners.add(listener);
  return () => previewListeners.delete(listener);
};

export function openPluginPlaylistPreview(request: PluginPlaylistPreviewRequest) {
  setPlaylistPreview(request);
}

export function usePluginPlaylistPreview() {
  return {
    preview: useSyncExternalStore(subscribePlaylistPreview, () => openPlaylistPreview),
    close: () => setPlaylistPreview(null),
  };
}

export async function runPluginAction(
  action: Pick<RunnablePluginAction, "pluginId" | "id">,
  target: ActionTargetInput,
  options?: { input?: string; values?: Record<string, unknown> },
) {
  return parseResponse(
    runAction({
      param: { id: action.pluginId, action: action.id },
      json: {
        ...target,
        ...(options?.input !== undefined && { input: options.input }),
        ...(options?.values !== undefined && { values: options.values }),
      },
    }),
  );
}

export type PluginLinks = Extract<InferResponseType<typeof runAction, 200>, { links: unknown }>;
export const PluginLinksContext = createContext<((result: PluginLinks) => void) | null>(null);

export type PluginActionResult = Awaited<ReturnType<typeof runPluginAction>>;

export function pluginDestinationHref(destination: PluginDestinationValue): string | null {
  if (destination.type === "page") {
    return `/plugins/${encodeURIComponent(destination.pluginId)}/${destination.page}`;
  }
  if (destination.type === "album") {
    const ref =
      destination.releaseGroupMbid ?? (destination.albumId ? String(destination.albumId) : null);
    return ref ? `/album/${encodeURIComponent(ref)}` : null;
  }
  if (destination.type === "artist") {
    if (destination.mbid) return `/artist/${encodeURIComponent(destination.mbid)}`;
    if (destination.artistId)
      return `/library/artist/${encodeURIComponent(String(destination.artistId))}`;
    return null;
  }
  if (destination.type === "playlist") {
    return `/library/playlists/${encodeURIComponent(destination.playlistId)}`;
  }
  return null;
}

export function useOpenPluginDestination() {
  const navigate = useNavigate();
  const { showSuccess } = useToast();
  return (destination: PluginDestinationValue, fallbackTitle?: string) => {
    if (destination.type === "playlistPreview") {
      openPluginPlaylistPreview({
        provider: destination.provider,
        url: destination.url,
        sourceLabel: destination.sourceLabel,
        title: fallbackTitle,
      });
      return;
    }
    if (destination.type === "url") {
      const tab = window.open(destination.url, "_blank");
      if (tab) tab.opener = null;
      if (tab || desktop) return;
      showSuccess({
        message: fallbackTitle || "External link ready",
        action: {
          label: "Open",
          onClick: () => window.open(destination.url, "_blank", "noopener,noreferrer"),
        },
        duration: 8000,
      });
      return;
    }
    const href = pluginDestinationHref(destination);
    if (href) navigate(href);
  };
}

function invalidatePluginRefresh(
  qc: ReturnType<typeof useQueryClient>,
  refresh: PluginActionResult["refresh"],
) {
  if (!refresh) return;
  if (refresh === "page" || typeof refresh === "object") {
    void qc.invalidateQueries({ queryKey: ["plugins", "page"] });
    void qc.invalidateQueries({ queryKey: ["plugins", "sections"] });
    return;
  }
  if (refresh === "library") {
    void qc.invalidateQueries({ queryKey: ["library"] });
    return;
  }
  void qc.invalidateQueries({ queryKey: ["playlists"] });
}

function openExternalActionUrl(
  url: string,
  message: string,
  showSuccess: ReturnType<typeof useToast>["showSuccess"],
) {
  // The desktop app opens the system browser but always reports null. Elsewhere null
  // means blocked, which noopener would hide, so detach the opener by hand.
  const tab = window.open(url, "_blank");
  if (tab) tab.opener = null;
  if (tab || desktop) return;
  showSuccess({
    message,
    action: { label: "Open", onClick: () => window.open(url, "_blank", "noopener,noreferrer") },
    duration: 8000,
  });
}

function runActionPlayback(
  playback: Extract<PluginActionResult, { playback: unknown }>["playback"],
  message: string,
  queue: Pick<ReturnType<typeof useAudioQueueActions>, "playQueue" | "queueNext" | "addToQueue">,
  toast: Pick<ReturnType<typeof useToast>, "showSuccess" | "showError">,
) {
  const tracks = playback.tracks.map((track) => normalizeStreamQueueTrack(track));
  if (!tracks.length) {
    toast.showError("None of those tracks are available in your Library.");
    return;
  }
  const source = playback.label
    ? { type: "plugin", id: "plugin", label: playback.label }
    : undefined;
  if (playback.mode === "play") queue.playQueue(tracks, { source });
  else if (playback.mode === "queueNext") queue.queueNext(tracks, { source });
  else queue.addToQueue(tracks, { source });
  const note =
    playback.unavailableTracks > 0
      ? `${message} (${playback.unavailableTracks} unavailable skipped)`
      : message;
  toast.showSuccess(note);
}

export function useShowPluginActionResult() {
  const showLinks = use(PluginLinksContext);
  const openDestination = useOpenPluginDestination();
  const queue = useAudioQueueActions();
  const toast = useToast();
  const qc = useQueryClient();

  return (result: PluginActionResult) => {
    invalidatePluginRefresh(qc, result.refresh);
    if ("open" in result)
      return openExternalActionUrl(result.open, result.message, toast.showSuccess);
    if ("links" in result && showLinks) return showLinks(result);
    if ("destination" in result) {
      openDestination(result.destination, result.message);
      if (result.message) toast.showSuccess(result.message);
      return;
    }
    if ("playback" in result)
      return runActionPlayback(result.playback, result.message, queue, toast);
    toast.showSuccess(result.message);
  };
}

function usePluginActionsQuery() {
  const { user } = useAuth();
  return useQuery({
    queryKey: queryKeys.pluginActions(user?.id),
    queryFn: ({ signal }) => parseResponse(pluginsClient.actions.$get({}, { init: { signal } })),
    enabled: !GUEST && Boolean(user),
    staleTime: ACTIONS_STALE_MS,
  });
}

export function useHasPluginAlbumGroups() {
  return Boolean(usePluginActionsQuery().data?.albumGroups);
}

const EMPTY_PLACEMENTS: PluginPlacements = {
  homes: [],
  sections: { artist: false, album: false, playlist: false, discover: false },
  search: false,
  personalSettings: false,
};

export function usePluginPlacements(): PluginPlacements {
  return usePluginActionsQuery().data?.placements ?? EMPTY_PLACEMENTS;
}

export function useTriggerPluginAction() {
  const showResult = useShowPluginActionResult();
  const { showError } = useToast();
  return async (action: RunnablePluginAction, target: ActionTargetInput) => {
    if (action.input || action.fields?.length || action.confirm) {
      setPrompt({ action, target });
      return;
    }
    try {
      showResult(await runPluginAction(action, target));
    } catch (error) {
      const failure = readApiError(error);
      showError(failure.error || failure.text || `${action.pluginName} failed`);
    }
  };
}

export function usePluginActions() {
  const trigger = useTriggerPluginAction();
  const actions = usePluginActionsQuery();
  return (target: Exclude<ActionTarget, "page">, json: ActionTargetInput): LibraryMenuItem[] => {
    const { trackIds } = json;
    if (trackIds && (trackIds.length === 0 || trackIds.length > PLUGIN_ACTION_MAX_TRACKS))
      return [];
    const items: LibraryMenuItem[] = (actions.data?.actions ?? [])
      .filter((action) => action.target === target)
      .map((action) => ({
        id: `plugin-${action.pluginId}-${action.id}`,
        label: action.label,
        icon: Puzzle,
        onSelect: () => trigger(action, json),
      }));
    if (items.length > 2) {
      return [
        {
          id: "plugins",
          label: "Plugins",
          icon: Puzzle,
          submenuItems: items,
        },
      ];
    }
    return items;
  };
}

export function usePlaylistPluginActions(playlistId: string) {
  return usePluginActions()("playlist", { playlistId });
}

export function usePluginActionResults() {
  const { user } = useAuth();
  const { showSuccess, showError } = useToast();
  useWebSocketChannel(
    "plugins",
    (message) => {
      if (message.type !== "plugin_action_finished") return;
      if (message.refresh) {
        invalidatePluginRefresh(sharedQueryClient, message.refresh);
      }
      if (message.ok) showSuccess(message.message);
      else showError(message.message);
    },
    { enabled: Boolean(user) },
  );
}
