import os from "node:os";
import { isRecord } from "../../lib/isRecord.ts";

// libuv has no name for EDQUOT, so Node reports it as code "UNKNOWN" with the raw errno.
const EDQUOT_ERRNO = os.constants.errno.EDQUOT;

export function isIgnorableStdioError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  if (error.code === "EPIPE" || error.code === "ENOSPC") return true;
  if (typeof error.errno === "number" && error.errno === -EDQUOT_ERRNO) return true;
  return false;
}

export function handleStdioError(error: unknown): void {
  if (isIgnorableStdioError(error)) return;
  throw error;
}

export function installStdioErrorGuards(): void {
  process.stdout.on("error", handleStdioError);
  process.stderr.on("error", handleStdioError);
}
