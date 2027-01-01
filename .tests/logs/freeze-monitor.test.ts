import assert from "node:assert/strict";
import { createServer } from "node:http";
import { afterAll, test } from "vite-plus/test";
import {
  cleanupIsolatedState,
  listeningAddress,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [isolatedState, { startFreezeMonitor }] = await setupIsolatedBackend(
  "freeze-monitor",
  () => import("../../backend/services/freezeMonitor.ts"),
);

afterAll(() => cleanupIsolatedState(isolatedState));

test("logs how long the server froze and which request it worked on, without its secrets", async () => {
  const server = createServer((_req, res) => {
    const until = Date.now() + 150;
    while (Date.now() < until);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  let stop = () => {};
  const warned = new Promise<unknown[]>((resolve) => {
    stop = startFreezeMonitor(server, {
      checkEveryMs: 10,
      frozenMs: 100,
      log: { warn: (...entry: unknown[]) => resolve(entry) },
    });
  });
  try {
    const { port } = listeningAddress(server);
    await fetch(`http://127.0.0.1:${port}/api/shares/abcdefghijklmnopqrstuvwxyz?p=secret`);
    const [category, message, data] = await warned;
    assert.equal(category, "system");
    assert.match(String(message), /^Aurral froze for 0\.\d seconds$/);
    assert.ok(data && typeof data === "object" && "requests" in data && "memoryMb" in data);
    assert.deepEqual(data.requests, ["GET /api/shares/***"]);
  } finally {
    stop();
    server.close();
  }
});
