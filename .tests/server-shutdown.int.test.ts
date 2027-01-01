import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import { test } from "vite-plus/test";

import {
  cleanupIsolatedState,
  setupIsolatedBackend,
  startServerProcess,
} from "./helpers/backendTestHarness.ts";

const [isolatedState] = await setupIsolatedBackend("server-shutdown");

test("the server stops while a connection is still in use", async () => {
  const server = await startServerProcess();
  // The body never finishes, so the server can't close this by itself. A paused song does the same.
  const client = net.connect(server.port, "127.0.0.1");
  client.on("error", () => {});
  try {
    client.write(
      "POST /api/auth/login HTTP/1.1\r\nHost: aurral\r\nContent-Type: application/json\r\n" +
        "Content-Length: 100\r\nExpect: 100-continue\r\n\r\n",
    );
    await once(client, "data");

    await server.stop();

    assert.equal(server.child.signalCode, null, "the server had to be killed");
    assert.equal(server.child.exitCode, 0);
  } finally {
    client.destroy();
    await server.stop();
    await cleanupIsolatedState(isolatedState);
  }
});
