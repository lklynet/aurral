import type { Context } from "hono";
import * as v from "valibot";
import type { AppEnv } from "../../middleware/requestUser.ts";
import { parseFriendMediaPath } from "../../services/friendLibraries/friendLibraryStore.ts";
import { gaplessInfo } from "../../services/gaplessInfo.ts";
import { smartRepeatPlan } from "../../services/smartRepeat.ts";
import { streamQuery, type streamSubsonicAudio } from "../../services/subsonicTranscodeService.ts";
import { sendViaNode } from "./sendViaNode.ts";

export const playerStreamQuery = v.object({
  ...streamQuery.entries,
  smartRepeat: v.optional(v.literal("1")),
  gapless: v.optional(v.literal("1")),
});

export async function sendPlayerStream(
  c: Context<AppEnv>,
  send: typeof streamSubsonicAudio,
  path: string,
  options: v.InferOutput<typeof playerStreamQuery>,
) {
  if (options.gapless) {
    const local = !parseFriendMediaPath(path) && !options.timeOffset;
    return c.json({ gapless: local ? await gaplessInfo(path) : null });
  }
  if (!options.smartRepeat) return sendViaNode(c, send, path, options);
  if (parseFriendMediaPath(path) || options.timeOffset) return c.json({ plan: null });
  return c.json({ plan: await smartRepeatPlan(path) });
}
