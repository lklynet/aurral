import { test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type RequestListener } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import zlib from "node:zlib";

import { http, isTransientNetworkError } from "../lib/http.ts";
import { useFakeClock } from "./helpers/fakeClock.ts";
import { blockedHosts } from "./offline-guard.ts";
import { requireFixture } from "./playlists/fixtures.ts";

useFakeClock();

async function listen(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    [Symbol.asyncDispose]: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("cross-origin redirects drop credential headers but same-origin redirects keep them", async () => {
  const seen: IncomingHttpHeaders[] = [];
  await using target = await listen((req, res) => {
    seen.push(req.headers);
    res.end("ok");
  });
  await using source = await listen((req, res) => {
    seen.push(req.headers);
    const location = req.url === "/start" ? "/same-origin" : `${target.origin}/elsewhere`;
    res.writeHead(302, { location }).end();
  });

  const response = await http.get(`${source.origin}/start`, {
    headers: {
      "X-Api-Key": "secret",
      "X-Gotify-Key": "gotify",
      "X-Plex-Token": "token",
      Accept: "text/plain",
    },
    basicAuth: { username: "user", password: "pass" },
  });

  assert.equal(response.data, "ok");
  assert.equal(seen.length, 3);
  for (const headers of seen.slice(0, 2)) {
    assert.equal(headers["x-api-key"], "secret");
    assert.equal(headers["x-gotify-key"], "gotify");
    assert.equal(headers["x-plex-token"], "token");
    assert.ok(headers.authorization);
  }
  const crossOrigin = requireFixture(seen[2]);
  assert.equal(crossOrigin["x-api-key"], undefined);
  assert.equal(crossOrigin["x-gotify-key"], undefined);
  assert.equal(crossOrigin["x-plex-token"], undefined);
  assert.equal(crossOrigin.authorization, undefined);
  assert.equal(crossOrigin.accept, "text/plain");
});

test("only Deezer hops omit the app user agent", async () => {
  const agents: (string | null)[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    agents.push(new Headers(init?.headers).get("user-agent"));
    return agents.length === 1
      ? Response.redirect("https://cdnt-preview.dzcdn.net/track.mp3")
      : new Response("ok");
  });

  await http.get("https://otherdeezer.com/clip");
  await http.get("https://api.deezer.com/track/1");
  assert.match(agents[0] ?? "", /^Aurral\//);
  assert.deepEqual(agents.slice(1), [null, null]);
});

test.each([
  "https://data.aurral.org/v1/artist/5b11f4ce-a62d-471e-81fc-a69a8278c7da",
  "https://musicbrainz.org/ws/2/artist/5b11f4ce-a62d-471e-81fc-a69a8278c7da",
])("tests never open a connection to the shared %s", async (url) => {
  const { host } = new URL(url);
  await assert.rejects(http.get(url), (error: Error) =>
    error.message.startsWith(`Tests never call ${host},`),
  );
  assert.equal(blockedHosts.get(host), undefined);
});

test("redirects stop with an error after five hops", async () => {
  let requests = 0;
  await using server = await listen((_req, res) => {
    requests += 1;
    res.writeHead(302, { location: `/hop-${requests}` }).end();
  });

  await assert.rejects(http.get(`${server.origin}/start`), { code: "TOO_MANY_REDIRECTS" });
  assert.equal(requests, 6);
});

test("five redirects still reach the final response", async () => {
  await using server = await listen((req, res) => {
    const hop = Number(req.url?.split("-")[1] ?? 0);
    if (hop < 5) res.writeHead(302, { location: `/hop-${hop + 1}` }).end();
    else res.end("done");
  });

  const response = await http.get(`${server.origin}/hop-0`);
  assert.equal(response.data, "done");
});

test("timeoutMs covers the wait for headers, and bodyTimeoutMs bounds the download", async () => {
  let finishBody = () => {};
  await using server = await listen((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"ok":');
    finishBody = () => res.end("true}");
    if (req.url === "/slow") setTimeout(finishBody, 2_000);
  });

  const slow = await http.get(`${server.origin}/slow`, { timeoutMs: 1_000, bodyTimeoutMs: 5_000 });
  assert.deepEqual(slow.data, { ok: true });

  await assert.rejects(
    http.get(`${server.origin}/stalled`, { timeoutMs: 1_000, bodyTimeoutMs: 5_000 }),
    { code: "TIMEOUT" },
  );
  finishBody();
});

test("a dropped connection is a transient network error, so callers retry it", async () => {
  await using server = await listen((req) => req.socket.destroy());

  await assert.rejects(http.get(`${server.origin}/drop`), (error) =>
    isTransientNetworkError(error),
  );
});

async function withEnvProxyMode<T>(fn: () => Promise<T>): Promise<T> {
  const saved = {
    NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY,
    NO_PROXY: process.env.NO_PROXY,
    no_proxy: process.env.no_proxy,
  };
  process.env.NODE_USE_ENV_PROXY = "1";
  process.env.NO_PROXY = "127.0.0.1";
  process.env.no_proxy = "127.0.0.1";
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("a truncated gzip body on node:http fails immediately instead of hanging", async () => {
  await using server = await listen((req, res) => {
    res.writeHead(200, { "content-encoding": "gzip" });
    res.flushHeaders();
    res.write(Buffer.from([0x1f, 0x8b, 0x08, 0x00]), () => req.socket.destroy());
  });

  await withEnvProxyMode(async () => {
    await assert.rejects(
      http.get(`${server.origin}/truncated-gzip`),
      (error) =>
        isTransientNetworkError(error) &&
        error instanceof Error &&
        error.message !== "socket hang up",
    );
  });
});

test("URLSearchParams sets form content-type on the node:http path", async () => {
  let receivedContentType: string | undefined;
  let receivedBody = "";
  await using server = await listen((req, res) => {
    receivedContentType = req.headers["content-type"];
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      receivedBody += chunk;
    });
    req.on("end", () => res.end("ok"));
  });

  await withEnvProxyMode(async () => {
    const response = await http.post(
      `${server.origin}/form`,
      new URLSearchParams({ username: "admin", password: "secret" }),
    );
    assert.equal(response.data, "ok");
    assert.equal(receivedContentType, "application/x-www-form-urlencoded;charset=UTF-8");
    assert.equal(receivedBody, "username=admin&password=secret");
  });
});

test("node:http decodes stacked content-encodings, skips null-body responses, and closes sockets on bad gzip", async () => {
  let resolveSocketClosed!: () => void;
  const socketClosed = new Promise<void>((resolve) => {
    resolveSocketClosed = resolve;
  });
  await using server = await listen((req, res) => {
    if (req.url === "/stacked") {
      const payload = zlib.brotliCompressSync(zlib.gzipSync(Buffer.from('{"ok":true}')));
      res.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": "gzip, br",
      });
      res.end(payload);
      return;
    }
    if (req.url === "/empty-304") {
      res.writeHead(304, { "content-encoding": "gzip" });
      res.end();
      return;
    }
    if (req.url === "/head-gzip" && req.method === "HEAD") {
      res.writeHead(200, { "content-encoding": "gzip" });
      res.end();
      return;
    }
    if (req.url === "/corrupt-gzip") {
      req.socket.once("close", resolveSocketClosed);
      res.writeHead(200, { "content-encoding": "gzip" });
      res.flushHeaders();
      res.write(Buffer.from("not-valid-gzip-data"));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await withEnvProxyMode(async () => {
    const stacked = await http.get(`${server.origin}/stacked`);
    assert.deepEqual(stacked.data, { ok: true });

    const notModified = await http.get(`${server.origin}/empty-304`, {
      okStatus: (status) => status === 304,
    });
    assert.equal(notModified.status, 304);
    assert.equal(notModified.data, "");

    const head = await http.request(`${server.origin}/head-gzip`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.data, "");

    await assert.rejects(http.get(`${server.origin}/corrupt-gzip`));
    await socketClosed;
  });

  const upgradeServer = createTcpServer((socket) => {
    socket.once("data", () => {
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
      );
    });
  });
  await new Promise<void>((resolve) => upgradeServer.listen(0, "127.0.0.1", resolve));
  const upgradePort = (upgradeServer.address() as AddressInfo).port;
  try {
    await withEnvProxyMode(async () => {
      await assert.rejects(http.get(`http://127.0.0.1:${upgradePort}/upgrade`));
    });
  } finally {
    await new Promise<void>((resolve) => upgradeServer.close(() => resolve()));
  }
});
