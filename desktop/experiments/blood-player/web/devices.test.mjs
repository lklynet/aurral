import assert from "node:assert/strict";
import test from "node:test";
import "./client.js";
import "./api.js";
import "./devices.js";
import {
  MAX_CONNECT_QUEUE_ENTRIES,
  MAX_CONNECT_MESSAGE_BYTES,
  PLAYER_CONNECT_VERSION,
} from "../../../../lib/playerConnect.ts";
globalThis.AurralShared = {
  MAX_CONNECT_QUEUE_ENTRIES,
  MAX_CONNECT_MESSAGE_BYTES,
  PLAYER_CONNECT_VERSION,
  detectDeviceIdentity: () => ({ name: "Web test", kind: "web", canSetVolume: true }),
  interpolatePosition: (position) => position,
};
const { create, mediaPath, fits } = globalThis.AurralDevices;
const { line } = globalThis.AurralClient;
const track = (id, title = "Track " + id) =>
  line(id, 42, 200000, title, "Artist", "Album", 0, "", "", "", "/library/stream/42/" + id);
const snapshot = (pos, rows) =>
  [
    line(
      pos,
      "tracks",
      25000,
      700,
      false,
      false,
      "Source",
      "tracks",
      0,
      0,
      false,
      "",
      "",
      "5",
      "user",
      "server",
      15,
      true,
      false,
      false,
      true,
    ),
    ...rows,
  ].join("\n");
function session() {
  const sent = [],
    events = [];
  const d = create({ writer: "Web abc", send: (m) => sent.push(m), emit: (m) => events.push(m) });
  d.connected();
  const inbound = (command) =>
    d.receive({ type: "player_command", command, requestId: "r1", fromClientId: "other" });
  return { d, sent, events, inbound };
}
test("a Connect message never transfers session data or untrusted streams", () => {
  for (const path of [
    "https://bad.invalid/api/library/stream/42/2",
    "//example.org/",
    "/playlists/stream/42?token=x",
    "/library/stream/42/%2e%2E/1",
    "/library/stream/42/%2e%2e%2f..",
    "/library/stream/42/%5c",
    "/previews?q=music&%74oken=x",
    "/api/library/stream/1/2\n3",
  ])
    assert.equal(mediaPath(path), null);
  assert.equal(mediaPath("/api/library/stream/1/2"), "/library/stream/1/2");
  const { d, sent, events, inbound } = session();
  d.update(snapshot(0, [track(1)]));
  assert.ok(!JSON.stringify(sent).includes("server"));
  inbound({
    type: "transfer_in",
    snapshot: { currentIndex: 0, queue: [{ src: "/library/stream/42/5?token=xx" }] },
  });
  assert.equal(sent.at(-1).ok, false);
  assert.ok(!events.some((e) => e.startsWith("incoming")));
});
test("large queues retain a bounded centered window and distinct entries for duplicate recordings", () => {
  const { d, sent } = session();
  const rows = Array.from({ length: 3000 }, (_, i) => track(i % 3, "音楽🎵".repeat(35)));
  d.update(snapshot(1450, rows));
  const { state } = sent.at(-1);
  assert.ok(fits(sent.at(-1)));
  assert.ok(Buffer.byteLength(JSON.stringify(sent.at(-1))) <= MAX_CONNECT_MESSAGE_BYTES);
  assert.equal(state.currentIndex + state.windowStart, 1450);
  assert.equal(new Set(state.queue.map((t) => t.entryId)).size, state.queue.length);
  d.update(snapshot(1451, rows));
  assert.equal(sent.at(-1).state.revision, state.revision);
  assert.equal(sent.at(-1).state.currentTrack.entryId, state.queue[state.currentIndex + 1].entryId);
  d.update(snapshot(1451, rows));
  assert.equal(sent.at(-1).state.queueIncluded, false);
});
test("remote edits target the matching revision and never reorder outside the visible window", () => {
  const { d, inbound, sent, events } = session();
  d.update(
    snapshot(
      0,
      [1, 2, 3, 4].map((id) => track(id)),
    ),
  );
  const { state } = sent.at(-1);
  const ids = state.queue.map((t) => t.entryId);
  inbound({ type: "remove_entry", revision: state.revision + 1, entryId: ids[1] });
  assert.equal(sent.at(-1).ok, false);
  inbound({ type: "reorder_upcoming", entryIds: [ids[2], ids[2]] });
  assert.equal(sent.at(-1).ok, false);
  inbound({ type: "reorder_upcoming", entryIds: [ids[2], ids[1]] });
  assert.equal(events.at(-1), "incoming\tr1\nreorder_upcoming\t2\t1");
  d.command("ack\tr1\ttrue");
  assert.equal(sent.at(-1).toClientId, "other");
  assert.equal(sent.at(-1).ok, true);
});
test("a late move result cannot delete a new queue or attach after losing the connection", () => {
  const { d, sent, events } = session();
  d.update(snapshot(0, [track(1)]));
  d.command("select\tmove\tother");
  const reply = {
    type: "player_command_result",
    fromClientId: "other",
    requestId: sent.at(-1).requestId,
    ok: true,
  };
  d.update(snapshot(0, [track(2)]));
  d.receive(reply);
  assert.ok(!events.includes("moved"));
  d.command("select\tmove\tother");
  const requestId = sent.at(-1).requestId;
  d.disconnected();
  d.receive({ ...reply, requestId });
  assert.ok(!events.includes("moved"));
});
