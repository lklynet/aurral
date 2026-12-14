import * as v from "valibot";
import type { RequestUser } from "../../middleware/requestUser.ts";
import { callPlugin } from "./pluginHost.ts";
import { activePlugins, isCapabilityOn, pluginInput, type InstalledPlugin } from "./pluginStore.ts";

// Flows run in the background, so a plugin gets radio's full hard budget, not its soft one.
const FLOW_SOURCE_TIMEOUT_MS = 10_000;
const MAX_TRACKS = 500;

export const flowSourceResult = v.nullable(
  v.object({
    trackIds: v.pipe(v.array(v.pipe(v.number(), v.integer())), v.maxLength(MAX_TRACKS)),
  }),
);

const declaresFlowSource = (entry: InstalledPlugin) =>
  entry.manifest.flowSource && isCapabilityOn(entry, "flowSource");

export function hasFlowSourcePlugin(plugins = activePlugins()) {
  return plugins.some(declaresFlowSource);
}

// Unlike radio, which asks only the first plugin by id, a flow asks every
// plugin that declares the capability, and each gets an even share.
export function flowSourcePlugins(plugins = activePlugins()) {
  return plugins.filter(declaresFlowSource);
}

export function splitFlowSourceBudget(total: number, plugins: number) {
  if (!(total > 0) || !(plugins > 0)) return [];
  const share = Math.floor(total / plugins);
  let left = total - share * plugins;
  return Array.from({ length: plugins }, () => {
    const extra = left > 0 ? 1 : 0;
    left -= extra;
    return share + extra;
  });
}

export async function pluginFlowSourceTrackIds(
  plugin: InstalledPlugin,
  { id, username, role }: Pick<RequestUser, "id" | "username" | "role">,
  count: number,
  artists: string[],
) {
  const answer = await callPlugin(
    plugin,
    {
      path: "flowSource",
      input: { ...pluginInput(plugin), user: { id, username, role }, count, artists },
    },
    flowSourceResult,
    FLOW_SOURCE_TIMEOUT_MS,
  );
  return answer?.trackIds ?? null;
}
