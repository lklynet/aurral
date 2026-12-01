import assert from "node:assert/strict";
import { afterEach, test, vi } from "vite-plus/test";
import {
  forgetServer,
  normalizeAddress,
  readServers,
  saveServer,
} from "../../frontend/src/utils/server.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

test("a server address keeps its base path and refuses what a crafted pair link could hide", () => {
  vi.stubGlobal("location", { protocol: "https:" });
  for (const [input, expected] of [
    ["music.example.com", "https://music.example.com"],
    [" https://music.example.com/aurral/ ", "https://music.example.com/aurral"],
    ["https://aurral.tail1234.ts.net:8443?x=1#y", "https://aurral.tail1234.ts.net:8443"],
    ["http://192.168.1.20:3001", null],
    ["https://user:pass@music.example.com", null],
    ["https://music.example.com@evil.example", null],
    ["javascript://music.example.com", null],
  ] as const) {
    assert.equal(normalizeAddress(input), expected, input);
  }
});

test("a page that isn't HTTPS can reach a plain HTTP server, like a local test page or the desktop app", () => {
  for (const protocol of ["http:", "aurral:"]) {
    vi.stubGlobal("location", { protocol });
    assert.equal(
      normalizeAddress("http://192.168.1.20:3001"),
      "http://192.168.1.20:3001",
      protocol,
    );
  }
});

test("forgetting the active server moves to a signed-in one, or else to the one left, like this computer", () => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
  });
  const here = { address: "http://127.0.0.1:2875", token: "", username: "" };
  const home = { address: "https://home.aurral.dev", token: "home", username: "lee" };
  const lan = { address: "http://192.168.1.20:2875", token: "lan", username: "lee" };

  store.set("aurral.servers", JSON.stringify({ active: lan.address, servers: [here, home, lan] }));
  forgetServer(lan.address);
  assert.deepEqual(readServers(), { active: home.address, servers: [here, home] });

  store.set("aurral.servers", JSON.stringify({ active: lan.address, servers: [here, lan] }));
  forgetServer(lan.address);
  assert.deepEqual(readServers(), { active: here.address, servers: [here] });
});

test("saveServer deduplicates Connect servers when switching between LAN and connectUrl", () => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
  });

  saveServer({
    address: "http://192.168.1.40:2875",
    token: "tok-1",
    username: "lee",
    name: "Home NAS",
    instanceId: "inst-home",
    connectUrl: "https://home.aurral.dev",
    lanHints: ["http://192.168.1.40:2875"],
  });
  saveServer({
    address: "https://home.aurral.dev",
    token: "tok-2",
    username: "lee",
    name: "Home NAS",
    instanceId: "inst-home",
    connectUrl: "https://home.aurral.dev",
    lanHints: ["http://192.168.1.40:2875"],
  });

  assert.deepEqual(readServers(), {
    active: "https://home.aurral.dev",
    servers: [
      {
        address: "https://home.aurral.dev",
        token: "tok-2",
        username: "lee",
        name: "Home NAS",
        instanceId: "inst-home",
        connectUrl: "https://home.aurral.dev",
        lanHints: ["http://192.168.1.40:2875"],
      },
    ],
  });
});
