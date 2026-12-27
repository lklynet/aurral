import childProcess, { ChildProcess } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { ClientRequest } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import Database from "better-sqlite3";
import type { ProbeReport } from "./report.ts";

// Loaded into every process Aurral starts during a benchmark. It counts the SQL each
// one runs and times what it waits for outside Aurral, then writes both to a file the
// benchmark reads. Aurral itself knows nothing about it, so any commit can be measured.

const folder = process.env.EDEN_BENCH_PROBE ?? "";
const metadata = process.env.METADATA_BASE_URL ?? "";
const FLUSH_MS = 250;

if (folder && /ytdlp\.ts$/u.test(process.argv[1] ?? "")) {
  mkdirSync(folder, { recursive: true });
  process.on("exit", () => {
    const { user, system } = process.cpuUsage();
    writeFileSync(path.join(folder, `standin-${process.pid}.cpu`), String((user + system) / 1000));
  });
} else if (folder) {
  start();
}

function start() {
  const report: ProbeReport = {
    queries: 0,
    writes: 0,
    statements: {},
    provider: [],
    metadata: [],
  };
  let changed = true;

  const memory = new Database(":memory:");
  const prototype = Reflect.getPrototypeOf(memory.prepare("SELECT 1"));
  if (!prototype) throw new Error("better-sqlite3 statements have no prototype to wrap");
  for (const method of ["run", "get", "all", "iterate"]) {
    const original: unknown = Reflect.get(prototype, method);
    if (typeof original !== "function") throw new Error(`Statement.${method} is missing`);
    Reflect.set(
      prototype,
      method,
      function (this: Database.Statement<unknown[], unknown>, ...args: unknown[]) {
        const started = performance.now();
        const result: unknown = Reflect.apply(original, this, args);
        const entry = (report.statements[this.source] ??= { count: 0, ms: 0 });
        entry.count += 1;
        entry.ms += performance.now() - started;
        report.queries += 1;
        if (!this.readonly) report.writes += 1;
        changed = true;
        return result;
      },
    );
  }

  const spawn = childProcess.spawn;
  Reflect.set(childProcess, "spawn", (...args: unknown[]) => {
    const child: unknown = Reflect.apply(spawn, childProcess, args);
    if (child instanceof ChildProcess && /yt-dlp$/u.test(String(args[0]))) {
      const started = Date.now();
      child.once("exit", () => {
        report.provider.push([started, Date.now()]);
        changed = true;
      });
    }
    return child;
  });
  syncBuiltinESMExports();

  // Aurral asks Eden's metadata server directly. Everything else goes through Eden's
  // proxy and stands for the internet. slskd answers a search or a download long after
  // the request, so the benchmark watches slskd itself instead of these requests.
  const intervals = (origin: string) => {
    if (metadata && origin.startsWith(metadata)) return report.metadata;
    return /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::|$)/u.test(origin) ? null : report.provider;
  };
  const open = new WeakMap<object, number>();
  const requestOf = (message: unknown): object => {
    const request: unknown = Reflect.get(Object(message), "request");
    return typeof request === "object" && request ? request : {};
  };
  const begin = (message: unknown) => open.set(requestOf(message), Date.now());
  const finish = (origin: (request: object) => string) => (message: unknown) => {
    const request = requestOf(message);
    const started = open.get(request);
    if (started === undefined) return;
    open.delete(request);
    intervals(origin(request))?.push([started, Date.now()]);
    changed = true;
  };
  const undici = finish((request) => String(Reflect.get(request, "origin")));
  const node = finish((request) =>
    request instanceof ClientRequest
      ? `${request.protocol}//${String(request.getHeader("host"))}`
      : "",
  );
  subscribe("undici:request:create", begin);
  subscribe("undici:request:trailers", undici);
  subscribe("undici:request:error", undici);
  subscribe("http.client.request.start", begin);
  subscribe("http.client.response.finish", node);
  subscribe("http.client.request.error", node);

  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `probe-${process.pid}.json`);
  const flush = () => {
    if (!changed) return;
    changed = false;
    writeFileSync(`${file}.tmp`, JSON.stringify(report));
    renameSync(`${file}.tmp`, file);
  };
  setInterval(flush, FLUSH_MS).unref();
  process.on("exit", flush);
}
