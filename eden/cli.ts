import {
  coreReady,
  devRunning,
  devScript,
  responds,
  startCore,
  stopCore,
  stopProcess,
} from "./processes.ts";
import { compose } from "./compose.ts";
import { faults, readFault } from "./fault.ts";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import * as v from "valibot";
import {
  AurralApi,
  aurralEnv,
  childEnv,
  withAurral,
  writeAurralEnv,
  writeAuthority,
} from "./aurral.ts";
import { loadCatalogue } from "./catalogue/catalogue.ts";
import { notCovered } from "./coverage.ts";
import { findMusic, generateLibrary, generateWorld } from "./library/generate.ts";
import { seedAurral } from "./seed.ts";
import { isOwnKey } from "../lib/ownKey.ts";
import { isService, serviceNames, services, withNeeds } from "./services/index.ts";
import { local, type Service } from "./services/service.ts";
import {
  freePort,
  LISTENER,
  LOGIN,
  paths,
  REPO_ROOT,
  readPorts,
  resolvePorts,
  runId,
  STATE_DIR,
  type Ports,
} from "./state.ts";

const AURRAL = "aurral";
const WORLD = "world";
// Made before Compose starts, so Docker does not create them as root.
const DOWNLOAD_FOLDERS = ["nzbget", "sabnzbd", "qbittorrent", "slskd/complete", "slskd/incomplete"];

const readNames = (file: string) =>
  existsSync(file) ? v.parse(v.array(v.string()), JSON.parse(readFileSync(file, "utf8"))) : [];

const readDone = () => readNames(paths.done);

function markDone(name: string) {
  writeFileSync(paths.done, JSON.stringify([...new Set([...readDone(), name])]) + "\n");
}

function containers(names = readNames(paths.selected)) {
  const selected = [
    ...new Set(names.filter(isService).flatMap((name) => services[name].containers)),
  ];
  return selected.length ? [...selected, "ports"] : [];
}

async function unavailable(ports: Ports, selected: string[]) {
  const expected = containers(selected);
  let missing: string[] = [];
  if (expected.length) {
    try {
      const running = compose(
        ports,
        expected,
        ["ps", "--services", "--status", "running"],
        true,
      ).split("\n");
      missing = expected.filter((name) => !running.includes(name));
    } catch {
      missing = expected;
    }
  }
  if (selected.includes("hub") && !(await responds(`${local(ports.hub)}/v1/health`)))
    missing.push("hub");
  return missing;
}

async function summary() {
  const ports = readPorts();
  if (!ports) return console.log("This checkout has no Eden.");
  const core = await coreReady(ports);
  const dev =
    devRunning() &&
    (await responds(`${local(ports.aurralApi)}/api/health/live`)) &&
    (await responds(local(ports.aurralWeb)));
  const done = readDone();
  const selected = readNames(paths.selected);
  const ready = core && done.includes(AURRAL) && selected.every((name) => done.includes(name));
  const missing = await unavailable(ports, selected);
  const fault = readFault(paths.fault);
  const lines = done.filter(isService).map((name) => {
    const service: Service = services[name];
    return `  ${name.padEnd(12)}${service.about(ports)}`;
  });
  console.log(`
Eden for ${REPO_ROOT}
  Lab         ${ready ? "seeded" : "incomplete or stopped"}${missing.length ? " (unavailable: " + missing.join(", ") + ")" : ""}
  Fault       ${fault}
  App         ${dev ? local(ports.aurralWeb) : "stopped, start with pnpm eden dev"} (API ${ports.aurralApi})
  Admin       ${LOGIN.username} / ${LOGIN.password}
  User        ${LISTENER.username} / ${LISTENER.password}
  Metadata    http://127.0.0.1:${ports.metadata}
  Outside     http://127.0.0.1:${ports.outside}/requests lists what Aurral asked the internet
${lines.join("\n")}

Not in Eden
${notCovered.map((line) => `  ${line}`).join("\n")}
`);
}

function options() {
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      core: { type: "boolean" },
      grep: { type: "string" },
      with: { type: "string", multiple: true },
      all: { type: "boolean" },
    },
  });
  if (process.argv[2] !== "test" && (values.grep || values.core))
    throw new Error("--grep and --core are for pnpm eden test");
  if (values.core && (values.all || values.with)) throw new Error("Use --core on its own");
  return values;
}

function requestedServices(everything: boolean) {
  const values = options();
  if (values.all || (everything && !values.with && !values.core)) {
    return serviceNames.filter((name) => {
      const service: Service = services[name];
      return !everything || !service.manual;
    });
  }
  const names = (values.with ?? []).flatMap((entry) => entry.split(",")).filter(Boolean);
  const unknown = names.filter((name) => !isService(name));
  if (unknown.length > 0) {
    throw new Error(`Unknown service: ${unknown.join(", ")}. Eden has ${serviceNames.join(", ")}.`);
  }
  return names.filter(isService);
}

function prepareFiles(fresh: boolean, hasWorld: boolean) {
  const catalogue = fresh || !hasWorld ? loadCatalogue() : null;
  if (fresh && catalogue) {
    const albums = generateLibrary(catalogue, paths.library);
    const tracks = albums.reduce((total, album) => total + album.length, 0);
    console.log(`Library: ${albums.length} albums, ${tracks} tracks`);
  }
  if (!hasWorld && catalogue) {
    rmSync(paths.world, { recursive: true, force: true });
    const world = generateWorld(catalogue, paths.world);
    console.log(`World: ${world.length} releases to download`);
    markDone(WORLD);
  }
  mkdirSync(paths.lidarr, { recursive: true });
  for (const folder of DOWNLOAD_FOLDERS) {
    mkdirSync(path.join(paths.downloads, folder), { recursive: true });
  }
  writeAuthority();
}

const dockerCore = () =>
  existsSync(paths.aurralEnv) && !readFileSync(paths.aurralEnv, "utf8").includes("EDEN_FAULT=");

async function up(everything = false) {
  if (dockerCore())
    throw new Error(
      "This lab uses the old Docker core. Run pnpm eden down before starting a fresh lab.",
    );
  if (devRunning())
    throw new Error("This Eden dev server is already running. Stop it before changing services.");
  const done = readDone();
  const selected = withNeeds([
    ...readNames(paths.selected).filter(isService),
    ...requestedServices(everything),
  ]);
  const ports = await resolvePorts();
  const docker = containers(selected);
  if (docker.length) compose(ports, docker, ["ps", "--quiet"], true);
  writeFileSync(paths.selected, JSON.stringify(selected) + "\n");
  const fresh = !done.includes(AURRAL);
  prepareFiles(fresh, done.includes(WORLD));
  const chosen: Service[] = selected.map((name) => services[name]);
  await startCore(ports);
  if (docker.length) compose(ports, docker, ["up", "--build", "--detach", "--wait", ...docker]);
  for (const service of chosen) await service.start?.(ports);
  const env = chosen.reduce(
    (merged, service) => ({ ...merged, ...service.env?.(ports) }),
    aurralEnv(ports),
  );
  writeAurralEnv(env);

  const pending = selected.filter((name) => !done.includes(name));
  if (fresh || pending.length > 0) {
    await withAurral(ports, env, async () => {
      const api = new AurralApi(ports);
      if (fresh) {
        const seeded = await seedAurral(api, ports);
        console.log(`History: ${seeded.plays} plays`);
        markDone(AURRAL);
      }
      await api.login(LOGIN);
      for (const name of pending) {
        const service: Service = services[name];
        await service.setup({
          ports,
          api,
          restart: (container) => void compose(ports, docker, ["restart", container]),
          exec: (container, ...command) =>
            compose(ports, docker, ["exec", "-T", container, ...command], true),
          logs: (container) => compose(ports, docker, ["logs", "--no-color", container], true),
        });
        markDone(name);
        console.log(`Set up ${name}`);
      }
    });
  }
  return { env, ports };
}

async function down() {
  if (!existsSync(STATE_DIR)) return;
  await stopProcess(paths.devPid, devScript);
  await stopCore();
  for (const name of serviceNames) {
    const service: Service = services[name];
    await service.stop?.();
  }
  const ports = readPorts();
  const docker = containers();
  if (ports && (docker.length || dockerCore()))
    compose(ports, docker, ["down", "--volumes", "--remove-orphans"]);
  rmSync(STATE_DIR, { recursive: true, force: true });
}

async function dev() {
  const { env, ports } = await up();
  await Promise.all([freePort(ports.aurralApi), freePort(ports.aurralWeb)]);
  const child = spawn(process.execPath, [devScript], {
    cwd: REPO_ROOT,
    stdio: "inherit",
    env: childEnv({ ...env, AURRAL_ENV_FILE: paths.aurralEnv }),
  });
  const exited = once(child, "exit");
  writeFileSync(paths.devPid, String(child.pid));
  console.log(`Eden at ${local(ports.aurralWeb)} (run pnpm eden status for logins and services)`);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => child.kill(signal));
  }
  await exited;
  rmSync(paths.devPid, { force: true });
  process.exitCode = child.exitCode ?? 1;
}

function diagnostics() {
  for (const file of ["core.log", "aurral/logs/aurral.log", "hub/wrangler.log"]) {
    const log = path.join(STATE_DIR, file);
    if (existsSync(log))
      console.error(file, readFileSync(log, "utf8").split("\n").slice(-40).join("\n"));
  }
  const ports = readPorts();
  const docker = containers();
  if (ports && docker.length) compose(ports, docker, ["logs", "--no-color", "--tail", "15"]);
}

async function journeys(id: string) {
  const { grep } = options();
  const report = path.join(STATE_DIR, "journeys.json");
  const filter = grep ? ["-t", grep, "--reporter=json", `--outputFile.json=${report}`] : [];
  const run = spawn(
    "pnpm",
    ["exec", "vp", "test", "run", "--project", "eden", "--reporter=verbose", ...filter],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        AURRAL_DB_PATH: paths.database,
        AURRAL_DATA_DIR: paths.aurralData,
        EDEN_RUN_ID: id,
      },
      stdio: "inherit",
    },
  );
  await once(run, "exit");
  if (run.exitCode !== 0) throw new Error("Eden journeys failed");
  if (grep) {
    const { numPassedTests } = v.parse(
      v.object({ numPassedTests: v.number() }),
      JSON.parse(readFileSync(report, "utf8")),
    );
    if (!numPassedTests)
      throw new Error(`No enabled Eden journey matched ${grep}. Check --with and --grep.`);
  }
}

async function test() {
  if (!runId) throw new Error("Tests require their own Eden");
  const id = runId;
  console.log(`If interrupted, clean up with EDEN_RUN_ID=${id} pnpm eden down`);
  try {
    const { env, ports } = await up(true);
    await withAurral(ports, env, () => journeys(id));
  } catch (error) {
    console.error(
      "Reproduce with pnpm eden test",
      process.argv
        .slice(3)
        .map((arg) => JSON.stringify(arg))
        .join(" "),
    );
    try {
      diagnostics();
    } catch (failure) {
      console.error("Could not read Eden logs", failure);
    }
    process.exitCode = 1;
    console.error(error);
  } finally {
    await down();
  }
}

function fault() {
  if (!readPorts()) throw new Error("Start Eden first");
  const value = v.parse(v.picklist(faults), process.argv[3]);
  writeFileSync(paths.fault, value);
  console.log(`Eden fault: ${value}`);
}

function music() {
  const query = process.argv.slice(3).join(" ");
  for (const [source, names] of Object.entries(findMusic(loadCatalogue(), query))) {
    console.log(source, names.length);
    for (const name of names.slice(0, 5)) console.log(" ", name);
  }
}

const commands = {
  up: async () => {
    await up();
    await summary();
  },
  down,
  dev,
  test,
  fault,
  music,
  status: summary,
};
const command = process.argv[2] ?? "";
if (!isOwnKey(commands, command)) {
  console.error(
    `Usage: pnpm eden <${Object.keys(commands).join("|")}>
  dev, up   [--with <services> | --all]
  test      [--core | --with <services>] [--grep <pattern>]
  music     [query]
  fault     ${faults.join(" | ")}
  Services  ${serviceNames.join(", ")}`,
  );
  process.exit(1);
}
try {
  await commands[command]();
} catch (error) {
  console.error(error);
  process.exit(1);
}
