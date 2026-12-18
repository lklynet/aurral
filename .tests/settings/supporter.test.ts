import assert from "node:assert/strict";
import { afterAll, test, vi } from "vite-plus/test";
import { generateEd25519KeyPair } from "../../lib/connectTokens.ts";
import { issueSupporterKey } from "../../lib/supporterKey.ts";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { testUser } from "../helpers/userFixtures.ts";

const issuer = await generateEd25519KeyPair();
vi.doMock("../../lib/supporterKey.ts", async (original) => ({
  ...(await original<typeof import("../../lib/supporterKey.ts")>()),
  SUPPORTER_PUBLIC_KEY: issuer.publicJwk.x,
}));

const [state, { db }, { api }, { userOps }] = await setupIsolatedBackend(
  "supporter",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/routes/api.ts"),
  () => import("../../backend/db/helpers/users.ts"),
);

afterAll(async () => {
  db.close();
  await cleanupIsolatedState(state);
});

test("only an admin can apply or remove a signed server key, and listeners see just the status", async () => {
  const admin = signedInAs(testUser(1, { role: "admin" })).route("/", api);
  const listener = signedInAs(testUser(2)).route("/", api);
  const path = "/settings/supporter";
  const status = async () => (await listener.request(path)).json();
  const update = (key: string | null, app = admin) =>
    app.request(path, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key }),
    });

  assert.deepEqual(await status(), { supporter: false, showPrompt: false });
  const key = await issueSupporterKey(issuer.privateJwk);
  assert.equal((await update(key, listener)).status, 403);
  assert.equal((await update("AURRAL-DEMO-RECORD")).status, 400);
  const otherIssuer = await generateEd25519KeyPair();
  const untrusted = await issueSupporterKey(otherIssuer.privateJwk);
  assert.equal((await update(untrusted)).status, 400);
  assert.deepEqual(await status(), { supporter: false, showPrompt: false });
  assert.equal((await update("  " + key + "\n")).status, 200);
  const tampered = key.replace(/^AURRAL-./, (start) =>
    start === "AURRAL-a" ? "AURRAL-b" : "AURRAL-a",
  );
  assert.equal((await update(tampered)).status, 400);
  assert.equal((await update(null, listener)).status, 403);
  assert.deepEqual(await status(), { supporter: true, showPrompt: false });
  assert.equal((await update(null)).status, 200);
  assert.deepEqual(await status(), { supporter: false, showPrompt: false });
});

test("the supporter prompt waits two weeks, then each user can snooze or dismiss it", async () => {
  const day = 86400000;
  const now = vi.spyOn(Date, "now");
  const start = Date.UTC(2026, 1, 1);
  now.mockReturnValue(start);
  try {
    const makeUser = (name: string) => {
      const account = userOps.createUser(name, "hash");
      assert.ok(account);
      return signedInAs(testUser(account.id)).route("/", api);
    };
    const first = makeUser("first");
    const second = makeUser("second");
    const path = "/settings/supporter";
    const status = async (app: typeof first) => (await app.request(path)).json();
    const dismiss = async (app: typeof first, reminder: string) =>
      app.request(path + "/reminder", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reminder }),
      });
    const hidden = { supporter: false, showPrompt: false };
    const shown = { supporter: false, showPrompt: true };
    now.mockReturnValue(start + 14 * day - 1);
    assert.deepEqual(await status(first), hidden);
    now.mockReturnValue(start + 14 * day);
    assert.deepEqual(await status(first), shown);
    assert.equal((await dismiss(first, "invalid")).status, 400);
    assert.deepEqual(await (await dismiss(first, "later")).json(), hidden);
    assert.deepEqual(await status(second), shown);
    assert.deepEqual(await (await dismiss(second, "never")).json(), hidden);
    now.mockReturnValue(start + 44 * day - 1);
    assert.deepEqual(await status(first), hidden);
    now.mockReturnValue(start + 44 * day);
    assert.deepEqual(await status(first), shown);
    assert.deepEqual(await status(second), hidden);
  } finally {
    now.mockRestore();
  }
});
