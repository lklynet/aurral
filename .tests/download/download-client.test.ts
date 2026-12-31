import { listeningAddress } from "../helpers/backendTestHarness.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { testUser } from "../helpers/userFixtures.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "vite-plus/test";
import { downloadClientRegistry } from "../../backend/services/download/downloadClientSettings.ts";
import { SlskdClient } from "../../backend/services/slskdClient.ts";

test("download client registry selects built-in adapters by key", () => {
  assert.equal(downloadClientRegistry.get("slskd")?.key, "slskd");
  assert.equal(downloadClientRegistry.get("unknown"), null);
  assert.ok(downloadClientRegistry.getAll().length >= 5);
});

test("slskd treats an explicitly disabled adapter as unconfigured", () => {
  const client = new SlskdClient({
    enabled: false,
    url: "http://slskd.local",
    apiKey: "test-key",
  });

  assert.equal(client.isConfigured(), false);
  client.updateConfig({ url: "http://slskd.local", apiKey: "test-key" });
  assert.equal(client.isConfigured(), true);
});

test("slskd test connection requires a URL but not an API key", async () => {
  const missingUrl = new SlskdClient({ enabled: true });
  const missingUrlResult = await missingUrl.testConnection({ force: true });
  assert.equal(missingUrlResult.configured, false);
  assert.equal(missingUrlResult.message, "slskd URL is required");

  const urlOnly = new SlskdClient({ enabled: true, url: "http://127.0.0.1:1" });
  const urlOnlyResult = await urlOnly.testConnection({ force: true });
  assert.equal(urlOnlyResult.configured, true);
  assert.equal(urlOnlyResult.ok, false);
});

test("slskd omits the X-API-KEY header when no API key is set", async () => {
  const headers: (string | string[] | undefined)[] = [];
  const server = createServer((req, res) => {
    headers.push(req.headers["x-api-key"]);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        server: { state: "Connected", isConnected: true },
        directories: {},
      }),
    );
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = listeningAddress(server);
    const url = `http://127.0.0.1:${port}`;

    const urlOnly = new SlskdClient({ enabled: true, url });
    assert.equal((await urlOnly.testConnection({ force: true })).ok, true);

    const withKey = new SlskdClient({ enabled: true, url, apiKey: "secret-key" });
    assert.equal((await withKey.testConnection({ force: true })).ok, true);

    assert.deepEqual(headers.slice(0, 2), [undefined, undefined]);
    assert.deepEqual(headers.slice(2, 4), ["secret-key", "secret-key"]);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("download client test routes validate transient URLs", async () => {
  const { api } = await import("../../backend/routes/api.ts");
  const app = signedInAs(testUser(1, { role: "admin" })).route("/", api);

  const response = await app.request("/settings/download-clients/nzbget/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: "http://169.254.169.254" }),
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: "Connection failed",
    message: "Server URL: Target host is blocked",
  });
});
