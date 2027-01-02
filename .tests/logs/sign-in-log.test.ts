import assert from "node:assert/strict";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, test } from "vite-plus/test";
import type { LogEntry } from "../../backend/services/logger.ts";
import {
  cleanupIsolatedState,
  listeningAddress,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { listen } from "../helpers/honoApp.ts";

const [isolatedState, { dbOps, userOps }, { app }, { hashPassword }, { startLogSink }] =
  await setupIsolatedBackend(
    "sign-in-log",
    () => import("../../backend/db/helpers/index.ts"),
    () => import("../../backend/app.ts"),
    () => import("../../backend/services/passwordHash.ts"),
    () => import("../../backend/services/logger.ts"),
  );

const entries: LogEntry[] = [];
const authWarnings = () =>
  entries
    .filter(({ level, cat }) => level === "warn" && cat === "auth")
    .map(({ msg, data }) => ({ msg, data }));
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  userOps.createUser("owner", hashPassword("correct-password"), "admin");
  dbOps.updateSettings({ onboardingComplete: true });
  startLogSink((entry) => entries.push(entry));
  server = await listen(app);
  baseUrl = `http://127.0.0.1:${listeningAddress(server).port}`;
});

beforeEach(() => {
  entries.length = 0;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await cleanupIsolatedState(isolatedState);
});

const post = (path: string, ip: string, body: unknown, token = "") =>
  fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Forwarded-For": ip,
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });

test("every rejected password, code and Subsonic sign-in logs the client address, never what was typed", async () => {
  const ip = "203.0.113.7";
  const signedIn = await post("/api/auth/login", ip, {
    username: "owner",
    password: "correct-password",
  });
  assert.equal(signedIn.status, 200);
  const { token } = (await signedIn.json()) as { token: string };
  assert.deepEqual(authWarnings(), []);

  await post("/api/auth/login", ip, { username: "typed-secret", password: "typed-secret" });
  await post("/api/auth/login", `::ffff:${ip}`, { username: "owner", password: "typed-secret" });
  await post("/api/auth/pair", ip, { code: "typed-secret" });
  await post("/api/auth/reauth", ip, { currentPassword: "typed-secret" }, token);
  await post(
    "/api/users/me/password",
    ip,
    { currentPassword: "typed-secret", newPassword: "another-password" },
    token,
  );
  const subsonic = await fetch(
    `${baseUrl}/rest/ping.view?u=owner&p=typed-secret&v=1.16.1&c=test&f=json`,
    { headers: { "X-Forwarded-For": ip } },
  );
  assert.match(await subsonic.text(), /Wrong username or password/);

  assert.deepEqual(
    authWarnings(),
    [
      "/api/auth/login",
      "/api/auth/login",
      "/api/auth/pair",
      "/api/auth/reauth",
      "/api/users/me/password",
      "/rest/ping.view",
    ].map((endpoint) => ({ msg: "Sign-in failed", data: { ip, endpoint } })),
  );
  assert.doesNotMatch(JSON.stringify(entries), /typed-secret/);
});

test("a client over the sign-in limit is logged once, however often it retries", async () => {
  const ip = "198.51.100.4";
  const attempt = () => post("/api/auth/login", ip, { username: "nobody", password: "guess" });
  for (let i = 0; i < 10; i++) assert.equal((await attempt()).status, 401);
  for (let i = 0; i < 3; i++) assert.equal((await attempt()).status, 429);

  const data = { ip, endpoint: "/api/auth/login" };
  assert.deepEqual(authWarnings().slice(9), [
    { msg: "Sign-in failed", data },
    { msg: "Too many sign-in attempts", data },
  ]);
});
