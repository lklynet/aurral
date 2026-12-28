import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";
import { createAuthority } from "./outside/certificates.ts";
import { paths, REPO_ROOT, type Ports } from "./state.ts";

const START_TIMEOUT_MS = 120_000;

// Everything outside goes through Eden's proxy, and the services Eden runs are local.
export const aurralEnv = (ports: Ports) => ({
  AURRAL_DB_PATH: paths.database,
  AURRAL_HOST: "127.0.0.1",
  AURRAL_DATA_DIR: paths.aurralData,
  AURRAL_DEV_API_PORT: String(ports.aurralApi),
  AURRAL_DEV_WEB_PORT: String(ports.aurralWeb),
  LIBRARY_FOLDER: paths.library,
  METADATA_BASE_URL: `http://127.0.0.1:${ports.metadata}`,
  NODE_USE_ENV_PROXY: "1",
  HTTP_PROXY: `http://127.0.0.1:${ports.outside}`,
  HTTPS_PROXY: `http://127.0.0.1:${ports.outside}`,
  NO_PROXY: "127.0.0.1,localhost",
  NODE_EXTRA_CA_CERTS: path.join(paths.outside, AUTHORITY_CERTIFICATE),
  // Eden's own yt-dlp comes first, so the built-in download source stays inside Eden.
  PATH: `${path.join(REPO_ROOT, "eden", "standins", "bin")}${path.delimiter}${process.env.PATH}`,
  EDEN_WORLD: paths.world,
  EDEN_FAULT: paths.fault,
});

export function writeAurralEnv(env: Record<string, string>) {
  mkdirSync(paths.aurralData, { recursive: true });
  writeFileSync(
    paths.aurralEnv,
    Object.entries(env)
      .map(([key, value]) => `${key}=${value}\n`)
      .join(""),
  );
}

const AUTHORITY_CERTIFICATE = "ca.pem";
const AUTHORITY_KEY = "ca-key.pem";

export function writeAuthority() {
  if (existsSync(path.join(paths.outside, AUTHORITY_CERTIFICATE))) return;
  const authority = createAuthority();
  mkdirSync(paths.outside, { recursive: true });
  writeFileSync(path.join(paths.outside, AUTHORITY_CERTIFICATE), authority.certificate);
  writeFileSync(path.join(paths.outside, AUTHORITY_KEY), authority.key);
}

const apiUrl = (ports: Ports) => `http://127.0.0.1:${ports.aurralApi}`;

export const childEnv = (env: Record<string, string>) => ({
  HOME: process.env.HOME,
  TMPDIR: process.env.TMPDIR,
  LANG: process.env.LANG,
  PATH: process.env.PATH,
  ...env,
});

export async function withAurral<Result>(
  ports: Ports,
  env: Record<string, string>,
  task: () => Promise<Result>,
  { cwd = REPO_ROOT, execArgv = [] }: { cwd?: string; execArgv?: string[] } = {},
) {
  const backend = spawn(process.execPath, [...execArgv, "backend/server.ts"], {
    cwd,
    env: childEnv({ ...env, PORT: String(ports.aurralApi) }),
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exited = once(backend, "exit");
  try {
    const ready = once(backend, "message", { signal: AbortSignal.timeout(START_TIMEOUT_MS) });
    const message: unknown = (await Promise.race([ready, exited]))[0];
    if (!v.is(v.object({ type: v.literal("aurral:ready") }), message))
      throw new Error("Eden's Aurral exited before binding its port");
    return await task();
  } finally {
    backend.kill("SIGTERM");
    await exited;
  }
}

export class AurralApi {
  readonly base: string;
  token: string | null = null;

  constructor(ports: Ports) {
    this.base = apiUrl(ports);
  }

  async request(method: string, path: string, body?: unknown, acceptedStatus?: number) {
    const response = await fetch(`${this.base}/api${path}`, {
      signal: AbortSignal.timeout(60_000),
      method,
      headers: {
        ...(body !== undefined && { "content-type": "application/json" }),
        ...(this.token && { authorization: `Bearer ${this.token}` }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok && response.status !== acceptedStatus)
      throw new Error(`${method} ${path} answered ${response.status}: ${text}`);
    const parsed: unknown = text ? JSON.parse(text) : null;
    return parsed;
  }

  async login(user: { username: string; password: string }) {
    this.token = null;
    this.token = v.parse(
      v.object({ token: v.string() }),
      await this.post("/auth/login", user),
    ).token;
  }

  get = (path: string) => this.request("GET", path);
  post = (path: string, body: unknown = {}) => this.request("POST", path, body);
  put = (path: string, body: unknown = {}) => this.request("PUT", path, body);
}
