import type { InferResponseType } from "hono/client";
import type { backupClient } from "../../../utils/api/clients/backup.ts";
import { formatBackupDate } from "../../../utils/backupDate.ts";
import { formatBytes } from "./formatBytes.ts";

export type ConnectBackup = InferResponseType<typeof backupClient.connect.$get, 200>;

export function nightlyBackupHelp(backup: ConnectBackup) {
  const { available, enabled, lastAt, lastSize, error, restoredAt } = backup;
  if (!enabled) {
    return "Aurral Connect saves an encrypted copy every night. Music files are not included.";
  }
  const last = lastAt ? `Last backup: ${formatBackupDate(lastAt)}` : null;
  if (!available)
    return ["Paused while Connect is off.", last && `${last}.`].filter(Boolean).join(" ");
  if (error) return `${error} ${last ? `${last}.` : "Nothing is backed up yet."}`;
  if (!last) return restoredAt ? "The next backup runs tonight." : "Making the first backup.";
  return `${last} (${formatBytes(lastSize ?? 0)}). Keeps 7 nights and 4 weekly copies.`;
}
