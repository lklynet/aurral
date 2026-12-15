import * as v from "valibot";
import type { RequestUser } from "../../middleware/requestUser.ts";
import { callPlugin } from "./pluginHost.ts";
import { activePlugins, isCapabilityOn, pluginInput, type InstalledPlugin } from "./pluginStore.ts";
import { splitEvenly, type PluginCounts } from "../../../lib/flows.ts";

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

// Unlike radio, which asks only the first plugin by id, a flow asks every
// plugin that declares the capability.
export function splitFlowSourceBudget(total: number, plugins: number) {
  return splitEvenly(total, plugins);
}

// Per-plugin selections from the flow editor: a plugin with a stored weight
// gets its proportional share (largest-remainder, like the native sources);
// flows without per-plugin data keep the old even split.
export function splitPluginBudgets(
  total: number,
  plugins: InstalledPlugin[],
  pluginCounts?: Partial<PluginCounts> | null,
) {
  if (!(total > 0) || plugins.length === 0) return [];
  const weights = plugins.map((plugin) => {
    const value = Number(pluginCounts?.[plugin.manifest.id] ?? 0);
    return Number.isFinite(value) && value > 0 ? value : 0;
  });
  const sum = weights.reduce((acc, weight) => acc + weight, 0);
  if (sum <= 0) return splitFlowSourceBudget(total, plugins.length);
  const parts = weights.map((weight) => {
    const exact = (weight / sum) * total;
    return { count: Math.floor(exact), remainder: exact - Math.floor(exact) };
  });
  let left = total - parts.reduce((acc, part) => acc + part.count, 0);
  for (const part of [...parts].sort((a, b) => b.remainder - a.remainder)) {
    if (left <= 0) break;
    part.count += 1;
    left -= 1;
  }
  return parts.map((part) => part.count);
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
