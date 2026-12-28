import { enqueueSystemTask, SYSTEM_TASK_STARTUPS, type SystemTaskKind } from "./systemTasks.ts";
import { asAppError } from "../../../lib/errors.ts";

function enqueueOnce(kind: SystemTaskKind, delayMs: number, priority: number) {
  return enqueueSystemTask({ kind }, { delayMs, priority, dedupeKey: kind });
}

export function enqueueStartupTasks() {
  import("../libraryFiles/operations.ts")
    .then(({ resumeLibraryFileOperations }) => resumeLibraryFileOperations())
    .catch((error) =>
      console.warn(
        "[LibraryFiles] Could not resume file operations:",
        asAppError(error)?.message || error,
      ),
    );
  for (const { kind, delayMs, priority } of SYSTEM_TASK_STARTUPS) {
    enqueueOnce(kind, delayMs, priority);
  }
}
