import * as v from "valibot";

const jump = v.object({
  exit: v.number(),
  enter: v.number(),
  score: v.number(),
});
const plan = v.object({
  overlap: v.number(),
  jumps: v.array(jump),
  beats: v.optional(v.array(v.number())),
  lastBranch: v.optional(v.number()),
});

const smartRepeatResponse = v.object({ plan: v.nullable(plan) });
export type RepeatPlan = v.InferOutput<typeof plan>;

export function parseSmartRepeat(value: unknown) {
  return v.parse(smartRepeatResponse, value).plan;
}
