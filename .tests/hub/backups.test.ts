import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeEach, test, vi } from "vite-plus/test";
import { expireBackups } from "../../hub/src/backups.ts";
import { registerConnectServer } from "../../hub/src/connect.ts";
import hub, { type Bindings } from "../../hub/src/index.ts";
import { sha256Hex } from "../../hub/src/instances.ts";
import { localHub } from "../../hub/testing.ts";
import {
  cookieHeader,
  createGitHubAccount,
  githubOAuthResponse,
  HUB_AUTH_ENV,
  HUB_ORIGIN,
  postHubForm,
  resetHubTables,
} from "./helpers.ts";

const DAY = 86_400_000;
const PART = 8 * 1024 * 1024;
const token = () => randomBytes(32).toString("base64url");

const local = await localHub();
afterAll(() => local.dispose());
const env: Bindings = { ...local.env, ...HUB_AUTH_ENV, BACKUP_KEY: "test-backup-key" };
const db = env.DB;
const bucket = local.env.BACKUPS;
assert.ok(bucket);

let githubId = 0;
afterEach(() => vi.unstubAllGlobals());

beforeEach(async () => {
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return (
      githubOAuthResponse(url, () => ({ id: githubId, login: `user${githubId}` })) ??
      new Response(null, { status: 404 })
    );
  });
  await resetHubTables(db, [
    "connect_backups",
    "connect_restores",
    "connect_slugs",
    "connect_servers",
    "connect_entitlements",
    "links",
    "handles",
    "accounts",
  ]);
  const { objects } = await bucket.list();
  await bucket.delete(objects.map(({ key }) => key));
});

const call = (path: string, init: RequestInit & { token?: string } = {}) =>
  hub.request(
    `${HUB_ORIGIN}/v1${path}`,
    {
      ...init,
      headers: {
        ...(init.token && { authorization: `Bearer ${init.token}` }),
        ...(typeof init.body === "string" && { "content-type": "application/json" }),
        ...init.headers,
      },
    },
    env,
  );
const objects = async () => (await bucket.list()).objects.map(({ key }) => key);

async function linkedServer(accountId: string, name: string) {
  const server = {
    instanceId: randomBytes(12).toString("base64url"),
    secret: token(),
    link: token(),
  };
  await db
    .prepare(
      "INSERT INTO links (id, instance_id, user_name, token_hash, account_id, linked_at) VALUES (?, ?, 'admin', ?, ?, 1)",
    )
    .bind(server.link, server.instanceId, await sha256Hex(server.link), accountId)
    .run();
  return {
    ...server,
    async connect() {
      const registered = await registerConnectServer(db, {
        instanceId: server.instanceId,
        ownerAccountId: accountId,
        slug: `${name.toLowerCase()}-music`,
        name,
        startTrial: true,
        connectDomain: "aurral.dev",
      });
      assert.equal(registered.ok, true);
    },
  };
}
type Server = Awaited<ReturnType<typeof linkedServer>>;

async function account(handle: string) {
  githubId += 1;
  return createGitHubAccount(env, handle);
}

const start = ({ instanceId, secret, link }: Server) =>
  call("/backups", { method: "POST", token: link, body: JSON.stringify({ instanceId, secret }) });

async function upload(server: Server, parts: Uint8Array<ArrayBuffer>[]) {
  const started = await start(server);
  assert.equal(started.status, 201);
  const { id } = (await started.json()) as { id: string };
  const etags: string[] = [];
  for (const [index, body] of parts.entries()) {
    const response = await call(`/backups/${id}/parts/${index + 1}`, {
      method: "PUT",
      token: server.link,
      headers: { "content-length": String(body.length) },
      body,
    });
    assert.equal(response.status, 200);
    etags.push(((await response.json()) as { etag: string }).etag);
  }
  const finished = await call(`/backups/${id}/finish`, {
    method: "POST",
    token: server.link,
    body: JSON.stringify({ etags }),
  });
  assert.equal(finished.status, 200);
  return id;
}

async function startRestore(serverName = "New Mac") {
  const restore = token();
  const started = await call("/restores", {
    method: "POST",
    body: JSON.stringify({
      instanceId: randomBytes(12).toString("base64url"),
      secret: token(),
      token: restore,
      serverName,
    }),
  });
  assert.equal(started.status, 201);
  const { userCode } = (await started.json()) as { userCode: string };
  return { restore, code: userCode };
}

const signInPageShown = async (response: Response) =>
  (await response.text()).includes("/account/sign-in/github");

test("a backup sent in pieces comes back whole on a new server its owner approves", async () => {
  const ada = await account("ada");
  const server = await linkedServer(ada.accountId, "Home");
  await server.connect();
  const parts = [new Uint8Array(randomBytes(PART)), new Uint8Array(randomBytes(10))];
  const id = await upload(server, parts);

  const { restore, code } = await startRestore();
  assert.deepEqual(await (await call("/restores", { token: restore })).json(), {
    status: "pending",
  });
  assert.equal((await call(`/restores/backups/${id}`, { token: restore })).status, 404);

  const page = await hub.request(
    `${HUB_ORIGIN}/link/restore?code=${code}`,
    { headers: { cookie: cookieHeader(ada.jar) } },
    env,
  );
  assert.match(await page.text(), /Let New Mac restore your backups\?/);
  const approved = await postHubForm(env, "/link/restore", { code }, { jar: ada.jar });
  assert.equal(approved.status, 200);

  const ready = (await (await call("/restores", { token: restore })).json()) as {
    status: string;
    backups: { id: string; serverName: string; size: number }[];
  };
  assert.equal(ready.status, "ready");
  assert.deepEqual(
    ready.backups.map(({ id: found, serverName, size }) => [found, serverName, size]),
    [[id, "Home", PART + 10]],
  );
  const file = await call(`/restores/backups/${id}`, { token: restore });
  assert.ok(Buffer.concat(parts).equals(Buffer.from(await file.arrayBuffer())));
});

test("a server's own link can't read backups, and approving needs a recent sign-in", async () => {
  const ada = await account("ada");
  const server = await linkedServer(ada.accountId, "Home");
  await server.connect();
  const id = await upload(server, [new Uint8Array([1])]);
  assert.equal((await call(`/restores/backups/${id}`, { token: server.link })).status, 404);

  const grace = await account("grace");
  const theirs = await startRestore();
  await postHubForm(env, "/link/restore", { code: theirs.code }, { jar: grace.jar });
  assert.equal((await call(`/restores/backups/${id}`, { token: theirs.restore })).status, 404);

  const { restore, code } = await startRestore();
  await db
    .prepare("UPDATE sessions SET created_at = ?")
    .bind(new Date(Date.now() - 11 * 60_000).toISOString())
    .run();
  const stale = await postHubForm(env, "/link/restore", { code }, { jar: ada.jar });
  assert.equal(await signInPageShown(stale), true);
  assert.deepEqual(await (await call("/restores", { token: restore })).json(), {
    status: "pending",
  });
});

test("only servers with Connect on an active plan can back up", async () => {
  const ada = await account("ada");
  const server = await linkedServer(ada.accountId, "Home");
  assert.deepEqual(await (await start(server)).json(), { error: "subscription_required" });
  await server.connect();
  const other = await linkedServer(ada.accountId, "Cabin");
  assert.deepEqual(await (await start(other)).json(), { error: "connect_not_enabled" });
  await db.prepare("UPDATE connect_entitlements SET current_period_end = 1").run();
  assert.deepEqual(await (await start(server)).json(), { error: "subscription_required" });
});

test("every stored file is encrypted with its own key", async () => {
  const ada = await account("ada");
  const server = await linkedServer(ada.accountId, "Home");
  await server.connect();
  const keys: unknown[] = [];
  // The local R2 stand-in ignores encryption keys, so check that each one is sent.
  const watched: Bindings = {
    ...env,
    BACKUPS: new Proxy(bucket, {
      get(target, name) {
        const value: unknown = Reflect.get(target, name);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (name === "createMultipartUpload")
            keys.push((args[1] as { ssecKey?: ArrayBuffer }).ssecKey);
          return Reflect.apply(value, target, args);
        };
      },
    }),
  };
  for (let index = 0; index < 2; index += 1) {
    const response = await hub.request(
      `${HUB_ORIGIN}/v1/backups`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${server.link}`, "content-type": "application/json" },
        body: JSON.stringify({ instanceId: server.instanceId, secret: server.secret }),
      },
      watched,
    );
    assert.equal(response.status, 201);
  }
  const hex = keys.map((key) => key instanceof ArrayBuffer && Buffer.from(key).toString("hex"));
  assert.equal(hex.length, 2);
  assert.match(String(hex[0]), /^[0-9a-f]{64}$/);
  assert.notEqual(hex[0], hex[1]);
});

test("seven daily and four weekly copies are kept", async () => {
  const ada = await account("ada");
  const server = await linkedServer(ada.accountId, "Home");
  await server.connect();
  for (let age = 60; age > 0; age -= 1) {
    await db
      .prepare(
        "INSERT INTO connect_backups (id, account_id, instance_id, server_name, size, created_at) VALUES (?, ?, ?, 'Home', 1, ?)",
      )
      .bind(`day-${age}`, ada.accountId, server.instanceId, Date.now() - age * DAY)
      .run();
  }
  await upload(server, [new Uint8Array([1])]);
  const { results } = await db
    .prepare("SELECT created_at FROM connect_backups ORDER BY created_at DESC")
    .all<{ created_at: number }>();
  const ages = results.map((row) => Math.round((Date.now() - row.created_at) / DAY));
  assert.deepEqual(ages.slice(0, 7), [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(ages.length, 11);
  // Each week keeps its last copy, so how old they are depends on the weekday.
  const oldest = ages.at(-1) ?? 0;
  assert.ok(oldest >= 22 && oldest <= 28, `oldest is ${oldest} days`);
  assert.deepEqual(ages.slice(7), [7, oldest - 14, oldest - 7, oldest]);
});

test("uploads in progress on other servers count toward the account's storage", async () => {
  const ada = await account("ada");
  const server = await linkedServer(ada.accountId, "Home");
  await server.connect();
  const insert = (id: string, uploadId: string | null, size: number) =>
    db
      .prepare(
        "INSERT INTO connect_backups (id, account_id, instance_id, server_name, upload_id, size, created_at) VALUES (?, ?, 'other', 'Cabin', ?, ?, ?)",
      )
      .bind(id, ada.accountId, uploadId, size, Date.now())
      .run();
  await insert("stored", null, 19_600 * 1024 * 1024);
  assert.equal((await start(server)).status, 201);
  assert.equal((await start(server)).status, 201);
  await insert("sending", "upload", 0);
  const refused = await start(server);
  assert.equal(refused.status, 403);
  assert.deepEqual(await refused.json(), { error: "backup_storage_full" });

  await db.prepare("DELETE FROM connect_backups WHERE upload_id IS NOT NULL").run();
  const others = [
    await linkedServer(ada.accountId, "Office"),
    await linkedServer(ada.accountId, "Studio"),
  ];
  for (const other of others) await other.connect();
  const together = await Promise.all([server, ...others].map(start));
  assert.equal(together.filter(({ status }) => status === 201).length, 1);
});

test("backups stay for 30 days after a plan ends, then go", async () => {
  const ada = await account("ada");
  const server = await linkedServer(ada.accountId, "Home");
  await server.connect();
  await upload(server, [new Uint8Array([1])]);
  const ended = Date.now() + 5 * DAY;
  await db.prepare("UPDATE connect_entitlements SET current_period_end = ?").bind(ended).run();
  await expireBackups(env, ended + 29 * DAY);
  assert.equal((await objects()).length, 1);
  await expireBackups(env, ended + 31 * DAY);
  assert.deepEqual(await objects(), []);
});

test("a paying account keeps the backups of a server that has been gone for months", async () => {
  const ada = await account("ada");
  const server = await linkedServer(ada.accountId, "Home");
  await server.connect();
  await upload(server, [new Uint8Array([1])]);
  await db
    .prepare("UPDATE connect_entitlements SET status = 'active', current_period_end = NULL")
    .run();
  await expireBackups(env, Date.now() + 200 * DAY);
  assert.equal((await objects()).length, 1);
});

test("turning backups off, the account page and deleting the account all remove the files", async () => {
  const ada = await account("ada");
  const server = await linkedServer(ada.accountId, "Home");
  await server.connect();

  await upload(server, [new Uint8Array([1])]);
  assert.equal((await call("/backups", { method: "DELETE", token: server.link })).status, 204);
  assert.deepEqual(await objects(), []);

  await upload(server, [new Uint8Array([1])]);
  const page = await hub.request(
    `${HUB_ORIGIN}/account`,
    { headers: { cookie: cookieHeader(ada.jar) } },
    env,
  );
  const path = `/account/backups/${server.instanceId}/delete`;
  assert.ok((await page.text()).includes(path));
  await postHubForm({ ...env, BACKUP_KEY: undefined }, path, {}, { jar: ada.jar });
  assert.deepEqual(await objects(), []);

  await upload(server, [new Uint8Array([1])]);
  await postHubForm(env, "/account/delete", {}, { jar: ada.jar });
  assert.deepEqual(await objects(), []);
});
