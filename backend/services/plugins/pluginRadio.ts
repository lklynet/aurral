import * as v from "valibot";
import type { RequestUser } from "../../middleware/requestUser.ts";
import { callPlugin } from "./pluginHost.ts";
import {
  activePlugins,
  isCapabilityOn,
  pluginInput,
  withPluginUserContext,
} from "./pluginStore.ts";

const RADIO_TIMEOUT_MS = 10_000;
export const MAX_TRACKS = 500;

export const radioResult = v.nullable(
  v.object({
    trackIds: v.pipe(v.array(v.pipe(v.number(), v.integer())), v.maxLength(MAX_TRACKS)),
  }),
);

export function radioPlugin() {
  return (
    activePlugins().find((plugin) => plugin.manifest.radio && isCapabilityOn(plugin, "radio")) ??
    null
  );
}

export const takesManySeeds = ({ manifest }: NonNullable<ReturnType<typeof radioPlugin>>) =>
  typeof manifest.radio === "object" && manifest.radio.multiTrackSeed;

export async function pluginRadioTrackIds(
  plugin: NonNullable<ReturnType<typeof radioPlugin>>,
  { id, username, role }: RequestUser,
  trackIds: [number, ...number[]],
  count: number,
) {
  const answer = await withPluginUserContext(
    plugin,
    { id, username, role },
    { scope: "act", ttlMs: RADIO_TIMEOUT_MS },
    (userContext) =>
      callPlugin(
        plugin,
        {
          path: "radio",
          input: {
            ...pluginInput(plugin),
            ...userContext,
            seed: { trackId: trackIds[0], trackIds },
            count,
          },
        },
        radioResult,
        RADIO_TIMEOUT_MS,
      ),
  );
  return answer?.trackIds ?? null;
}
