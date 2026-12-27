import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import Database from "better-sqlite3";
import { AurralApi, aurralEnv, withAurral } from "../aurral.ts";
import { loadCatalogue } from "../catalogue/catalogue.ts";
import { planLibrary, planWorld, type PlannedTrack } from "../library/generate.ts";
import { devRunning, startCore } from "../processes.ts";
import { LOGIN, paths, REPO_ROOT, readPorts } from "../state.ts";
import {
  isLabSaved,
  PROBE,
  probes,
  resetLab,
  serverPid,
  standinCpu,
  usage,
  watchSlskd,
} from "./lab.ts";
import {
  busiest,
  covered,
  length,
  renderTable,
  sqlTotals,
  sum,
  within,
  type ScenarioResult,
} from "./report.ts";

// Measures what Aurral itself adds to a download. It runs the real server against Eden's
// stand-ins, starting every scenario from the same seeded Library, and separates the
// time spent waiting for a provider from everything Aurral controls.
//
//   pnpm eden up [--with slskd]
//   node eden/bench/downloads.ts [--only track,album] [--runs 3] [--sample 300] [--out file]
//     [--tree <checkout whose server to measure>]

const SETTLED = ["done", "failed", "blocked", "cancelled"];
const QUIET_MS = 3000;
// The probe writes what it has counted this often, with a little to spare.
const PROBE_LAG_MS = 600;
const STUCK_MS = 60_000;

const { values: options } = parseArgs({
  options: {
    only: { type: "string" },
    runs: { type: "string", default: "1" },
    sample: { type: "string", default: "300" },
    out: { type: "string" },
    tree: { type: "string", default: REPO_ROOT },
    statements: { type: "boolean", default: false },
  },
});

const savedPorts = readPorts();
if (!savedPorts || !existsSync(paths.done)) throw new Error("Run pnpm eden up first");
if (devRunning()) throw new Error("Stop pnpm eden dev before a benchmark");
const ports = savedPorts;
const hasSlskd = readFileSync(paths.done, "utf8").includes('"slskd"');

const catalogue = loadCatalogue();
const world = planWorld(catalogue).slice(0, -1);
const albumOf = (planned: PlannedTrack) => ({
  albumMbid: planned.album.id,
  albumName: planned.album.title,
  artistMbid: planned.album.artistid ?? "",
  artistName: catalogue.artists.get(planned.album.artistid ?? "")?.artistname ?? "",
});
const toRequest = (planned: PlannedTrack) => ({
  ...albumOf(planned),
  releaseMbid: planned.release.id,
  trackName: planned.track.trackname ?? "",
  trackMbid: planned.track.recordingid ?? "",
  durationMs: planned.durationMs,
  trackNumber: planned.track.trackposition ?? 1,
});

const twelve = world.filter(({ tracks }) => tracks.length === 12);
const spread = world.flatMap(({ tracks }) => tracks);
// Songs nothing offers, so every search for one comes back without a match.
const offered = new Set([
  ...world.map(({ id }) => id),
  ...planLibrary(catalogue).flatMap(([first]) => first?.album.id ?? []),
]);
const missing = [...catalogue.albums.values()]
  .filter(({ id }) => !offered.has(id))
  .flatMap((album) => {
    const release = album.releases?.find((entry) => entry.tracks?.length);
    return (release?.tracks ?? []).flatMap((track) =>
      release && track.recordingid ? [{ album, release, track, durationMs: 180_000 }] : [],
    );
  });

// One in ten jobs can never be found. The stand-in also breaks one download in ten the
// first time it is asked for, so those fail and then succeed when retried.
function queueOf(count: number) {
  const queue: PlannedTrack[] = [];
  const found = spread.values();
  const lost = missing.values();
  while (queue.length < count) {
    const wantsMissing = queue.length % 10 === 9;
    const next = (wantsMissing ? lost : found).next().value ?? lost.next().value;
    if (!next) throw new Error(`Eden's catalogue has only ${queue.length} songs to queue`);
    queue.push(next);
  }
  return queue;
}

type Scenario = {
  source: "ytdlp" | "slskd";
  flaky?: boolean;
  jobs: number;
  // How many of these downloads Aurral may have under way at once.
  slots: number;
  sample?: number;
  start: (api: AurralApi) => Promise<unknown>;
};

const requestAlbum = (index: number) => (api: AurralApi) => {
  const first = twelve[index]?.tracks[0];
  if (!first) throw new Error("Eden's world has no 12-track album to request");
  return api.post("/library/albums/request", albumOf(first));
};
const createPlaylist = (tracks: PlannedTrack[]) => (api: AurralApi) =>
  api.post("/playlists/static-playlists", { name: "Bench", tracks: tracks.map(toRequest) });
const requestTrack = (index: number) => (api: AurralApi) => {
  const track = twelve[index]?.tracks[3];
  if (!track) throw new Error("Eden's world has no song to request");
  return api.post("/library/downloads/track", toRequest(track));
};

const scenarios: Record<string, Scenario> = {
  track: { source: "ytdlp", jobs: 1, slots: 1, start: requestTrack(0) },
  album: { source: "ytdlp", jobs: 12, slots: 3, start: requestAlbum(1) },
  // Just after these come the songs discovery downloads while the lab settles.
  playlist: {
    source: "ytdlp",
    jobs: 450,
    slots: 3,
    start: createPlaylist(spread.slice(0, 450)),
  },
  queue: {
    source: "ytdlp",
    flaky: true,
    jobs: 5000,
    slots: 3,
    sample: Number(options.sample),
    start: createPlaylist(queueOf(5000)),
  },
  ...(hasSlskd && {
    "track (slskd)": { source: "slskd", jobs: 1, slots: 1, start: requestTrack(2) },
    "album (slskd)": { source: "slskd", jobs: 12, slots: 1, start: requestAlbum(3) },
  }),
};

// Song analysis works through the whole Library for hours, so it never counts.
async function quiet(database: Database.Database, limitMs = 120_000) {
  const busy = database.prepare(
    `SELECT 1 FROM jobs WHERE queue <> 'audio-analysis'
       AND (state = 'running' OR (state = 'pending' AND run_at <= ?)) LIMIT 1`,
  );
  let since = Date.now();
  const deadline = Date.now() + limitMs;
  while (Date.now() - since < QUIET_MS && Date.now() < deadline) {
    if (busy.get(Date.now())) since = Date.now();
    await delay(100);
  }
}

// The Docker image's memory settings. Without them freed memory stays with the download
// process, and starting yt-dlp or ffmpeg from a large process blocks it far longer.
const IMAGE_ENV = {
  LD_PRELOAD: "libjemalloc.so.2",
  MALLOC_CONF: "narenas:2,background_thread:true,dirty_decay_ms:1000,muzzy_decay_ms:0",
};
const IMAGE_NODE_ARGS = ["--max-semi-space-size=4", "--optimize-for-size"];

const serverOptions = { cwd: path.resolve(options.tree), execArgv: IMAGE_NODE_ARGS };

// A new Library still has recommendations and artwork to fetch, which would run beside
// every scenario, so that is done once before the lab is saved.
const settleLab = () =>
  withAurral(
    ports,
    { ...aurralEnv(ports), ...IMAGE_ENV },
    async () => {
      const database = new Database(paths.database, { readonly: true });
      await quiet(database, 15 * 60_000).finally(() => database.close());
    },
    serverOptions,
  );

async function measure(name: string, scenario: Scenario): Promise<ScenarioResult> {
  resetLab();
  writeFileSync(paths.fault, scenario.flaky ? "flaky" : "off");
  const env = {
    ...aurralEnv(ports),
    ...IMAGE_ENV,
    NODE_OPTIONS: `--import=${pathToFileURL(path.join(REPO_ROOT, "eden/bench/probe.ts")).href}`,
    EDEN_BENCH_PROBE: PROBE,
    AURRAL_WORKER_IDLE_STOP_MS: "0",
  };
  const run = async () => {
    const api = new AurralApi(ports);
    await api.login(LOGIN);
    await api.post("/settings", {
      integrations: {
        ytdlp: { enabled: scenario.source === "ytdlp" },
        ...(hasSlskd && { slskd: { enabled: scenario.source === "slskd" } }),
      },
    });
    const database = new Database(paths.database, { readonly: true });
    try {
      await quiet(database);
      return await observe(name, scenario, api, database);
    } finally {
      database.close();
    }
  };
  return withAurral(ports, env, run, serverOptions);
}

// Fails each job once at most: the first failure is retried by hand while the rest of
// the queue is still running, as someone watching it would.
function retrier(api: AurralApi, database: Database.Database, since: number) {
  const failed = database.prepare<[number], { id: string }>(
    "SELECT id FROM download_jobs WHERE created_at >= ? AND status = 'failed'",
  );
  const retried = new Set<string>();
  return {
    retried,
    async run() {
      for (const { id } of failed.all(since)) {
        if (retried.has(id)) continue;
        retried.add(id);
        await api.post(`/playlists/jobs/${id}/retry`);
      }
    },
  };
}

// Gives up on a run whose jobs have stopped changing.
function progressCheck(name: string) {
  let last = { at: Date.now(), seen: "" };
  return (seen: string) => {
    if (seen !== last.seen) last = { at: Date.now(), seen };
    if (Date.now() - last.at > STUCK_MS) throw new Error(`${name} stopped at ${seen}`);
  };
}

// Watches the run from outside until enough jobs have settled.
async function follow(
  name: string,
  scenario: Scenario,
  api: AurralApi,
  database: Database.Database,
  pid: number,
) {
  const counts = database.prepare<[number], { status: string; count: number }>(
    "SELECT status, COUNT(*) AS count FROM download_jobs WHERE created_at >= ? GROUP BY status",
  );
  const playable = database.prepare<[number], { found: number }>(
    `SELECT 1 AS found FROM download_jobs JOIN library_media_files ON path = final_path
     WHERE download_jobs.created_at >= ? AND status = 'done' LIMIT 1`,
  );
  const started = Date.now();
  await scenario.start(api);
  const retries = retrier(api, database, started);
  const run = {
    started,
    ended: 0,
    jobs: 0,
    retries: 0,
    settled: {} as Record<string, number>,
    firstPlayableMs: null as number | null,
    peakMemoryMb: 0,
    peakToolMemoryMb: 0,
  };
  let sampledAt = 0;
  const checkProgress = progressCheck(name);
  const sample = (now: number) => {
    if (now - sampledAt <= 200) return;
    sampledAt = now;
    const { memoryMb, toolMemoryMb } = usage(pid);
    run.peakMemoryMb = Math.max(run.peakMemoryMb, memoryMb);
    run.peakToolMemoryMb = Math.max(run.peakToolMemoryMb, toolMemoryMb);
  };
  while (run.ended === 0 || (run.firstPlayableMs === null && Date.now() - run.ended < 30_000)) {
    const now = Date.now();
    if (run.firstPlayableMs === null && playable.get(started)) run.firstPlayableMs = now - started;
    sample(now);
    if (run.ended === 0) {
      if (scenario.flaky) await retries.run();
      const statuses = counts.all(started).map(({ status, count }) => [status, count] as const);
      const settled = sum(statuses.flatMap(([status, n]) => (SETTLED.includes(status) ? n : [])));
      if (settled >= (scenario.sample ?? scenario.jobs)) {
        run.ended = Date.now();
        run.settled = Object.fromEntries(statuses);
        run.retries = retries.retried.size;
        run.jobs = settled + run.retries;
      }
      checkProgress(JSON.stringify(statuses));
    }
    await delay(scenario.jobs > 100 ? 50 : 10);
  }
  return run;
}

async function observe(
  name: string,
  scenario: Scenario,
  api: AurralApi,
  database: Database.Database,
): Promise<ScenarioResult> {
  const pid = serverPid();
  const before = { ...usage(pid), standins: standinCpu(), sql: sqlTotals(probes()) };
  const stopWatching = scenario.source === "slskd" ? watchSlskd(ports) : async () => [];
  const run = await follow(name, scenario, api, database, pid);
  const { started, ended, jobs } = run;
  const slskdBusy = await stopWatching();
  await delay(PROBE_LAG_MS);
  const after = { ...usage(pid), standins: standinCpu(), sql: sqlTotals(probes()) };
  const reports = probes();
  const provider = within(
    [...reports.flatMap((report) => report.provider), ...slskdBusy],
    started,
    ended,
  );
  const metadata = within(
    reports.flatMap((report) => report.metadata),
    started,
    ended,
  );
  const wallMs = ended - started;
  const providerMs =
    scenario.source === "slskd" ? covered(provider, started, ended) : length(provider);
  const waits = database
    .prepare<[number], { ms: number | null }>(
      `SELECT SUM(started_at - created_at) AS ms FROM jobs
       WHERE queue = 'download-pipeline' AND created_at >= ? AND started_at IS NOT NULL
         AND payload NOT LIKE '%"sweep"%'`,
    )
    .get(started);
  return {
    jobs,
    settled: run.settled,
    retries: run.retries,
    wallMs,
    overheadMsPerJob: (scenario.slots * wallMs - providerMs) / jobs,
    waitMsPerJob: (waits?.ms ?? 0) / jobs,
    firstPlayableMs: run.firstPlayableMs,
    jobsPerMinute: (jobs / wallMs) * 60_000,
    queriesPerJob: (after.sql.queries - before.sql.queries) / jobs,
    writesPerJob: (after.sql.writes - before.sql.writes) / jobs,
    sqlMsPerJob: (after.sql.ms - before.sql.ms) / jobs,
    cpuMsPerJob: (after.cpuMs - before.cpuMs - (after.standins - before.standins)) / jobs,
    peakMemoryMb: run.peakMemoryMb,
    peakToolMemoryMb: run.peakToolMemoryMb,
    providerMsPerJob: providerMs / jobs,
    providerCalls: provider.length,
    metadataCalls: metadata.length,
    busiestStatements: busiest(before.sql, after.sql, jobs),
  };
}

const only = options.only?.split(",");
const results: Record<string, ScenarioResult[]> = {};
await startCore(ports);
if (!isLabSaved()) await settleLab();
try {
  for (let run = 0; run < Number(options.runs); run += 1) {
    for (const [name, scenario] of Object.entries(scenarios)) {
      if (only && !only.includes(name)) continue;
      const result = await measure(name, scenario);
      (results[name] ??= []).push(result);
      console.error(name, JSON.stringify({ ...result, busiestStatements: undefined }));
      if (options.statements) console.error(result.busiestStatements);
      if (options.out) writeFileSync(options.out, JSON.stringify(results, null, 2));
    }
  }
} finally {
  rmSync(paths.fault, { force: true });
  resetLab();
}
console.log(renderTable(results));
