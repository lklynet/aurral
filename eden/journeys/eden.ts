import { beforeEach } from "vite-plus/test";
import { existsSync, readFileSync } from "node:fs";
import Database from "better-sqlite3";
import * as v from "valibot";
import { AurralApi } from "../aurral.ts";
import { LOSSY_LABEL, readWorldManifest } from "../library/generate.ts";
import type { ServiceName } from "../services/index.ts";
import { devRunning } from "../processes.ts";
import { LOGIN, paths, readPorts, runId } from "../state.ts";

// What every journey shares: the running Eden's addresses, which services it has,
// an admin session, and the releases its world offers.

export { json as getJson, until } from "../services/service.ts";

const savedPorts = readPorts();
if (!savedPorts || (!runId && !devRunning())) throw new Error("Start Eden before running journeys");
export const ports = savedPorts;

const ready = new Set(
  existsSync(paths.done)
    ? v.parse(v.array(v.string()), JSON.parse(readFileSync(paths.done, "utf8")))
    : [],
);
export const has = (...services: ServiceName[]) => services.every((name) => ready.has(name));

export const api = new AurralApi(ports);
await api.login(LOGIN);

const world = readWorldManifest(paths.world);

// Short albums keep a download journey quick. Each journey takes its own.
const short = world.filter((release) => release.files.length >= 8 && release.files.length <= 12);
export function worldRelease(index: number) {
  const release = short[index];
  if (!release) throw new Error(`The world has no short release ${index}`);
  return release;
}

export function worldAlbum(title: string) {
  const release = world.find(({ album }) => album === title);
  if (!release) throw new Error(`The world has no album titled ${title}`);
  return release;
}

export function lossyRelease() {
  const release = world.find(({ name }) => name.endsWith(LOSSY_LABEL));
  if (!release) throw new Error("The world has no release labelled MP3");
  return release;
}

// Journeys read Aurral's database to see what it recorded. They never write to it.
export function aurralRows(sql: string, ...params: (string | number)[]) {
  const database = new Database(paths.database, { readonly: true });
  try {
    return database.prepare<(string | number)[], Record<string, unknown>>(sql).all(...params);
  } finally {
    database.close();
  }
}

beforeEach(({ onTestFailed }) => {
  const started = Date.now();
  onTestFailed(() => {
    const downloads = aurralRows(
      "SELECT id, track_name, status, download_source, error FROM download_jobs WHERE created_at >= ? ORDER BY created_at DESC LIMIT 15",
      started,
    );
    const jobs = aurralRows(
      "SELECT id, queue, kind, state, attempts, last_error FROM jobs WHERE state IN ('running', 'failed') OR (created_at >= ? AND last_error IS NOT NULL) ORDER BY id DESC LIMIT 10",
      started,
    );
    if (downloads.length) console.error("Downloads in this journey", downloads);
    if (jobs.length) console.error("Active or failed jobs", jobs);
  });
});
