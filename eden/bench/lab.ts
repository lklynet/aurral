import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";
import * as v from "valibot";
import { json, local } from "../services/service.ts";
import { SLSKD_API_KEY } from "../services/slskd.ts";
import { paths, STATE_DIR, type Ports } from "../state.ts";
import { probeReport, sum, type Interval } from "./report.ts";

const BENCH = path.join(STATE_DIR, "bench");
const BASE = path.join(BENCH, "base");
export const PROBE = path.join(BENCH, "probe");

const same = (from: string, to: string) => {
  rmSync(to, { recursive: true, force: true });
  cpSync(from, to, { recursive: true, preserveTimestamps: true });
};

export const isLabSaved = () => existsSync(BASE);

// The first benchmark keeps a copy of the seeded lab. Every scenario starts from it.
export function resetLab() {
  if (!isLabSaved()) {
    mkdirSync(BENCH, { recursive: true });
    const database = new Database(paths.database);
    database.pragma("wal_checkpoint(TRUNCATE)");
    database.close();
    cpSync(paths.aurralData, path.join(BASE, "aurral"), {
      recursive: true,
      preserveTimestamps: true,
    });
    cpSync(paths.library, path.join(BASE, "library"), {
      recursive: true,
      preserveTimestamps: true,
    });
  }
  same(path.join(BASE, "aurral"), paths.aurralData);
  same(path.join(BASE, "library"), paths.library);
  rmSync(path.join(paths.downloads, "slskd", "complete"), { recursive: true, force: true });
  mkdirSync(path.join(paths.downloads, "slskd", "complete"), { recursive: true });
  rmSync(PROBE, { recursive: true, force: true });
  rmSync(`${paths.fault}.seen`, { recursive: true, force: true });
}

export const probes = () =>
  existsSync(PROBE)
    ? readdirSync(PROBE)
        .filter((file) => file.endsWith(".json"))
        .map((file) =>
          v.parse(probeReport, JSON.parse(readFileSync(path.join(PROBE, file), "utf8"))),
        )
    : [];
export const standinCpu = () =>
  existsSync(PROBE)
    ? sum(
        readdirSync(PROBE)
          .filter((file) => file.endsWith(".cpu"))
          .map((file) => Number(readFileSync(path.join(PROBE, file), "utf8"))),
      )
    : 0;

const TICK_MS = 1000 / Number(spawnSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).stdout);

// Aurral's processes and the children they have already collected, such as ffmpeg. The
// tools Aurral runs, such as yt-dlp, are also counted apart from Aurral's own processes.
export function usage(root: number) {
  const children = new Map<number, number[]>();
  const cpuMs = new Map<number, number>();
  const commandOf = (pid: number) => readProc(pid, "cmdline");
  const readProc = (pid: number, file: string) => {
    try {
      return readFileSync(`/proc/${pid}/${file}`, "utf8");
    } catch {
      return "";
    }
  };
  for (const pid of readdirSync("/proc").map(Number).filter(Number.isInteger)) {
    const fields = readProc(pid, "stat").split(") ").at(-1)?.split(" ") ?? [];
    const parent = Number(fields[1]);
    children.set(parent, [...(children.get(parent) ?? []), pid]);
    cpuMs.set(pid, sum(fields.slice(11, 15).map(Number)) * TICK_MS);
  }
  const total = { cpuMs: 0, memoryMb: 0, toolMemoryMb: 0 };
  const queue = [root];
  for (let pid = queue.pop(); pid !== undefined; pid = queue.pop()) {
    const command = commandOf(pid);
    const memoryMb = Number(/^VmRSS:\s+(\d+)/m.exec(readProc(pid, "status"))?.[1] ?? 0) / 1024;
    total.cpuMs += cpuMs.get(pid) ?? 0;
    total[command.includes("backend/") ? "memoryMb" : "toolMemoryMb"] += memoryMb;
    // A tool that is still starting looks like a second copy of the process that runs it.
    const started = (children.get(pid) ?? []).filter((child) => commandOf(child) !== command);
    queue.push(...started);
  }
  return total;
}

const slskdSearches = v.array(v.looseObject({ id: v.string(), isComplete: v.boolean() }));
const slskdTransfers = v.array(
  v.looseObject({
    directories: v.array(
      v.looseObject({ files: v.array(v.looseObject({ id: v.string(), state: v.string() })) }),
    ),
  }),
);

// slskd works on a search or a transfer long after it answers the request for it. This
// watches slskd from outside and records when it was busy with either.
export function watchSlskd(ports: Ports) {
  const busy = new Map<string, Interval>();
  const headers = { "x-api-key": SLSKD_API_KEY };
  const read = async (what: string) =>
    json(`${local(ports.slskd)}/api/v0/${what}`, { headers }).catch(() => []);
  const stop = new AbortController();
  const watching = (async () => {
    while (!stop.signal.aborted) {
      const asked = Date.now();
      const [searches, transfers] = await Promise.all([
        read("searches").then((found) => v.parse(slskdSearches, found)),
        read("transfers/downloads").then((found) => v.parse(slskdTransfers, found)),
      ]);
      const active = [
        ...searches.filter((search) => !search.isComplete),
        ...transfers
          .flatMap((user) => user.directories.flatMap((directory) => directory.files))
          .filter((file) => !file.state.includes("Completed")),
      ];
      for (const { id } of active) busy.set(id, [busy.get(id)?.[0] ?? asked, Date.now()]);
      await delay(50);
    }
  })();
  return async () => {
    stop.abort();
    await watching;
    return [...busy.values()];
  };
}

export const serverPid = () => {
  const { stdout } = spawnSync("pgrep", ["-P", String(process.pid), "-f", "backend/server.ts"], {
    encoding: "utf8",
  });
  return Number(stdout.trim().split("\n")[0]);
};
