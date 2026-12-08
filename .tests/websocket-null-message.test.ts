import { testWebSocketClient } from "./helpers/userFixtures.ts";
import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";

test("a JSON null message is not reported as a parse failure", async () => {
  const { websocketService } = await import("../backend/services/websocketService.ts");
  const { logger } = await import("../backend/services/logger.ts");
  const error = vi.spyOn(logger, "error").mockImplementation(() => {});
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
  websocketService.handleMessage(
    testWebSocketClient(1, [], () => {}),
    Buffer.from("null"),
  );
  assert.equal(error.mock.calls.length, 0);
  assert.equal(warn.mock.calls.length, 1);
});

test("sendIdleHeartbeats sends pong frames only to idle clients", async () => {
  const { websocketService, SERVER_HEARTBEAT_INTERVAL_MS } =
    await import("../backend/services/websocketService.ts");
  const idleMessages: string[] = [];
  const activeMessages: string[] = [];
  const idleClient = testWebSocketClient(101, ["status"], (msg) => idleMessages.push(msg));
  const activeClient = testWebSocketClient(102, ["status"], (msg) => activeMessages.push(msg));
  idleClient.lastSentAt = 1_000;
  activeClient.lastSentAt = 25_000;

  websocketService.clients.add(idleClient);
  websocketService.clients.add(activeClient);
  try {
    const sent = websocketService.sendIdleHeartbeats(
      1_000 + SERVER_HEARTBEAT_INTERVAL_MS,
      SERVER_HEARTBEAT_INTERVAL_MS,
    );
    assert.equal(sent, 1);
    assert.equal(activeMessages.length, 0);
    assert.equal(idleMessages.length, 1);
    assert.deepEqual(JSON.parse(idleMessages[0]!), {
      type: "pong",
      timestamp: 1_000 + SERVER_HEARTBEAT_INTERVAL_MS,
    });
    assert.equal(idleClient.lastSentAt, 1_000 + SERVER_HEARTBEAT_INTERVAL_MS);
  } finally {
    websocketService.clients.delete(idleClient);
    websocketService.clients.delete(activeClient);
  }
});
