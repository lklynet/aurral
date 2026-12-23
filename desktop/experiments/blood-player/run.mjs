import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { resolve } from "node:path";

const port = Number(process.env.EDEN_PORT);
if (!Number.isInteger(port) || port <= 0 || port > 65535)
  throw Error("Set EDEN_PORT to the disposable Eden proxy port");
const origin = "http://127.0.0.1:" + port;
const needsSession = process.argv.slice(2).some((name) => !["open", "login", "sso"].includes(name));
const { token } = !needsSession
  ? { token: "" }
  : await fetch(origin + "/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "test", password: "password" }),
    }).then((r) => r.json());
if (needsSession && !token) throw Error("Eden login failed");

function memory(root) {
  const rows = execFileSync("ps", ["-axo", "pid=,ppid=,rss="], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((row) => row.trim().split(/\s+/).map(Number));
  const ids = [];
  function sum(pid) {
    ids.push(String(pid));
    return (
      rows.find(([id]) => id === pid)[2] +
      rows.filter(([, parent]) => parent === pid).reduce((n, [id]) => n + sum(id), 0)
    );
  }
  const rssMiB = Math.round(sum(root) / 1024);
  const bytes = Number(execFileSync(resolve("footprint"), ids, { encoding: "utf8" }));
  return { rssMiB, footprintMiB: Math.round(bytes / 1048576), processes: ids.length };
}

async function collect(child, stats, frames, started) {
  for await (const line of createInterface({ input: child.stdout })) {
    if (!/^\d+ \d+$/.test(line)) continue;
    const [event, value] = line.split(" ").map(Number);
    if (event === 1) {
      stats.firstRowsMs = Math.round(performance.now() - started);
      stats.total = value;
      setTimeout(() => {
        if (child.exitCode === null) Object.assign(stats, memory(child.pid));
      }, 1500);
    }
    if (event === 2) stats.rows = value;
    if (event === 3) stats.playedMs = value;
    if (event === 4) frames.push(value / 1000);
    if (event === 5) stats.scrolledPx = value;
    if (event > 5) stats[event] = value;
  }
}

const scenarios = {
  effects: { EDEN_CASE: "17" },
  audio: { EDEN_CASE: "16" },
  desktop: { EDEN_CASE: "14" },
  welcome: { EDEN_CASE: "13" },
  settings: { EDEN_SETTINGS: "1" },
  login: { EDEN_SIGN_IN: "1" },
  sso: { EDEN_SIGN_IN: "1", EDEN_SSO: "1" },
  plugins: { EDEN_PLUGINS: "1" },
  resume: { EDEN_RESUME: "1" },
  panel: { EDEN_PANEL: "1" },
  screens: { EDEN_SCREENS: "1" },
  playlist: { EDEN_PLAYLIST: "1" },
};
async function run(client) {
  const electron = client === "electron";
  const bench = client !== "open";
  const bridge = client === "open" || client === "sso";
  const desktop = bridge ? await import("./assets/native.mjs") : null;
  const settings = bridge && !bench ? desktop.desktopSettings() : null;
  const stats = { client };
  const started = performance.now();
  const child = spawn(
    electron ? "./electron/Electron.app/Contents/MacOS/Electron" : "./player",
    electron ? [resolve("electron.cjs")] : [],
    {
      env: {
        ...process.env,
        EDEN_TOKEN: client === "login" || bridge ? "" : token,
        ...(bridge && { EDEN_BRIDGE: "1" }),
        ...(settings && {
          EDEN_CLOSE_TO_TRAY: settings.get().closeToTray ? "1" : "0",
          EDEN_DISCORD: settings.get().discordPresence ? "1" : "0",
        }),
        ...(!bench && { EDEN_QUEUE: resolve("eden-queue.txt") }),
        ...scenarios[client],
        ...(bench && { EDEN_BENCH: "1", EDEN_MUTE: "1" }),
      },
      detached: true,
      stdio: ["ignore", "pipe", "pipe", bridge ? "pipe" : "ignore"],
    },
  );
  if (bridge)
    desktop.connectNative(child, origin, client === "sso" ? approveEden : undefined, settings);
  const timer = bench && setTimeout(() => child.kill(), 30000);
  const frames = [];
  const exited = new Promise((done, fail) => {
    child.once("close", done);
    child.once("error", fail);
  });
  child.stderr.on("data", (data) => {
    if (process.env.DEBUG_BENCH && token)
      console.error(data.toString().replaceAll(token, "[session]"));
  });
  await collect(child, stats, frames, started);
  stats.exit = await exited;
  clearTimeout(timer);
  if (frames.length) {
    frames.sort((a, b) => a - b);
    stats.frames = frames.length;
    stats.medianMs = frames[Math.floor(frames.length / 2)];
    stats.p95Ms = frames[Math.floor(frames.length * 0.95)];
  }
  console.log(JSON.stringify(stats));
  if (stats.exit !== 0 || (bench && !valid(stats))) process.exitCode = 1;
}
function valid(stats) {
  if (stats.client === "audio" || stats.client === "effects") return stats[6] === 3;
  if (stats.client === "desktop") return stats[6] === 4;
  if (stats.client === "welcome") return stats[6] === 3;
  if (stats.client === "login" || stats.client === "sso") return stats[6] === 1;
  if (stats.client === "plugins" || stats.client === "resume") return stats[6] === 2;
  if (stats.client === "settings") return stats[6] === 4;
  if (stats.client === "panel") return stats[6] === 5 && stats.playedMs > 0;
  if (stats.client === "screens") return stats[6] === 6;
  if (stats.client === "playlist") return stats.playedMs >= 1200;
  return (
    stats.firstRowsMs &&
    stats.total &&
    stats.footprintMiB &&
    stats.playedMs > 0 &&
    stats.frames === 120 &&
    stats.scrolledPx === 3600
  );
}
try {
  for (const name of process.argv.slice(2)) {
    if (!["blood", "open", "electron"].includes(name) && !Object.hasOwn(scenarios, name))
      throw Error("Expected blood, open, electron or " + Object.keys(scenarios).join(", "));
    await run(name);
  }
} finally {
  if (token)
    await fetch(origin + "/api/auth/logout", {
      method: "POST",
      headers: { Authorization: "Bearer " + token },
    });
}

// The Eden identity provider supplies a local approval link. Leave the real
// browser handoff to the interactive launcher.
async function approveEden(url) {
  const providerPort = Number(process.env.EDEN_PROVIDER);
  if (!Number.isInteger(providerPort) || providerPort < 1 || providerPort > 65535)
    throw Error("Set EDEN_PROVIDER");
  const start = await fetch(url, { redirect: "manual" });
  const cookie = start.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const approve = new URL(start.headers.get("location"));
  if (approve.hostname !== "127.0.0.1" || approve.pathname !== "/authorize")
    throw Error("Use Eden SSO");
  approve.pathname = "/approve";
  approve.port = String(providerPort);
  approve.searchParams.set("person", "ada");
  const approved = await fetch(approve, { redirect: "manual" });
  const callback = new URL(approved.headers.get("location"));
  if (callback.hostname !== "127.0.0.1" || callback.pathname !== "/sso/callback")
    throw Error("Use Eden SSO");
  callback.port = String(port);
  const done = await fetch(callback, { redirect: "manual", headers: { cookie } });
  const result = new URL(done.headers.get("location"));
  if (
    result.origin !== new URL(new URL(url).searchParams.get("app_redirect")).origin ||
    result.pathname !== "/api/auth/oidc/callback"
  )
    throw Error("Invalid redirect");
  await fetch(result, { redirect: "error" });
}
