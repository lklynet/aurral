import childProcess, { ChildProcess } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import Database from "better-sqlite3";

// Loaded into Aurral's download process by the crash journeys. Every change that would
// survive a crash (a committed write, a file change, a finished yt-dlp run) is a point.
// Reaching the point named in the plan kills Aurral the way a power cut would.

const plan = process.env.EDEN_CRASH_PLAN ?? "";
const log = process.env.EDEN_CRASH_LOG ?? "";
const FILE_CHANGES = ["rename", "link", "unlink", "rm", "copyFile", "writeFile"] as const;
// These run on their own schedule, so they would move every later point.
const NOISE = /\bjob_schedules\b|SET lease_until/u;

if (plan && process.env.AURRAL_BACKGROUND_WORKER_GROUP === "worker") watch();

function wanted() {
  try {
    return Number(readFileSync(plan, "utf8"));
  } catch {
    return 0;
  }
}

function reach(what: string) {
  const target = wanted();
  if (!target) return;
  appendFileSync(log, `${what.replaceAll(/\s+/gu, " ").trim().slice(0, 90)}\n`);
  if (readFileSync(log, "utf8").split("\n").length - 1 === target) process.kill(0, "SIGKILL");
}

function watch() {
  const memory = new Database(":memory:");
  const prototype = Reflect.getPrototypeOf(memory.prepare("SELECT 1"));
  if (!prototype) throw new Error("better-sqlite3 statements have no prototype to wrap");
  let written = "";
  for (const method of ["run", "get", "all"]) {
    const original: unknown = Reflect.get(prototype, method);
    if (typeof original !== "function") throw new Error(`Statement.${method} is missing`);
    Reflect.set(
      prototype,
      method,
      function (this: Database.Statement<unknown[], unknown>, ...args: unknown[]) {
        const result: unknown = Reflect.apply(original, this, args);
        const { source } = this;
        if (!this.readonly && !NOISE.test(source)) written = source;
        if (written && !this.database.inTransaction) {
          const reached = written;
          written = "";
          reach(reached);
        }
        return result;
      },
    );
  }

  for (const change of FILE_CHANGES) {
    const original: unknown = Reflect.get(fs, change);
    if (typeof original !== "function") throw new Error(`fs.${change} is missing`);
    Reflect.set(fs, change, async (...args: unknown[]) => {
      const result: unknown = await Reflect.apply(original, fs, args);
      reach(`${change} ${String(args[0]).split("/").slice(-2).join("/")}`);
      return result;
    });
  }

  const { spawn } = childProcess;
  Reflect.set(childProcess, "spawn", (...args: unknown[]) => {
    const child: unknown = Reflect.apply(spawn, childProcess, args);
    if (child instanceof ChildProcess && /yt-dlp$/u.test(String(args[0])))
      child.once("exit", () => reach("yt-dlp finished"));
    return child;
  });
  syncBuiltinESMExports();
}
