import { createContext, use, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse, type InferRequestType, type InferResponseType } from "hono/client";
import type { LibraryMenuItem } from "../components/LibraryItemMenu";
import { Puzzle } from "../components/icons";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { queryKeys } from "../queryClient.ts";
import { pluginsClient } from "../utils/api/clients/plugins.ts";
import { useWebSocketChannel } from "./useWebSocket";
import { readApiError } from "../utils/api/errors.ts";
import { PLUGIN_ACTION_MAX_TRACKS } from "../../../lib/pluginActions.ts";
import { desktop } from "../utils/desktop.ts";

const ACTIONS_STALE_MS = 5 * 60_000;

const runAction = pluginsClient[":id"].actions[":action"].$post;
type ActionTargetInput = Omit<InferRequestType<typeof runAction>["json"], "input">;
type ActionTarget = "playlist" | "playlists" | "album" | "artist" | "track";
export type PluginAction = InferResponseType<
  typeof pluginsClient.actions.$get,
  200
>["actions"][number];
export type PluginActionPrompt = {
  action: PluginAction & { input: NonNullable<PluginAction["input"]> };
  target: ActionTargetInput;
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

export function usePluginActionPrompt() {
  return {
    prompt: useSyncExternalStore(subscribePrompt, () => openPrompt),
    close: () => setPrompt(null),
  };
}

export async function runPluginAction(
  action: PluginAction,
  target: ActionTargetInput,
  input?: string,
) {
  return parseResponse(
    runAction({
      param: { id: action.pluginId, action: action.id },
      json: { ...target, input },
    }),
  );
}

export type PluginLinks = Extract<InferResponseType<typeof runAction, 200>, { links: unknown }>;
export const PluginLinksContext = createContext<((result: PluginLinks) => void) | null>(null);

type PluginActionResult = Awaited<ReturnType<typeof runPluginAction>>;

export function useShowPluginActionResult() {
  const showLinks = use(PluginLinksContext);
  const { showSuccess } = useToast();
  return (result: PluginActionResult) => {
    if ("open" in result) {
      const { open: url } = result;
      // The desktop app opens the system browser but always reports null. Elsewhere null
      // means blocked, which noopener would hide, so detach the opener by hand.
      const tab = window.open(url, "_blank");
      if (tab) tab.opener = null;
      if (tab || desktop) return;
      showSuccess({
        message: result.message,
        action: { label: "Open", onClick: () => window.open(url, "_blank", "noopener,noreferrer") },
        duration: 8000,
      });
    } else if ("links" in result && showLinks) showLinks(result);
    else showSuccess(result.message);
  };
}

function usePluginActionsQuery() {
  const { user } = useAuth();
  return useQuery({
    queryKey: queryKeys.pluginActions(user?.id),
    queryFn: ({ signal }) => parseResponse(pluginsClient.actions.$get({}, { init: { signal } })),
    enabled: Boolean(user),
    staleTime: ACTIONS_STALE_MS,
  });
}

export function useHasPluginAlbumGroups() {
  return Boolean(usePluginActionsQuery().data?.albumGroups);
}

export function useHasPluginFlowSource() {
  return Boolean(usePluginActionsQuery().data?.flowSource);
}

export type FlowSourcePlugin = { id: string; name: string };

export function useFlowSourcePlugins(): FlowSourcePlugin[] {
  return usePluginActionsQuery().data?.flowSourcePlugins ?? [];
}

export function usePluginActions() {
  const showResult = useShowPluginActionResult();
  const { showError } = useToast();
  const actions = usePluginActionsQuery();
  return (target: ActionTarget, json: ActionTargetInput): LibraryMenuItem[] => {
    const { trackIds } = json;
    if (trackIds && (trackIds.length === 0 || trackIds.length > PLUGIN_ACTION_MAX_TRACKS))
      return [];
    const items: LibraryMenuItem[] = (actions.data?.actions ?? [])
      .filter((action) => action.target === target)
      .map((action) => ({
        id: `plugin-${action.pluginId}-${action.id}`,
        label: action.label,
        icon: Puzzle,
        onSelect: async () => {
          const { input } = action;
          if (input) return setPrompt({ action: { ...action, input }, target: json });
          try {
            showResult(await runPluginAction(action, json));
          } catch (error) {
            const failure = readApiError(error);
            showError(failure.error || failure.text || `${action.pluginName} failed`);
          }
        },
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
      if (message.ok) showSuccess(message.message);
      else showError(message.message);
    },
    { enabled: Boolean(user) },
  );
}
