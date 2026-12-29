import { randomBytes } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { createZstdCompress, createZstdDecompress } from "node:zlib";
import * as v from "valibot";
import { asAppError } from "../../../lib/errors.ts";
import { dbOps } from "../../db/helpers/index.ts";
import { createBackup, stageRestore } from "../appBackup.ts";
import { authorized, hubLinksEnabled, linkedLink, refusalOf } from "../hubLink.ts";
import { enqueueSystemTask } from "../jobs/systemTasks.ts";
import { logger } from "../logger.ts";
import { getShareInstance, SHARE_ORIGIN } from "../shareLinks/store.ts";
import { zipStream } from "../zip.ts";
import { ConnectServiceError, getConnectConfig } from "./connectStore.ts";

const SETTINGS_KEY = "connectBackup";
const HOUR = 60 * 60 * 1000;
const REQUEST_MS = 30_000;
// One 8 MB piece on a slow home upload.
const PART_MS = 10 * 60 * 1000;
const DOWNLOAD_MS = 2 * HOUR;

const configSchema = v.object({
  userId: v.nullable(v.number()),
  enabledAt: v.optional(v.number(), 0),
  lastAt: v.nullable(v.number()),
  lastSize: v.nullable(v.number()),
  error: v.nullable(v.string()),
  restoredAt: v.optional(v.nullable(v.number()), null),
});
type BackupConfig = v.InferOutput<typeof configSchema>;
const OFF: BackupConfig = {
  userId: null,
  enabledAt: 0,
  lastAt: null,
  lastSize: null,
  error: null,
  restoredAt: null,
};

const startedSchema = v.object({ id: v.string(), partBytes: v.pipe(v.number(), v.minValue(1)) });
const partSchema = v.object({ etag: v.string() });
const finishedSchema = v.object({ size: v.number() });

const readConfig = () => dbOps.getJSONSetting(SETTINGS_KEY, configSchema) ?? OFF;
const writeConfig = (config: BackupConfig) => dbOps.setJSONSetting(SETTINGS_KEY, config);

const REFUSALS: Record<string, string> = {
  subscription_required: "Your Connect plan has ended.",
  connect_not_enabled: "Connect is on under a different Aurral account.",
  backup_storage_full: "Your backups are taking up too much space.",
  link_revoked: "Link your Aurral account again.",
};

const unreachable = () =>
  new ConnectServiceError(502, "hub_unreachable", "Couldn't reach aurral.org. Try again.");

async function hubFetch(url: string, init: RequestInit, timeoutMs = REQUEST_MS) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) }).catch(
    () => null,
  );
  if (!response) throw unreachable();
  if (response.ok) return response;
  const code = (await refusalOf(response)) ?? "";
  const message = REFUSALS[code];
  if (message) throw new ConnectServiceError(403, code, message);
  throw unreachable();
}

async function hubJson<Schema extends v.GenericSchema>(
  schema: Schema,
  url: string,
  init: RequestInit,
  timeoutMs?: number,
) {
  const response = await hubFetch(url, init, timeoutMs);
  const parsed = v.safeParse(schema, await response.json().catch(() => null));
  if (!parsed.success) throw unreachable();
  return parsed.output;
}

export function connectBackupStatus() {
  const { userId, lastAt, lastSize, error, restoredAt } = readConfig();
  return {
    available: hubLinksEnabled() && getConnectConfig().enabled,
    enabled: userId !== null,
    lastAt,
    lastSize,
    error,
    restoredAt,
  };
}

async function* pieces(source: AsyncIterable<Buffer>, size: number) {
  let chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of source) {
    let rest = chunk;
    while (length + rest.length >= size) {
      const used = size - length;
      yield Buffer.concat([...chunks, rest.subarray(0, used)]);
      rest = rest.subarray(used);
      chunks = [];
      length = 0;
    }
    if (rest.length > 0) {
      chunks.push(rest);
      length += rest.length;
    }
  }
  if (length > 0) yield Buffer.concat(chunks);
}

async function upload(userId: number, stillWanted: () => boolean) {
  const link = linkedLink(userId);
  if (!link) throw new ConnectServiceError(403, "link_required", "Link your Aurral account again.");
  const { id: instanceId, secret } = getShareInstance();
  const backups = `${link.origin}/v1/backups`;
  const started = await hubJson(
    startedSchema,
    backups,
    authorized(link, "POST", { instanceId, secret }),
  );

  const { plan, release } = await createBackup("connect");
  const compressed = createZstdCompress();
  const zipping = pipeline(zipStream(plan), compressed);
  // Awaited below. A failure also ends the loop that reads the compressed stream.
  zipping.catch(() => {});
  try {
    const etags: string[] = [];
    for await (const body of pieces(compressed, started.partBytes)) {
      const { etag } = await hubJson(
        partSchema,
        `${backups}/${started.id}/parts/${etags.length + 1}`,
        {
          method: "PUT",
          headers: { Authorization: `Bearer ${link.token}` },
          body: new Uint8Array(body),
        },
        PART_MS,
      );
      etags.push(etag);
    }
    await zipping;
    // Unfinished uploads aren't kept, so a run that outlives "turn off" leaves nothing behind.
    if (!stillWanted()) return null;
    return await hubJson(
      finishedSchema,
      `${backups}/${started.id}/finish`,
      authorized(link, "POST", { etags }),
      PART_MS,
    );
  } finally {
    compressed.destroy();
    await zipping.catch(() => {});
    await release();
  }
}

export function isBackupDue(since: number, now = new Date()) {
  const age = now.getTime() - since;
  const night = now.getHours() >= 2 && now.getHours() < 6;
  // A computer that sleeps at night still gets a backup once it's awake.
  return age > 30 * HOUR || (night && age > 12 * HOUR);
}

const RETRY_NOTE = "Aurral tries again every hour.";

function failureMessage(error: unknown) {
  if (error instanceof ConnectServiceError && error.code !== "hub_unreachable")
    return error.message;
  if (error instanceof ConnectServiceError) return `Couldn't reach aurral.org. ${RETRY_NOTE}`;
  return `The backup couldn't be saved. ${RETRY_NOTE}`;
}

let running: Promise<void> | null = null;

export async function runConnectBackup() {
  while (running) await running;
  const { userId, enabledAt, lastAt, restoredAt } = readConfig();
  if (userId === null || !connectBackupStatus().available) return;
  if (!isBackupDue(Math.max(lastAt ?? 0, restoredAt ?? 0))) return;
  running = saveBackup(userId, enabledAt).finally(() => {
    running = null;
  });
  await running;
}

async function saveBackup(userId: number, enabledAt: number) {
  const stillWanted = () => {
    const current = readConfig();
    return current.userId === userId && current.enabledAt === enabledAt;
  };
  try {
    const saved = await upload(userId, stillWanted);
    if (saved && stillWanted())
      writeConfig({ ...OFF, userId, enabledAt, lastAt: Date.now(), lastSize: saved.size });
  } catch (error) {
    logger.warn("connect", "Nightly backup failed:", { message: asAppError(error)?.message });
    if (stillWanted()) writeConfig({ ...readConfig(), error: failureMessage(error) });
  }
}

export function enableConnectBackup(userId: number) {
  if (!connectBackupStatus().available) {
    throw new ConnectServiceError(403, "connect_not_enabled", "Turn on Aurral Connect first.");
  }
  if (!linkedLink(userId)) {
    throw new ConnectServiceError(403, "link_required", "Link your Aurral account first.");
  }
  writeConfig({ ...OFF, userId, enabledAt: Date.now() });
  enqueueSystemTask({ kind: "connect-backup" }, { dedupeKey: "connect-backup" });
  return connectBackupStatus();
}

let turningOff: Promise<void> | null = null;

export async function disableConnectBackup() {
  turningOff ??= deleteBackups().finally(() => {
    turningOff = null;
  });
  await turningOff;
  return connectBackupStatus();
}

async function deleteBackups() {
  const previous = readConfig();
  const link = previous.userId === null ? null : linkedLink(previous.userId);
  // Off comes first, so a run in progress can't finish a backup after the others are deleted.
  writeConfig(OFF);
  try {
    // An unlinked account can still delete its backups on aurral.org.
    if (link) await hubFetch(`${link.origin}/v1/backups`, authorized(link, "DELETE"));
  } catch (error) {
    if (readConfig().userId === null) writeConfig(previous);
    throw error;
  }
}

const restoreStartedSchema = v.object({ userCode: v.string(), expiresAt: v.number() });
const restoreStatusSchema = v.variant("status", [
  v.object({ status: v.literal("pending") }),
  v.object({
    status: v.literal("ready"),
    backups: v.array(
      v.object({
        id: v.string(),
        serverName: v.string(),
        size: v.number(),
        createdAt: v.number(),
      }),
    ),
  }),
]);

let restore: { token: string; code: string } | null = null;

export async function startConnectRestore() {
  const { id: instanceId, secret } = getShareInstance();
  const token = randomBytes(32).toString("base64url");
  const { userCode } = await hubJson(restoreStartedSchema, `${SHARE_ORIGIN}/v1/restores`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      instanceId,
      secret,
      token,
      serverName: getConnectConfig().name || "this server",
    }),
  });
  restore = { token, code: userCode };
  return { code: userCode, url: `${SHARE_ORIGIN}/link/restore?code=${userCode}` };
}

async function* readAll(body: ReadableStream<Uint8Array>) {
  yield* body;
}

const restoreExpired = () =>
  new ConnectServiceError(404, "restore_expired", "That request expired. Start again.");

export async function connectRestoreStatus() {
  if (!restore) throw restoreExpired();
  const response = await fetch(`${SHARE_ORIGIN}/v1/restores`, {
    headers: { Authorization: `Bearer ${restore.token}` },
    signal: AbortSignal.timeout(REQUEST_MS),
  }).catch(() => null);
  if (response?.status === 401) {
    restore = null;
    throw restoreExpired();
  }
  const parsed = v.safeParse(restoreStatusSchema, await response?.json().catch(() => null));
  if (!response?.ok || !parsed.success) throw unreachable();
  return parsed.output;
}

export async function restoreConnectBackup(id: string) {
  if (!restore) throw restoreExpired();
  const response = await hubFetch(
    `${SHARE_ORIGIN}/v1/restores/backups/${encodeURIComponent(id)}`,
    { headers: { Authorization: `Bearer ${restore.token}` } },
    DOWNLOAD_MS,
  );
  if (!response.body) throw unreachable();
  const unpacked = createZstdDecompress();
  // stageRestore reads the unpacked stream, which fails when the download does.
  pipeline(readAll(response.body), unpacked).catch(() => {});
  await stageRestore(unpacked);
  restore = null;
}
