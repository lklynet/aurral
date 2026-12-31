import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeEach, test } from "vite-plus/test";
import { WebSocket } from "ws";
import {
  cleanupIsolatedState,
  listeningAddress,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { listen } from "../helpers/honoApp.ts";

const TOKEN = "a-private-token";

const [state, file, { db }, { app }, { dbOps, userOps }, { websocketService }] =
  await setupIsolatedBackend(
    "setup-link",
    async () => {
      const name = path.join(String(process.env.AURRAL_DATA_DIR), "setup-token");
      fs.writeFileSync(name, `${TOKEN}\n`);
      return name;
    },
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/app.ts"),
    () => import("../../backend/db/helpers/index.ts"),
    () => import("../../backend/services/websocketService.ts"),
  );

const server = await listen(app);
websocketService.initialize(server);
const origin = `127.0.0.1:${listeningAddress(server).port}`;

beforeEach(() => {
  resetDatabase(db);
  dbOps.updateSettings({ onboardingComplete: false });
});

afterAll(async () => {
  websocketService.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  await cleanupIsolatedState(state);
});

const call = (route: string, cookie = "", init: RequestInit = {}) =>
  fetch(`http://${origin}${route}`, {
    redirect: "manual",
    ...init,
    headers: { cookie, "content-type": "application/json" },
  });

const open = async (token: string) => {
  const response = await call(`/api/setup/${token}`);
  assert.equal(response.status, 302);
  assert.equal(new URL(response.headers.get("location")!, response.url).pathname, "/");
  return response.headers.get("set-cookie")?.split(";")[0] ?? "";
};

const complete = (cookie: string) =>
  call("/api/onboarding/complete", cookie, {
    method: "POST",
    body: JSON.stringify({ authUser: "lee", authPassword: "Correct-Horse-42!" }),
  });

const live = (cookie: string) =>
  new Promise<string>((resolve) => {
    const socket = new WebSocket(`ws://${origin}/ws`, { headers: { cookie } });
    socket.once("message", () => {
      socket.close();
      resolve("open");
    });
    socket.once("close", (code) => resolve(String(code)));
  });

test("only the visitor with the setup link can use a new server, until setup is done", async () => {
  const wrong = await open("a-guess");
  assert.equal(wrong, "");
  for (const cookie of ["", "aurral_setup=", "aurral_setup=a-guess"]) {
    for (const route of [
      "/api/health",
      "/api/filesystem/browse",
      "/api/settings",
      "/api/onboarding/hub-link",
      "/api/users",
    ]) {
      assert.equal((await call(route, cookie)).status, 401, `${route} with "${cookie}"`);
    }
    assert.equal((await complete(cookie)).status, 401);
    assert.equal(await live(cookie), "4401");
  }
  assert.equal(userOps.countUsers(), 0);
  assert.equal((await call("/api/health/live")).status, 200);
  const locked = await (await call("/api/health/bootstrap")).json();
  assert.equal(locked.onboardingRequired, true);
  assert.equal(locked.setupLocked, true);

  const cookie = await open(TOKEN);
  assert.equal((await (await call("/api/health/bootstrap", cookie)).json()).setupLocked, undefined);
  assert.equal((await call("/api/filesystem/browse", cookie)).status, 200);
  assert.equal(await live(cookie), "open");
  assert.equal((await complete(cookie)).status, 200);
  assert.equal(userOps.countUsers(), 1);

  const ready = await (await call("/api/health/bootstrap")).json();
  assert.equal(ready.onboardingRequired, false);
  assert.equal(ready.setupLocked, undefined);
  assert.equal(fs.existsSync(file), false);
});
