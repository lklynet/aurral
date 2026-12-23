import { test } from "node:test";
import assert from "node:assert/strict";
import "./client.js";
import "./profile.js";
import "./preferences.js";
import "./plugins.js";
import "./admin.js";
import "./downloads.js";
import "./folders.js";
import "./system.js";
const { create } = globalThis.AurralClient;
function fixture(data = {}, host = {}, admin = true, features = []) {
  const calls = [];
  const send = create(async (path, method, body) => {
    calls.push({ path, method, body });
    const value =
      path === "/health/bootstrap"
        ? {
            user: { id: 42, username: "Listener", permissions: { accessSettings: admin } },
            api: { features },
          }
        : (data[method + " " + path] ?? data[path]);
    if (typeof value === "function") return value(body);
    return { data: value, status: value === undefined ? 404 : 200 };
  }, host);
  return { send, calls };
}
async function open(send, path) {
  const result = await send("settings\t" + path);
  const [head, ...rows] = result.split("\n").map((row) => row.split("\t"));
  assert.equal(head[0], "page", path);
  const apply = (name, selection = "", fields = {}) => {
    const row = rows.find(([, title, , value]) => title === name || value === name);
    assert.ok(row, name);
    return send(
      [
        "apply\t" + head[3] + "\t" + row[5] + "\t" + selection,
        ...Object.entries(fields).map((e) => e.join("\t")),
      ].join("\n"),
    );
  };
  return { rows, head, apply };
}
await test("user permissions prevent admin calls even from a direct link", async () => {
  const { send, calls } = fixture({}, {}, false);
  await send("session");
  for (const key of [
    "plugins",
    "system",
    "library",
    "connect",
    "users",
    "downloads",
    "notifications",
    "metadata",
  ]) {
    assert.match(await send("settings\t" + key), /^error/);
  }
  assert.equal(calls.length, 1);
});
await test("system subsections load with their own requests", async () => {
  const { send } = fixture({
    "/settings/tasks": { summary: { healthy: true }, scheduled: [], workers: [], queue: [] },
    "/settings/storage-health": { sections: [] },
    "/health": { system: { diskSpace: [] } },
    "/logs/problems": { problems: [] },
    "/logs?limit=30": { entries: [] },
  });
  await send("session");
  for (const [key, title] of [
    ["tasks", "Tasks"],
    ["storage", "Storage"],
    ["logs", "Logs"],
  ]) {
    const { head } = await open(send, "system/" + key);
    assert.equal(head[2], title);
  }
});
await test("profile secrets stay in the host and stale callbacks cannot rotate a key", async () => {
  let copied;
  const { send, calls } = fixture(
    {
      "/auth/sessions": { sessions: [] },
      "/users/me/identities": { hasLocalPassword: true, identities: [] },
      "/share-links": { links: [] },
      "/hub-link": { state: "none" },
      "/users/me/api-key": { apiKey: "private-demo" },
    },
    {
      copy: (value) => {
        copied = value;
      },
    },
  );
  await send("session");
  const { apply } = await open(send, "profile");
  assert.ok(!calls.some((c) => c.path.includes("api-key")));
  assert.ok(!(await apply("API key", "copy")).includes("private-demo"));
  assert.equal(copied, "private-demo");
  assert.match(await apply("API key", "yes"), /^error/);
  assert.ok(!calls.some((c) => c.path.endsWith("rotate")));
});
await test("a failed reauthentication cannot retry the privileged write", async () => {
  const { send, calls } = fixture(
    {
      "/settings": { integrations: {}, security: {} },
      "/users": [],
      "POST /settings": () => ({
        status: 401,
        data: { error: "reauth_required", methods: ["password"] },
      }),
      "POST /auth/reauth": () => ({ status: 401 }),
    },
    { secure: () => ({ currentPassword: "demo" }) },
  );
  await send("session");
  const { apply } = await open(send, "users");
  assert.match(await apply("Allow Aurral accounts", "yes"), /^error/);
  assert.equal(calls.filter((c) => c.method === "POST" && c.path === "/settings").length, 1);
});
await test("a connection test handles password fields outside the rendered page, without saving changes", async () => {
  const def = {
    label: "NZBGet",
    key: "nzbget",
    testConnection: true,
    defaults: { enabled: false },
    fields: [
      { key: "enabled", type: "toggle", label: "Enable" },
      { key: "url", type: "url", label: "Server URL" },
      { key: "password", type: "password", label: "Password" },
    ],
    validation: { required: ["url"] },
  };
  const { send, calls } = fixture(
    {
      "/settings/download-clients": { clients: { nzbget: def } },
      "/settings": { integrations: { nzbget: { password: "demo-marker" } } },
      "/settings/download-clients/nzbget/test": { ok: true },
    },
    { secure: () => ({ password: "entry" }) },
  );
  await send("session");
  const { apply, rows } = await open(send, "downloads/nzbget");
  assert.ok(!JSON.stringify(rows).includes("demo-marker"));
  const result = await apply("Test connection", "", {
    enabled: true,
    url: "http://127.0.0.1:9000",
    "set-password": true,
  });
  assert.match(result, /^notice/);
  assert.equal(calls.at(-1).body.password, "entry");
  assert.equal(calls.filter((c) => c.method === "POST").length, 1);
});
await test("administrative buttons dispatch to their specific endpoint only when pressed", async () => {
  const transfers = [];
  const { send, calls } = fixture(
    {
      "/settings": { dateTimeFormat: "browser" },
      "/health": { system: { database: {} }, discovery: {} },
      "/settings/tasks": { summary: {} },
      "/settings/storage-health": { sections: [] },
      "/logs/problems": { problems: [] },
      "/discover/clear": {},
      "/discover/refresh": {},
    },
    {
      transfer: (path, filename) => {
        transfers.push([path, filename]);
        return 200;
      },
    },
  );
  await send("session");
  const form = await open(send, "system");
  assert.deepEqual(transfers, []);
  assert.ok(calls.every((c) => c.method === "GET"));
  await form.apply("Download backup");
  await form.apply("Restore backup", "yes");
  assert.deepEqual(transfers, [
    ["/backup", "aurral-backup.zip"],
    ["/backup/restore", ""],
  ]);
  await form.apply("Clear cache", "yes");
  assert.deepEqual(
    calls.filter((c) => c.method === "POST").map((c) => c.path),
    ["/discover/clear"],
  );
});
await test("personal plugin fields are scoped to the plugin being saved", async () => {
  const plugins = ["one", "two"].map((id) => ({
    id,
    name: id,
    fields: [{ key: "note", label: "Note", type: "text" }],
    configuredSecrets: [],
    values: { note: id },
    placements: [],
  }));
  const { send, calls } = fixture(
    { "/plugins/personal": { plugins }, "/plugins/one/personal-settings": {} },
    {},
    false,
    ["pluginPersonalSettings"],
  );
  await send("session");
  const form = await open(send, "my-plugins");
  const values = Object.fromEntries(
    form.rows.filter((r) => r[0] === "input").map((r) => [r[4], r[3]]),
  );
  await form.apply("Save", "", values);
  assert.deepEqual(calls.find((c) => c.method === "PUT").body, {
    settings: { note: "one" },
    clearSecrets: [],
  });
});
await test("a destructive plugin action requires explicit confirmation", async () => {
  const { send, calls } = fixture({ "/plugins": { plugins: [{ id: "broken", manifest: null }] } });
  await send("session");
  const form = await open(send, "plugins/broken");
  assert.match(await form.apply("Remove"), /^error/);
  assert.ok(!calls.some((c) => c.method === "DELETE"));
});
