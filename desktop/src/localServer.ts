import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { SERVER_EXIT_CODE_DATA_DIR_OWNED, type LocalServerState } from "../../lib/desktop.ts";
import { isRecord } from "../../lib/isRecord.ts";
import { createRotatingLogWriter } from "./rotatingLog.ts";
import {
  clearRecoveryRecord,
  reapOrphanedLocalServer,
  writeRecoveryRecord,
} from "./serverRecovery.ts";

export type ServerLayout = {
  root: string;
  entry: string;
  node: string;
  binDir: string | null;
};

type Options = {
  layout: ServerLayout;
  dataDir: string;
  logFile: string;
  recoveryFile?: string;
  port: number;
  version: string | null;
  compileCache: string | null;
  onChange: (state: LocalServerState) => void;
  onKeepAwake: (on: boolean) => void;
};

const READY_TIMEOUT_MS = 3 * 60_000;
const STOP_TIMEOUT_MS = 10_000;
const MAX_RESTART_DELAY_MS = 10_000;
const STARTUP_ATTEMPTS = 3;
const OUTPUT_TAIL_CHARS = 4_000;

const networkAddress = (port: number) => {
  const candidates = Object.values(os.networkInterfaces())
    .flat()
    .filter((entry) => entry && entry.family === "IPv4" && !entry.internal);
  const isPrivate = (ip: string) =>
    ip.startsWith("192.168.") || ip.startsWith("10.") || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
  const pick = candidates.find((entry) => entry && isPrivate(entry.address)) ?? candidates[0];
  return pick ? `http://${pick.address}:${port}` : null;
};

const waitUntilReady = (child: ChildProcess) =>
  new Promise<boolean>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(false);
      return;
    }
    const finish = (ready: boolean) => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      resolve(ready);
    };
    const onMessage = (message: unknown) => {
      if (isRecord(message) && message.type === "aurral:ready") finish(true);
    };
    const onExit = () => finish(false);
    const timer = setTimeout(() => finish(false), READY_TIMEOUT_MS);
    child.on("message", onMessage);
    child.once("exit", onExit);
  });

const DESKTOP_YTDLP_ASSETS: Record<string, string> = {
  "darwin-arm64": "yt-dlp_macos.zip",
  "darwin-x64": "yt-dlp_macos.zip",
  "linux-x64": "yt-dlp_linux",
  "linux-arm64": "yt-dlp_linux_aarch64",
  "win32-x64": "yt-dlp_win.zip",
};

export function createLocalServer(options: Options) {
  let state: LocalServerState = { status: "off" };
  let child: ChildProcess | null = null;
  let shareOnNetwork = false;
  let stopping: Promise<void> | null = null;
  let restartTimer: NodeJS.Timeout | null = null;
  let generation = 0;

  const setState = (next: LocalServerState) => {
    state = next;
    options.onChange(next);
  };

  const buildServerEnv = () => {
    const { layout } = options;
    const desktopYtdlpAsset = DESKTOP_YTDLP_ASSETS[`${process.platform}-${process.arch}`];
    const pathEnv = [layout.binDir, process.env.PATH].filter(Boolean).join(path.delimiter);
    return {
      ...process.env,
      PATH: pathEnv,
      PORT: String(options.port),
      AURRAL_MANAGED_SLSKD: "1",
      AURRAL_HOST: shareOnNetwork ? "0.0.0.0" : "127.0.0.1",
      AURRAL_DATA_DIR: options.dataDir,
      ELECTRON_RUN_AS_NODE: "1",
      ...(layout.binDir &&
        process.env.AURRAL_YTDLP_ASSET === undefined &&
        desktopYtdlpAsset && { AURRAL_YTDLP_ASSET: desktopYtdlpAsset }),
      ...(process.platform === "darwin" &&
        !process.env.PANGOCAIRO_BACKEND && { PANGOCAIRO_BACKEND: "fontconfig" }),
      ...(options.version && { APP_VERSION: options.version }),
      ...(options.compileCache && { NODE_COMPILE_CACHE: options.compileCache }),
    };
  };

  const isActiveLaunch = (gen: number, server: ChildProcess) =>
    gen === generation && child === server && !stopping;

  const recordServerPid = (pid: number | undefined) => {
    if (!options.recoveryFile || pid === undefined) return;
    writeRecoveryRecord(options.recoveryFile, {
      launcherPid: process.pid,
      serverPid: pid,
      port: options.port,
      dataDir: options.dataDir,
      startedAt: Date.now(),
    });
  };

  const clearServerPid = (pid: number | undefined) => {
    if (!options.recoveryFile || pid === undefined) return;
    clearRecoveryRecord(options.recoveryFile, pid);
  };

  const handleLaunchFailure = (
    attempt: number,
    gen: number,
    exitCode: number | null,
    tail: string,
  ) => {
    if (exitCode === SERVER_EXIT_CODE_DATA_DIR_OWNED || /already in use/i.test(tail)) {
      return setState({ status: "failed", reason: "portInUse", detail: tail.trim() });
    }
    if (attempt + 1 >= STARTUP_ATTEMPTS) {
      return setState({ status: "failed", reason: "crashed", detail: tail.trim() });
    }
    scheduleRestart(attempt + 1, gen);
  };

  const launch = async (attempt: number, gen: number): Promise<void> => {
    if (gen !== generation) return;
    if (attempt === 0 && options.recoveryFile) {
      await reapOrphanedLocalServer(options.recoveryFile);
      if (gen !== generation) return;
    }
    const { layout } = options;
    const log = createRotatingLogWriter(options.logFile);
    let tail = "";
    const capture = (chunk: Buffer) => {
      log.write(chunk);
      tail = (tail + chunk.toString()).slice(-OUTPUT_TAIL_CHARS);
    };
    const server = spawn(
      layout.node,
      ["--max-semi-space-size=4", "--optimize-for-size", layout.entry],
      {
        cwd: layout.root,
        env: buildServerEnv(),
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        windowsHide: true,
      },
    );
    child = server;
    recordServerPid(server.pid);
    server.stdout?.on("data", capture);
    server.stderr?.on("data", capture);
    server.once("close", () => log.end());
    server.on("message", (message) => {
      if (isRecord(message) && message.type === "aurral:keep-awake") {
        options.onKeepAwake(message.on === true);
      }
    });
    server.once("exit", () => options.onKeepAwake(false));

    const outcome = await Promise.race([
      waitUntilReady(server).then((ready) => ({ ready, exitCode: server.exitCode })),
      new Promise<{ ready: false; exitCode: number | null }>((resolve) => {
        server.once("exit", (code) => {
          clearServerPid(server.pid);
          resolve({ ready: false, exitCode: code });
        });
        server.on("error", (error) => {
          capture(Buffer.from(`${error.message}\n`));
          if (server.pid === undefined) resolve({ ready: false, exitCode: null });
        });
      }),
    ]);

    if (!isActiveLaunch(gen, server)) {
      if (server.exitCode === null && server.signalCode === null) server.kill();
      return;
    }

    if (outcome.ready) {
      setState({
        status: "running",
        networkAddress: shareOnNetwork ? networkAddress(options.port) : null,
      });
      server.once("exit", () => {
        clearServerPid(server.pid);
        if (gen !== generation || child !== server || stopping) return;
        child = null;
        setState({ status: "starting" });
        scheduleRestart(0, gen);
      });
      return;
    }

    server.kill();
    child = null;
    clearServerPid(server.pid);
    handleLaunchFailure(attempt, gen, outcome.exitCode, tail);
  };

  const scheduleRestart = (attempt: number, gen: number) => {
    const delay = Math.min(500 * 2 ** attempt, MAX_RESTART_DELAY_MS);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      void launch(attempt, gen);
    }, delay);
  };

  const stopProcess = () => {
    if (stopping) return stopping;
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = null;
    const server = child;
    child = null;
    if (!server || server.exitCode !== null || server.signalCode !== null) {
      setState({ status: "off" });
      return Promise.resolve();
    }
    const pending = (async () => {
      const exited = new Promise((resolve) => server.once("exit", resolve));
      if (server.connected) server.disconnect();
      else server.kill();
      const timeout = new Promise((resolve) => setTimeout(resolve, STOP_TIMEOUT_MS, "timeout"));
      if ((await Promise.race([exited, timeout])) === "timeout") {
        server.kill("SIGKILL");
        await exited;
      }
      if (options.recoveryFile && server.pid !== undefined) {
        clearRecoveryRecord(options.recoveryFile, server.pid);
      }
      stopping = null;
      setState({ status: "off" });
    })();
    stopping = pending;
    return pending;
  };

  const stop = () => {
    generation += 1;
    return stopProcess();
  };

  return {
    state: () => state,
    start: (share: boolean) => {
      if (state.status === "running" || state.status === "starting") return state;
      const gen = ++generation;
      shareOnNetwork = share;
      setState({ status: "starting" });
      void launch(0, gen);
      return state;
    },
    restart: async (share: boolean) => {
      const gen = ++generation;
      shareOnNetwork = share;
      await stopProcess();
      if (gen !== generation) return;
      setState({ status: "starting" });
      void launch(0, gen);
    },
    stop,
  };
}
