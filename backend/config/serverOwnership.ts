import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { asAppError } from "../../lib/errors.ts";

export const SERVER_OWNER_LOCK_FILE = "server-owner.sqlite";

export class ServerAlreadyRunningError extends Error {
  readonly dataDir: string;

  constructor(dataDir: string) {
    super(
      `Another Aurral server already owns ${dataDir}. Stop that server or use a separate data directory, then retry.`,
    );
    this.name = "ServerAlreadyRunningError";
    this.dataDir = dataDir;
  }
}

export type ServerOwnershipHandle = {
  readonly lockFile: string;
  readonly release: () => void;
};

const isSqliteBusy = (error: unknown) =>
  String(asAppError(error)?.code ?? "").startsWith("SQLITE_BUSY");

export function acquireServerOwnership(
  dataDir: string,
  options: { pid?: number; port?: number } = {},
): ServerOwnershipHandle {
  fs.mkdirSync(dataDir, { recursive: true });
  const lockFile = path.join(dataDir, SERVER_OWNER_LOCK_FILE);
  const db = new Database(lockFile, { timeout: 0 });
  let released = false;

  try {
    db.pragma("busy_timeout = 0");
    db.pragma("journal_mode = DELETE");
    db.pragma("locking_mode = EXCLUSIVE");
    db.exec("BEGIN EXCLUSIVE");
    db.exec(
      "CREATE TABLE IF NOT EXISTS server_owner (id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER NOT NULL, port INTEGER, started_at INTEGER NOT NULL)",
    );
    db.prepare(
      "INSERT OR REPLACE INTO server_owner (id, pid, port, started_at) VALUES (1, ?, ?, ?)",
    ).run(options.pid ?? process.pid, options.port ?? null, Date.now());
  } catch (error) {
    try {
      db.close();
    } catch {}
    if (isSqliteBusy(error)) {
      throw new ServerAlreadyRunningError(dataDir);
    }
    throw error;
  }

  return {
    lockFile,
    release: () => {
      if (released) return;
      released = true;
      try {
        if (db.inTransaction) db.exec("ROLLBACK");
      } catch {}
      try {
        db.close();
      } catch {}
    },
  };
}
