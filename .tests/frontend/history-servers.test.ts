import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import { historyServerVisible } from "../../frontend/src/pages/Settings/sections/listening/HistoryServers.tsx";

test("Navidrome and Jellyfin stay visible without server settings permission", () => {
  for (const provider of ["navidrome", "jellyfin"] as const) {
    assert.equal(historyServerVisible(provider, { connected: false }), true);
  }
});

test("Plex stays hidden until its server or the user's history is connected", () => {
  assert.equal(historyServerVisible("plex", { connected: false }), false);
  assert.equal(historyServerVisible("plex", { connected: false, plexServerConnected: true }), true);
  assert.equal(historyServerVisible("plex", { connected: true }), true);
  assert.equal(historyServerVisible("plex", { connected: false, canConnectServer: true }), true);
});
