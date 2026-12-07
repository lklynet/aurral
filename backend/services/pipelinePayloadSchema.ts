import * as v from "valibot";
import type { PipelinePayload } from "./downloadPipeline.ts";

const pipelineStepSchema = v.looseObject({
  jobId: v.string(),
  phase: v.string(),
  downloadAttemptId: v.nullish(v.string()),
  playlistId: v.nullish(v.string()),
  albumGroupJobIds: v.nullish(v.array(v.string())),
});

// Each source writes the rest of its step state and reads it back in its next step.
export const pipelinePayloadSchema = v.custom<PipelinePayload>((input) =>
  v.is(pipelineStepSchema, input),
);
