import { Hono, type Context } from "hono";
import * as v from "valibot";
import type { AppEnv } from "../../middleware/requestUser.ts";
import { validate } from "../../middleware/validate.ts";
import { BackupError } from "../../services/appBackup.ts";
import {
  connectRestoreStatus,
  restoreConnectBackup,
  startConnectRestore,
} from "../../services/connect/connectBackup.ts";
import { ConnectServiceError } from "../../services/connect/connectStore.ts";

export function connectFailure<E extends AppEnv>(c: Context<E>, error: unknown) {
  if (error instanceof ConnectServiceError) {
    return c.json({ error: error.code, message: error.message }, error.status);
  }
  if (error instanceof BackupError) {
    return c.json({ error: "backup_failed", message: error.message }, 400);
  }
  throw error;
}

export function restartAfterReply<E extends AppEnv>(c: Context<E>) {
  c.env.outgoing.once("finish", () => process.kill(process.pid, "SIGTERM"));
}

export const connectRestore = new Hono<AppEnv>()
  .post("/", async (c) => {
    try {
      return c.json(await startConnectRestore(), 200);
    } catch (error) {
      return connectFailure(c, error);
    }
  })
  .get("/", async (c) => {
    try {
      return c.json(await connectRestoreStatus(), 200);
    } catch (error) {
      return connectFailure(c, error);
    }
  })
  .post("/apply", validate("json", v.object({ id: v.pipe(v.string(), v.uuid()) })), async (c) => {
    try {
      await restoreConnectBackup(c.req.valid("json").id);
    } catch (error) {
      return connectFailure(c, error);
    }
    restartAfterReply(c);
    return c.json({ restarting: true }, 202);
  });
