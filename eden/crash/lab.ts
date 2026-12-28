import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { AurralApi, aurralEnv, childEnv } from "../aurral.ts";
import { responds } from "../processes.ts";
import { local, until } from "../services/service.ts";
import { freePort, LOGIN, paths, REPO_ROOT, STATE_DIR, type Ports } from "../state.ts";

// A second Aurral with its own empty Library, sharing Eden's stand-ins. The journeys
// kill it at a chosen point and start it again, which the shared one could not survive.
export async function crashLab(edenPorts: Ports) {
  const ports = { ...edenPorts, aurralApi: await freePort(), aurralWeb: await freePort() };
  mkdirSync(paths.downloads, { recursive: true });
  const root = mkdtempSync(path.join(STATE_DIR, "crash-"));
  const files = {
    data: path.join(root, "data"),
    library: path.join(root, "library"),
    database: path.join(root, "data", "aurral.db"),
    plan: path.join(root, "plan"),
    log: path.join(root, "points"),
    downloads: path.join(root, "downloads"),
  };
  for (const folder of [files.data, files.library]) mkdirSync(folder);
  const env = {
    ...aurralEnv(ports),
    AURRAL_DATA_DIR: files.data,
    AURRAL_DB_PATH: files.database,
    LIBRARY_FOLDER: files.library,
    AURRAL_WORKER_IDLE_STOP_MS: "0",
    EDEN_CRASH_PLAN: files.plan,
    EDEN_CRASH_LOG: files.log,
    EDEN_YTDLP_LOG: files.downloads,
    NODE_OPTIONS: `--import=${pathToFileURL(path.join(REPO_ROOT, "eden/crash/kill.ts")).href}`,
    PORT: String(ports.aurralApi),
  };
  const api = new AurralApi(ports);
  let server: ReturnType<typeof spawn> | null = null;

  const start = async () => {
    // Its own process group, so one signal ends the server and every worker at once.
    server = spawn(process.execPath, ["backend/server.ts"], {
      cwd: REPO_ROOT,
      env: childEnv(env),
      stdio: ["ignore", "ignore", "ignore"],
      detached: true,
    });
    await until("Aurral to start", () => responds(`${local(ports.aurralApi)}/api/health/live`));
  };
  const stop = async (signal: "SIGTERM" | "SIGKILL" = "SIGTERM") => {
    const running = server;
    if (!running?.pid || running.exitCode !== null || running.signalCode) return;
    const exited = once(running, "exit");
    process.kill(-running.pid, signal);
    await exited;
  };

  const rows = (sql: string, ...values: (string | number)[]) => {
    const database = new Database(files.database, { readonly: true });
    try {
      return database.prepare<(string | number)[], Record<string, unknown>>(sql).all(...values);
    } finally {
      database.close();
    }
  };
  const points = () =>
    existsSync(files.log) ? readFileSync(files.log, "utf8").trimEnd().split("\n") : [];

  const idle = () =>
    rows(
      "SELECT 1 FROM jobs WHERE state = 'running' OR (state = 'pending' AND run_at <= ?)",
      Date.now(),
    ).length === 0;

  // The songs Aurral keeps and any it left half done, its slskd downloads included.
  const keptFiles = () =>
    [root, paths.downloads]
      .flatMap((folder) => readdirSync(folder, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile() && /\.(?:flac|mp3|part|tmp)$/u.test(entry.name))
      .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
      .filter((file) => !file.startsWith("data/library-artwork/"))
      .sort();

  const close = async () => {
    await stop("SIGKILL");
    await delay(50);
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  };

  try {
    await start();
    await api.post("/onboarding/complete", {
      authUser: LOGIN.username,
      authPassword: LOGIN.password,
      downloadFolderPath: files.library,
    });
    await api.login(LOGIN);
  } catch (error) {
    await close();
    throw error;
  }

  return {
    api,
    rows,
    // Runs a task that Aurral dies in the middle of, then brings Aurral back. Returns what
    // the point was and what was on disk, or null when the task finished before reaching it.
    async crashAt(point: number, task: () => Promise<unknown>, settled: () => boolean) {
      rmSync(files.log, { force: true });
      writeFileSync(files.plan, String(point));
      const running = server;
      const dead = () => !running || running.exitCode !== null || running.signalCode !== null;
      const accepted = await task().then(
        () => true,
        async (error: unknown) => {
          // The request fails a moment before Aurral's exit is seen.
          await until("Aurral to die", async () => dead(), 2000).catch(() => {
            throw error;
          });
          return false;
        },
      );
      await until("the download to end", async () => dead() || (settled() && idle()));
      rmSync(files.plan, { force: true });
      // A point reached just now has killed Aurral, even if its exit isn't seen yet.
      await responds(`${local(ports.aurralApi)}/api/health/live`);
      const reached = points();
      if (reached.length < point) return null;
      await until("Aurral to die", async () => dead());
      const left = keptFiles();
      await start();
      // Nobody got an answer, so they ask again.
      if (!accepted) await task();
      await until("the download to recover", async () => settled() && idle());
      return { reached: reached[point - 1] ?? "unknown", left };
    },
    fetched: () =>
      existsSync(files.downloads)
        ? readFileSync(files.downloads, "utf8").split("\n").filter(Boolean)
        : [],
    keptFiles,
    root,
    close,
  };
}
