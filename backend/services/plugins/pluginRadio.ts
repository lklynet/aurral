import * as v from "valibot";
import type { RequestUser } from "../../middleware/requestUser.ts";
import { callPlugin } from "./pluginHost.ts";
import { activePlugins, isCapabilityOn, pluginInput } from "./pluginStore.ts";

const RADIO_TIMEOUT_MS = 10_000;
const MAX_TRACKS = 500;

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

export async function pluginRadioTrackIds(
  plugin: NonNullable<ReturnType<typeof radioPlugin>>,
  { id, username, role }: RequestUser,
  trackId: number,
  count: number,
) {
  const answer = await callPlugin(
    plugin,
    {
      path: "radio",
      input: { ...pluginInput(plugin), user: { id, username, role }, seed: { trackId }, count },
    },
    radioResult,
    RADIO_TIMEOUT_MS,
  );
  return answer?.trackIds ?? null;
}
