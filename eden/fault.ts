import { readFileSync } from "node:fs";

export const faults = ["metadata", "rate-limit", "download", "flaky", "off"] as const;

export function readFault(file = process.env.EDEN_FAULT) {
  if (!file) return "off";
  try {
    return readFileSync(file, "utf8").trim();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "off";
    throw error;
  }
}
