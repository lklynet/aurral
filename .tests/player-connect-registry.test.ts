import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  CONNECT_COMMAND_RATE_MAX,
  PLAYER_CONNECT_VERSION,
  type ConnectPlayerState,
  type PlayerConnectChannelPayload,
} from "../lib/playerConnect.ts";
import { createPlayerConnectRegistry } from "../backend/services/playerConnectService.ts";

type Delivered = { clientId: string; payload: PlayerConnectChannelPayload };

function makeState(overrides: Partial<ConnectPlayerState> = {}): ConnectPlayerState {
  return {
    revision: 1,
    queueIncluded: true,
    queue: [],
    playbackOrder: [],
    currentIndex: -1,
    currentTrack: null,
    source: null,
    isPlaying: false,
    isStarting: false,
    isLoading: false,
    position: 0,
    duration: 0,
    volume: 0.7,
    muted: false,
    canSetVolume: true,
    isShuffleEnabled: false,
    repeatMode: "off",
    outputLabel: null,
    playbackError: null,
    updatedAt: 0,
    ...overrides,
  };
}

function setupRegistry() {
  const sent: Delivered[] = [];
  const registry = createPlayerConnectRegistry((clientId, payload) => {
    sent.push({ clientId, payload });
    return true;
  });
  return { registry, sent };
}

test("roster disambiguates duplicate names and isolates different user accounts", () => {
  const { registry, sent } = setupRegistry();

  registry.handleMessage("ws_1", 10, {
    type: "player_hello",
    version: PLAYER_CONNECT_VERSION,
    writerId: "w-1",
    name: "Chrome on Mac",
    kind: "web",
    canSetVolume: true,
    outputLabel: null,
  });
  registry.handleMessage("ws_2", 10, {
    type: "player_hello",
    version: PLAYER_CONNECT_VERSION,
    writerId: "w-2",
    name: "Chrome on Mac",
    kind: "web",
    canSetVolume: true,
    outputLabel: "Studio Monitors",
  });
  registry.handleMessage("ws_other", 20, {
    type: "player_hello",
    version: PLAYER_CONNECT_VERSION,
    writerId: "w-other",
    name: "Safari on iPhone",
    kind: "mobile",
    canSetVolume: false,
    outputLabel: null,
  });

  const user10 = registry.getDevicesForUser(10);
  assert.deepEqual(
    user10.map((entry) => [entry.clientId, entry.name, entry.outputLabel]),
    [
      ["ws_1", "Chrome on Mac (1)", null],
      ["ws_2", "Chrome on Mac (2)", "Studio Monitors"],
    ],
  );
  assert.deepEqual(
    registry.getDevicesForUser(20).map((entry) => entry.clientId),
    ["ws_other"],
  );

  sent.length = 0;
  registry.handleMessage("ws_other", 20, {
    type: "player_attach",
    targetClientId: "ws_1",
  });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    clientId: "ws_other",
    payload: { type: "player_detached", targetClientId: "ws_1", reason: "offline" },
  });

  sent.length = 0;
  registry.handleMessage("ws_other", 20, {
    type: "player_command",
    requestId: "r-cross",
    targetClientId: "ws_1",
    command: { type: "pause" },
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.clientId, "ws_other");
  assert.equal(sent[0]?.payload.type, "player_command_result");
  if (sent[0]?.payload.type === "player_command_result") {
    assert.equal(sent[0].payload.ok, false);
  }
});

test("attach relays state only to attached peers and disconnect fails pending commands", () => {
  const { registry, sent } = setupRegistry();

  registry.handleMessage("desktop", 1, {
    type: "player_hello",
    version: PLAYER_CONNECT_VERSION,
    writerId: "desk-1",
    name: "Aurral on Mac",
    kind: "desktop",
    canSetVolume: true,
    outputLabel: "USB DAC",
  });
  registry.handleMessage("phone", 1, {
    type: "player_hello",
    version: PLAYER_CONNECT_VERSION,
    writerId: "phone-1",
    name: "Safari on iPhone",
    kind: "mobile",
    canSetVolume: false,
    outputLabel: null,
  });
  registry.handleMessage("idle_tab", 1, {
    type: "player_hello",
    version: PLAYER_CONNECT_VERSION,
    writerId: "tab-1",
    name: "Chrome on Linux",
    kind: "web",
    canSetVolume: true,
    outputLabel: null,
  });

  sent.length = 0;
  registry.handleMessage("phone", 1, {
    type: "player_attach",
    targetClientId: "desktop",
  });
  assert.deepEqual(sent, [
    { clientId: "desktop", payload: { type: "player_state_request", reason: "attach" } },
  ]);

  sent.length = 0;
  registry.handleMessage("desktop", 1, {
    type: "player_state",
    state: makeState({
      repeatMode: "smart",
      isPlaying: true,
      position: 42,
      duration: 200,
      currentIndex: 0,
      currentTrack: {
        entryId: "e1",
        id: "t1",
        title: "Nude",
        artist: "Radiohead",
        album: "In Rainbows",
        src: "/api/library/stream/1/1",
        artwork: null,
      },
    }),
  });

  const stateDeliveries = sent.filter((item) => item.payload.type === "player_state");
  const stateMessage = stateDeliveries[0]?.payload;
  assert.ok(stateMessage?.type === "player_state");
  assert.equal(stateMessage.state.repeatMode, "smart");
  assert.deepEqual(
    stateDeliveries.map((item) => item.clientId),
    ["phone"],
  );

  sent.length = 0;
  registry.handleMessage("phone", 1, {
    type: "player_command",
    requestId: "req-move",
    targetClientId: "desktop",
    command: { type: "export_snapshot" },
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.clientId, "desktop");
  assert.equal(sent[0]?.payload.type, "player_command");

  // Spoofed reply from another client is ignored.
  sent.length = 0;
  registry.handleMessage("idle_tab", 1, {
    type: "player_command_result",
    requestId: "req-move",
    toClientId: "phone",
    ok: true,
  });
  assert.equal(sent.length, 0);

  // Target drops mid-command: pending command fails and attached controller detaches.
  registry.handleDisconnect("desktop");
  const resultToPhone = sent.find(
    (item) => item.clientId === "phone" && item.payload.type === "player_command_result",
  );
  const detachToPhone = sent.find(
    (item) => item.clientId === "phone" && item.payload.type === "player_detached",
  );
  assert.ok(resultToPhone && resultToPhone.payload.type === "player_command_result");
  assert.equal(resultToPhone.payload.ok, false);
  assert.ok(detachToPhone && detachToPhone.payload.type === "player_detached");
  assert.equal(detachToPhone.payload.reason, "offline");
});

test("a long album or track label cannot block a playback transfer", () => {
  const { registry, sent } = setupRegistry();
  for (const id of ["desktop", "phone"]) {
    registry.handleMessage(id, 1, {
      type: "player_hello",
      version: PLAYER_CONNECT_VERSION,
      writerId: id,
      name: id,
      kind: "web",
      canSetVolume: true,
      outputLabel: null,
    });
  }
  const album = "a".repeat(444);
  const source = { type: "album", id: 1, label: album };
  const track = {
    entryId: "e1",
    id: "t1",
    title: "t".repeat(299) + "🎵",
    artist: "b".repeat(301),
    album,
    src: "/api/library/stream/1/1",
    artwork: null,
    queueSource: source,
  };
  const snapshot = {
    queue: [track],
    playbackOrder: [0],
    currentIndex: 0,
    position: 42,
    isShuffleEnabled: false,
    repeatMode: "off",
    source,
    autoplay: true,
  };
  const accepted = registry.handleMessage("desktop", 1, {
    type: "player_command",
    requestId: "move",
    targetClientId: "phone",
    command: { type: "transfer_in", snapshot },
  });
  assert.equal(accepted, true);
  const delivery = sent.at(-1);
  assert.equal(delivery?.clientId, "phone");
  const payload = delivery?.payload;
  assert.ok(payload?.type === "player_command" && payload.command.type === "transfer_in");
  const label = "a".repeat(200);
  assert.deepEqual(payload.command.snapshot, {
    ...snapshot,
    source: { ...source, label },
    queue: [
      {
        ...track,
        title: "t".repeat(299),
        artist: "b".repeat(300),
        album: "a".repeat(300),
        queueSource: { ...source, label },
      },
    ],
  });
});

test("a long favorite id cannot block a playback transfer", () => {
  const { registry, sent } = setupRegistry();
  for (const id of ["desktop", "phone"]) {
    registry.handleMessage(id, 1, {
      type: "player_hello",
      version: PLAYER_CONNECT_VERSION,
      writerId: id,
      name: id,
      kind: "web",
      canSetVolume: true,
      outputLabel: null,
    });
  }
  const flowSongId = (title: string) =>
    `flow-song:7fbe666d-7795-40ce-9020-55cbb1c95367:title:${encodeURIComponent(`phosphorescent|${title}`)}`;
  const favoriteId = flowSongId("my dove, my lamb (live at st. pancras church)");
  assert.ok(favoriteId.length > 128);
  const track = {
    entryId: "e1",
    id: "t1",
    title: "My Dove, My Lamb (Live at St. Pancras Church)",
    artist: "Phosphorescent",
    album: "",
    src: "/api/library/stream/1/1",
    artwork: null,
    favoriteId,
  };
  const snapshot = {
    queue: [track, { ...track, entryId: "e2", favoriteId: flowSongId("a".repeat(1000)) }],
    playbackOrder: [0, 1],
    currentIndex: 0,
    position: 0,
    isShuffleEnabled: false,
    repeatMode: "off",
    source: null,
    autoplay: true,
  };
  const accepted = registry.handleMessage("desktop", 1, {
    type: "player_command",
    requestId: "move",
    targetClientId: "phone",
    command: { type: "transfer_in", snapshot },
  });
  assert.equal(accepted, true);
  const payload = sent.at(-1)?.payload;
  assert.ok(payload?.type === "player_command" && payload.command.type === "transfer_in");
  assert.deepEqual(
    payload.command.snapshot.queue.map((entry) => entry.favoriteId),
    [favoriteId, null],
  );
});

test("command rate limit rejects burst floods cleanly", () => {
  const { registry, sent } = setupRegistry();

  registry.handleMessage("a", 5, {
    type: "player_hello",
    version: PLAYER_CONNECT_VERSION,
    writerId: "w-a",
    name: "Phone",
    kind: "mobile",
    canSetVolume: false,
    outputLabel: null,
  });
  registry.handleMessage("b", 5, {
    type: "player_hello",
    version: PLAYER_CONNECT_VERSION,
    writerId: "w-b",
    name: "Desktop",
    kind: "desktop",
    canSetVolume: true,
    outputLabel: null,
  });

  sent.length = 0;
  for (let i = 0; i < CONNECT_COMMAND_RATE_MAX; i += 1) {
    registry.handleMessage("a", 5, {
      type: "player_command",
      requestId: `ok-${i}`,
      targetClientId: "b",
      command: { type: "toggle_mute" },
    });
  }
  assert.equal(
    sent.filter((entry) => entry.clientId === "b" && entry.payload.type === "player_command")
      .length,
    CONNECT_COMMAND_RATE_MAX,
  );

  sent.length = 0;
  registry.handleMessage("a", 5, {
    type: "player_command",
    requestId: "over-limit",
    targetClientId: "b",
    command: { type: "toggle_mute" },
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.clientId, "a");
  assert.equal(sent[0]?.payload.type, "player_command_result");
  if (sent[0]?.payload.type === "player_command_result") {
    assert.equal(sent[0].payload.ok, false);
  }

  sent.length = 0;
  registry.resendRosterForClient("a", 5);
  assert.equal(sent.length, 1);
  const rosterMsg = sent[0];
  assert.equal(rosterMsg?.clientId, "a");
  assert.equal(rosterMsg?.payload.type, "player_roster");
  if (rosterMsg?.payload.type === "player_roster") {
    assert.deepEqual(
      rosterMsg.payload.devices.map((device) => device.clientId),
      ["a", "b"],
    );
  }
});

test("dropped queue-bearing state promotes the next update to full queue once buffer drains", () => {
  const sent: Delivered[] = [];
  let acceptPeer = false;
  const registry = createPlayerConnectRegistry((clientId, payload) => {
    if (clientId === "phone" && !acceptPeer) return false;
    sent.push({ clientId, payload });
    return true;
  });

  registry.handleMessage("desktop", 1, {
    type: "player_hello",
    version: PLAYER_CONNECT_VERSION,
    writerId: "desk-1",
    name: "Desktop",
    kind: "desktop",
    canSetVolume: true,
    outputLabel: null,
  });
  registry.handleMessage("phone", 1, {
    type: "player_hello",
    version: PLAYER_CONNECT_VERSION,
    writerId: "phone-1",
    name: "Phone",
    kind: "mobile",
    canSetVolume: false,
    outputLabel: null,
  });
  registry.handleMessage("phone", 1, { type: "player_attach", targetClientId: "desktop" });

  sent.length = 0;
  const track = {
    entryId: "e1",
    id: "t1",
    title: "Reckoner",
    artist: "Radiohead",
    album: "In Rainbows",
    src: "/library/stream/1/1",
    artwork: null,
  };
  registry.handleMessage("desktop", 1, {
    type: "player_state",
    state: makeState({
      revision: 2,
      queueIncluded: true,
      queue: [track],
      playbackOrder: [0],
      currentIndex: 0,
      currentTrack: track,
    }),
  });
  assert.equal(
    sent.filter((item) => item.clientId === "phone" && item.payload.type === "player_state").length,
    0,
  );

  acceptPeer = true;
  registry.handleMessage("desktop", 1, {
    type: "player_state",
    state: makeState({
      revision: 2,
      queueIncluded: false,
      queue: undefined,
      playbackOrder: undefined,
      currentIndex: 0,
      currentTrack: track,
      position: 15,
    }),
  });

  const synced = sent.find(
    (item) => item.clientId === "phone" && item.payload.type === "player_state",
  );
  assert.ok(synced && synced.payload.type === "player_state");
  assert.equal(synced.payload.state.queueIncluded, true);
  assert.equal(synced.payload.state.queue?.length, 1);
  assert.equal(synced.payload.state.position, 15);
  registry.clear();
});
