import * as v from "valibot";

export const minPlaySeconds = 24;
const jump = v.object({
  exit: v.number(),
  enter: v.number(),
  score: v.number(),
  overlap: v.optional(v.number()),
});
const plan = v.object({ overlap: v.number(), jumps: v.array(jump) });

const smartRepeatResponse = v.object({ plan: v.nullable(plan) });
export type RepeatPlan = v.InferOutput<typeof plan>;
export type Jump = v.InferOutput<typeof jump>;

export function parseSmartRepeat(value: unknown) {
  return v.parse(smartRepeatResponse, value).plan;
}
