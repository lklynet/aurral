import assert from "node:assert/strict";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { signedInAs } from "../helpers/honoApp.ts";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import hub, { type Bindings } from "../../hub/src/index.ts";
import { approveLink } from "../../hub/src/links.ts";
import { localHub } from "../../hub/testing.ts";

const HUB = "http://hub.test";
process.env.AURRAL_SHARE_ORIGIN = HUB;
const local = await localHub();
const hubEnv: Bindings = { ...local.env, HUB_ORIGIN: HUB, AUTH_SECRET: "x".repeat(40) };

const [
  isolatedState,
  { db },
  { dbOps, userOps },
  { api },
  { readOnlyFolderPaths },
  { resetOnboardingHubLinkForTests },
] = await setupIsolatedBackend(
  "onboarding-complete",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/services/libraryFolders.ts"),
  () => import("../../backend/routes/onboarding.ts"),
);

const app = signedInAs(undefined).route("/", api);

const admin = { authUser: "owner", authPassword: "Correct-Horse-42!" };

async function complete(body: unknown) {
  const response = await app.request("/onboarding/complete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const parsed = (await response.json()) as { token?: string | null; error?: string };
  return { status: response.status, body: parsed };
}

beforeEach(() => {
  resetDatabase(db);
  resetOnboardingHubLinkForTests();
  dbOps.updateSettings({ onboardingComplete: false });
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(HUB)) throw new Error(`unexpected fetch ${url}`);
    return hub.request(url, { ...init, signal: undefined }, hubEnv);
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await local.dispose();
  db.close();
  await cleanupIsolatedState(isolatedState);
});

test("creates the admin, stores the Library folder, and signs the admin in", async () => {
  const downloadFolderPath = join(isolatedState.baseDir, "aurral-library");

  const result = await complete({ ...admin, downloadFolderPath });

  assert.equal(result.status, 200);
  assert.equal(typeof result.body.token, "string");
  const settings = dbOps.getSettings();
  assert.equal(settings.onboardingComplete, true);
  assert.equal(settings.security.localNetworkBypass?.enabled, false);
  assert.equal(settings.downloadFolderPath, downloadFolderPath);
  assert.doesNotMatch(JSON.stringify(settings), new RegExp(admin.authPassword));
  assert.deepEqual(
    userOps.getAllUsers().map((user) => [user.username, user.role]),
    [["owner", "admin"]],
  );
});

test("reads existing music in place", async () => {
  const music = join(isolatedState.baseDir, "existing-music");
  await mkdir(music, { recursive: true });

  const result = await complete({
    ...admin,
    downloadFolderPath: join(isolatedState.baseDir, "aurral-library"),
    existingMusic: { path: music, mode: "read-in-place" },
  });

  assert.equal(result.status, 200);
  assert.deepEqual(readOnlyFolderPaths(), [music]);
});

for (const [name, body] of [
  ["Library folder", { downloadFolderPath: "not-a-folder" }],
  ["existing music folder", { existingMusic: { path: "/missing/music", mode: "read-in-place" } }],
] as const) {
  test(`rejects an invalid ${name} and leaves onboarding open`, async () => {
    const notAFolder = join(isolatedState.baseDir, "not-a-folder");
    await writeFile(notAFolder, "");

    const result = await complete({
      ...admin,
      ...body,
      ...("downloadFolderPath" in body && { downloadFolderPath: notAFolder }),
    });

    assert.equal(result.status, 400);
    assert.notEqual(dbOps.getSettings().onboardingComplete, true);
    assert.deepEqual(userOps.getAllUsers(), []);
  });
}

test("refuses onboarding after setup is complete", async () => {
  dbOps.updateSettings({ ...dbOps.getSettings(), onboardingComplete: true });

  const result = await complete(admin);

  assert.equal(result.status, 403);
  assert.deepEqual(userOps.getAllUsers(), []);
});

test("completes onboarding with an Aurral account atomically without a local password", async () => {
  const started = await app.request("/onboarding/hub-link", { method: "POST" });
  assert.equal(started.status, 200);
  const pending = (await started.json()) as { state: string; code: string };
  assert.equal(pending.state, "pending");

  const unapproved = await complete({ useHubAccount: true });
  assert.equal(unapproved.status, 400);
  assert.notEqual(dbOps.getSettings().onboardingComplete, true);
  assert.deepEqual(userOps.getAllUsers(), []);

  const now = new Date().toISOString();
  await hubEnv.DB.batch([
    hubEnv.DB.prepare(
      "INSERT OR IGNORE INTO accounts (id, name, email, email_verified, created_at, updated_at) VALUES ('ob-acc', '', 'ob@users.aurral.org', 1, ?, ?)",
    ).bind(now, now),
    hubEnv.DB.prepare(
      "INSERT OR IGNORE INTO handles (handle, account_id) VALUES ('lee_ob', 'ob-acc')",
    ),
  ]);
  assert.ok(await approveLink(hubEnv.DB, pending.code.replace("-", ""), "ob-acc"));

  const poll = await app.request("/onboarding/hub-link");
  assert.equal(poll.status, 200);
  const linked = (await poll.json()) as { state: string; handle: string };
  assert.equal(linked.state, "linked");
  assert.equal(linked.handle, "lee_ob");

  const finished = await complete({ useHubAccount: true, authUser: "lee_ob" });
  assert.equal(finished.status, 200);
  assert.equal(typeof finished.body.token, "string");
  assert.equal(dbOps.getSettings().onboardingComplete, true);

  const users = userOps.getAllUsers();
  assert.equal(users.length, 1);
  assert.equal(users[0]?.username, "lee_ob");
  assert.equal(users[0]?.role, "admin");
  assert.equal(users[0]?.hasLocalPassword, false);

  const linkRow = db
    .prepare<[], { handle: string; account_id: string; allow_sign_in: number }>(
      "SELECT handle, account_id, allow_sign_in FROM hub_links",
    )
    .get();
  assert.deepEqual(linkRow, { handle: "lee_ob", account_id: "ob-acc", allow_sign_in: 1 });
});
