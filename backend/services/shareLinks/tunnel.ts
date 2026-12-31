import { asAppError } from "../../../lib/errors.ts";
import { spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";
import { activeConnectOrigin } from "../connect/connectClient.ts";
import { logger } from "../logger.ts";
import { getShareInstance, SHARE_ORIGIN } from "./store.ts";

declare function clearTimeout(timeout: NodeJS.Timeout | string | number | null | undefined): void;

const TUNNEL_URL_PATTERN = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
const RESTART_DELAYS_MS = [5000, 15000, 60000, 300000] as const;
const REGISTER_DELAYS_MS = [2000, 5000, 10000, 20000, 30000, 60000] as const;
const REGISTER_TIMEOUT_MS = 15000;
const VERIFY_GRACE_MS = 2 * 60 * 1000;
// Cloudflare can take over 20 minutes to publish a new quick tunnel's DNS record.
const QUICK_TUNNEL_VERIFY_GRACE_MS = 30 * 60 * 1000;

type TunnelState = "off" | "starting" | "online" | "unreachable" | "unavailable";

interface ShareTunnel {
  child: ChildProcess | null;
  port: number;
  url: string | null;
  retryTimer: NodeJS.Timeout | null;
}

interface ShareLookupError extends Error {
  status?: number;
}

let tunnel: ShareTunnel | null = null;
let state: TunnelState = "off";
let restartTimer: NodeJS.Timeout | null = null;
let restartAttempt = 0;
let desiredPort: number | null = null;
let tunnelTransition = Promise.resolve();
const stateListeners = new Set<(next: TunnelState) => void>();

function setState(next: TunnelState) {
  if (state === next) return;
  state = next;
  for (const listener of stateListeners) listener(next);
}

export function onShareTunnelStateChange(listener: (next: TunnelState) => void) {
  stateListeners.add(listener);
  return () => {
    stateListeners.delete(listener);
  };
}

const delayFor = (delays: readonly [number, ...number[]], attempt: number) =>
  delays[Math.min(attempt, delays.length - 1)] ?? delays[0];

async function callLookup(method: "PUT" | "DELETE", body: { url?: string }) {
  const { id, secret } = getShareInstance();
  const response = await fetch(`${SHARE_ORIGIN}/api/instances/${id}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ secret, ...body }),
    signal: AbortSignal.timeout(REGISTER_TIMEOUT_MS),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    const error: ShareLookupError = new Error(
      `aurral.org answered ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`,
    );
    error.status = response.status;
    throw error;
  }
}

async function register(current: ShareTunnel, url: string) {
  const foundAt = Date.now();
  const graceMs = current.child ? QUICK_TUNNEL_VERIFY_GRACE_MS : VERIFY_GRACE_MS;
  for (let attempt = 0; tunnel === current; attempt += 1) {
    try {
      await callLookup("PUT", { url });
      if (tunnel !== current) return;
      setState("online");
      restartAttempt = 0;
      logger.info("share", `Share tunnel is online at ${url}`);
      return;
    } catch (error) {
      if (tunnel !== current) return;
      const failure = asAppError(error);
      const stillPropagating = failure?.status === 422 && Date.now() - foundAt < graceMs;
      setState(stillPropagating ? "starting" : "unreachable");
      if (!stillPropagating) {
        logger.warn("share", "Could not register the share tunnel with aurral.org:", {
          message: failure?.message,
        });
      }
      await new Promise((resolve) => {
        current.retryTimer = setTimeout(resolve, delayFor(REGISTER_DELAYS_MS, attempt));
        current.retryTimer.unref();
      });
    }
  }
}

function launch(port: number) {
  const child = spawn(
    "cloudflared",
    ["tunnel", "--no-autoupdate", "--metrics", "127.0.0.1:0", "--url", `http://127.0.0.1:${port}`],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  const current: ShareTunnel = { child, port, url: null, retryTimer: null };
  tunnel = current;
  setState("starting");

  readline.createInterface({ input: child.stderr }).on("line", (line) => {
    const match = !current.url && line.match(TUNNEL_URL_PATTERN);
    if (!match) return;
    current.url = match[0];
    void register(current, current.url);
  });

  child.on("error", (error: NodeJS.ErrnoException) => {
    if (tunnel !== current) return;
    if (error.code === "ENOENT") {
      tunnel = null;
      setState("unavailable");
      logger.warn("share", "cloudflared is not installed, so listen links cannot be reached");
    }
  });

  child.on("exit", (code, signal) => {
    clearTimeout(current.retryTimer);
    if (tunnel !== current) return;
    tunnel = null;
    setState("starting");
    const delay = delayFor(RESTART_DELAYS_MS, restartAttempt);
    restartAttempt += 1;
    logger.warn("share", `cloudflared stopped (${signal || code}), restarting in ${delay / 1000}s`);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (desiredPort === port) launchForPort(port);
    }, delay);
    restartTimer.unref();
  });
}

async function tearDownActiveTunnel() {
  clearTimeout(restartTimer);
  restartTimer = null;
  const current = tunnel;
  tunnel = null;
  if (state !== "unavailable") setState("off");
  if (!current) return;
  clearTimeout(current.retryTimer);
  if (current.child && current.child.exitCode === null && current.child.signalCode === null) {
    const exited = new Promise((resolve) => current.child?.once("exit", resolve));
    current.child.kill("SIGTERM");
    await exited;
  }
  if (!current.url) return;
  try {
    await callLookup("DELETE", {});
  } catch (error) {
    logger.warn("share", "Could not tell aurral.org the share tunnel stopped:", {
      message: asAppError(error)?.message,
    });
  }
}

function launchForPort(port: number) {
  restartAttempt = 0;
  const connectOrigin = activeConnectOrigin();
  if (connectOrigin) {
    const current: ShareTunnel = { child: null, port, url: connectOrigin, retryTimer: null };
    tunnel = current;
    setState("starting");
    void register(current, connectOrigin);
    return;
  }
  launch(port);
}

export function startShareTunnel(port: number) {
  desiredPort = port;
  void reconcileShareTunnel();
}

export function reconcileShareTunnel() {
  tunnelTransition = tunnelTransition.then(async () => {
    const targetPort = desiredPort;
    if (targetPort === null) return;
    const current = tunnel;
    const connectOrigin = activeConnectOrigin();
    if (current) {
      const usingConnect = current.child === null;
      if (current.port === targetPort && usingConnect && connectOrigin === current.url) return;
      if (current.port === targetPort && !usingConnect && !connectOrigin) return;
      await tearDownActiveTunnel();
    } else if (restartTimer) {
      if (!connectOrigin) return;
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (desiredPort !== targetPort) return;
    launchForPort(targetPort);
  });
  return tunnelTransition;
}

export function stopShareTunnel() {
  desiredPort = null;
  tunnelTransition = tunnelTransition.then(() => tearDownActiveTunnel());
  return tunnelTransition;
}

let cloudflaredCheck: Promise<boolean> | null = null;

export function hasCloudflared() {
  cloudflaredCheck ??= new Promise<boolean>((resolve) => {
    const child = spawn("cloudflared", ["--version"], { stdio: "ignore" });
    child.on("error", () => resolve(false));
    child.on("exit", (code) => resolve(code === 0));
  }).then((found) => {
    if (!found) cloudflaredCheck = null;
    return found;
  });
  return cloudflaredCheck;
}

export async function canOpenShareTunnel() {
  return activeConnectOrigin() !== null || (await hasCloudflared());
}

export function getShareTunnelState() {
  return state;
}
