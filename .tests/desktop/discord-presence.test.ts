import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "vite-plus/test";
import {
  buildDiscordActivity,
  isDiscordArtworkUrl,
  type DiscordActivity,
} from "../../desktop/src/discordActivity.ts";
import {
  DiscordArtwork,
  findDiscordCover,
  isDiscordCoverUrl,
  sameDiscordArtist,
} from "../../desktop/src/discordArtwork.ts";
import { createDesktopSettings } from "../../desktop/src/desktopSettings.ts";
import { DiscordPresence, discordSocketPaths } from "../../desktop/src/discordPresence.ts";
import { isRecord } from "../../lib/isRecord.ts";

const COVER = "https://is1-ssl.mzstatic.com/image/thumb/Music/600x600bb.jpg";
const CAA_COVER = "https://coverartarchive.org/release-group/abc/front-500";

const withTimeout = <T>(promise: Promise<T>, ms = 4_000) =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for Discord IPC")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

const frame = (opcode: number, value: unknown) => {
  const data = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(8);
  header.writeUInt32LE(opcode, 0);
  header.writeUInt32LE(data.length, 4);
  return Buffer.concat([header, data]);
};

const createFakeDiscord = async () => {
  const address =
    process.platform === "win32"
      ? `\\\\.\\pipe\\aurral-discord-${process.pid}-${randomUUID()}`
      : path.join(os.tmpdir(), `aurral-discord-${process.pid}-${randomUUID()}.sock`);
  const activities: (DiscordActivity | null)[] = [];
  const waiters: ((activity: DiscordActivity | null) => void)[] = [];
  const sockets = new Set<net.Socket>();
  let markReady = () => {};

  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });

  const pushActivity = (activity: DiscordActivity | null) => {
    const waiter = waiters.shift();
    if (waiter) waiter(activity);
    else activities.push(activity);
  };

  const nextActivity = () => {
    if (activities.length > 0) {
      return Promise.resolve(activities.shift() ?? null);
    }
    return new Promise<DiscordActivity | null>((resolve) => waiters.push(resolve));
  };

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);

    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      while (buffer.length >= 8) {
        const opcode = buffer.readUInt32LE(0);
        const length = buffer.readUInt32LE(4);
        if (buffer.length < 8 + length) return;
        const data = buffer.subarray(8, 8 + length);
        buffer = buffer.subarray(8 + length);

        let message: unknown;
        try {
          message = JSON.parse(data.toString());
        } catch {
          return;
        }
        if (!isRecord(message)) continue;

        if (opcode === 0) {
          markReady();
          socket.write(frame(1, { cmd: "DISPATCH", evt: "READY" }));
        } else if (opcode === 1) {
          const args = isRecord(message.args) ? message.args : null;
          const activity = args?.activity ?? null;
          pushActivity(activity as DiscordActivity | null);
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(address, () => {
      server.off("error", onError);
      resolve();
    });
  });

  return {
    address,
    ready,
    nextActivity,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (process.platform !== "win32") fs.rmSync(address, { force: true });
    },
  };
};

test("builds a listening activity with cover art and a stable timer", () => {
  const now = Date.UTC(2026, 0, 1, 12, 0, 0);
  const activity = buildDiscordActivity(
    {
      title: "Bluebird",
      artist: "One Self",
      album: "Hôtel Costes 9",
      playing: true,
      positionMs: 65_000,
      durationMs: 245_000,
    },
    COVER,
    now,
  );

  assert.ok(activity);
  assert.equal(activity.type, 2);
  assert.equal(activity.details, "Bluebird");
  assert.equal(activity.state, "One Self");
  assert.deepEqual(activity.timestamps, {
    start: now / 1000 - 65,
    end: now / 1000 + 180,
  });
  assert.deepEqual(activity.assets, { large_image: COVER, large_text: "Hôtel Costes 9" });
});

test("paused playback has no timer and keeps one-character fields visible", () => {
  const activity = buildDiscordActivity(
    {
      title: "A",
      artist: "B",
      playing: false,
      positionMs: 10_000,
      durationMs: 200_000,
    },
    undefined,
  );

  assert.equal(activity?.details, "A\u200b");
  assert.equal(activity?.state, "B\u200b");
  assert.equal(activity?.timestamps, undefined);
  assert.equal(activity?.assets, undefined);
});

test("long text is capped and unsafe artwork URLs are ignored", () => {
  const activity = buildDiscordActivity(
    { title: "x".repeat(140), artist: "Artist", playing: true },
    "http://127.0.0.1:2875/api/library/albums/1/cover",
  );

  assert.equal(activity?.details?.length, 128);
  assert.equal(activity?.assets, undefined);
  assert.equal(isDiscordArtworkUrl("https://img.aurral.org/artist/abc.webp"), true);
  assert.equal(
    isDiscordArtworkUrl(
      "https://caa.aurral.org/release/90ddfa72-e8c5-4f13-b021-5bd022fdab61/42063668060-500.jpg",
    ),
    true,
  );
  assert.equal(isDiscordArtworkUrl("https://i.scdn.co/image/abc"), true);
  assert.equal(
    isDiscordArtworkUrl("https://coverartarchive.org/release-group/abc/front-250"),
    true,
  );
  assert.equal(isDiscordArtworkUrl("https://example.com/cover.jpg"), false);
  assert.equal(isDiscordArtworkUrl("https://example.com/cover.jpg?token=1"), false);
  assert.equal(isDiscordArtworkUrl("https://localhost/cover.jpg"), false);
  assert.equal(isDiscordArtworkUrl("https://127.0.0.1/cover.jpg"), false);
  assert.equal(isDiscordArtworkUrl("https://192.168.1.5/cover.jpg"), false);
});

test("finds a matching AurralBrainz cover and ignores artist prefixes", async () => {
  const requested: string[] = [];
  const result = await findDiscordCover(
    { title: "Bluebird", artist: "One Self", album: "Hôtel Costes 9" },
    async (url) => {
      requested.push(url);
      return new Response(
        JSON.stringify({
          tracks: [
            {
              title: "Bluebird",
              artistName: "One Self",
              albumTitle: "Hôtel Costes 9",
              cover: CAA_COVER,
            },
          ],
        }),
        { status: 200 },
      );
    },
  );

  assert.equal(result, CAA_COVER);
  assert.equal(requested.length, 1);
  assert.match(requested[0] ?? "", /data\.aurral\.org\/v1\/search\/track/);
  assert.equal(sameDiscordArtist("JAY-Z & Kanye West", "JAY-Z"), true);
  assert.equal(sameDiscordArtist("One Self", "Someone Else"), false);
  assert.equal(isDiscordCoverUrl(COVER), true);
  assert.equal(isDiscordCoverUrl(CAA_COVER), true);
});

test("finds an AurralBrainz cover for a preview track", async () => {
  const requested: string[] = [];
  const result = await findDiscordCover(
    { title: "Bluebird", artist: "Preview · One Self", album: "Hôtel Costes 9" },
    async (url) => {
      requested.push(url);
      return new Response(
        JSON.stringify({
          tracks: [
            {
              title: "Bluebird",
              artistName: "One Self",
              albumTitle: "Hôtel Costes 9",
              cover: CAA_COVER,
            },
          ],
        }),
        { status: 200 },
      );
    },
  );

  assert.equal(result, CAA_COVER);
  assert.equal(requested.length, 1);
  assert.match(requested[0] ?? "", /artist=One\+Self/);
});

test("falls back to AurralBrainz album search and then iTunes when track search misses", async () => {
  const requested: string[] = [];
  const result = await findDiscordCover(
    { title: "Bluebird", artist: "One Self", album: "Hôtel Costes 9" },
    async (url) => {
      requested.push(url);
      if (url.includes("/v1/search/track")) {
        return new Response(JSON.stringify({ tracks: [] }), { status: 200 });
      }
      if (url.includes("/v1/search/album")) {
        return new Response(JSON.stringify({ albums: [] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          results: [
            {
              trackName: "Bluebird",
              artistName: "One Self",
              collectionName: "Hôtel Costes 9",
              artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/Music/100x100bb.jpg",
            },
          ],
        }),
        { status: 200 },
      );
    },
  );

  assert.equal(result, COVER);
  assert.equal(requested.length, 3);
  assert.match(requested[1] ?? "", /data\.aurral\.org\/v1\/search\/album/);
  assert.match(requested[2] ?? "", /itunes\.apple\.com\/search/);
});

test("reports a late cover so paused playback can update", async () => {
  let respond: ((response: Response) => void) | undefined;
  const artwork = new DiscordArtwork(
    () =>
      new Promise<Response>((resolve) => {
        respond = resolve;
      }),
  );
  const found = new Promise<string>((resolve) => {
    artwork.get({ title: "Bluebird", artist: "One Self", album: "Hôtel Costes 9" }, resolve);
  });

  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(respond);
  respond(
    new Response(
      JSON.stringify({
        tracks: [
          {
            title: "Bluebird",
            artistName: "One Self",
            albumTitle: "Hôtel Costes 9",
            cover: CAA_COVER,
          },
        ],
      }),
      { status: 200 },
    ),
  );

  assert.equal(await withTimeout(found), CAA_COVER);
});

test("desktop settings keep Discord presence off until it is enabled", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aurral-discord-settings-"));
  try {
    const initial = createDesktopSettings(dir, "stable");
    assert.equal(initial.get().discordPresence, false);

    initial.update({ discordPresence: true });
    assert.equal(createDesktopSettings(dir, "stable").get().discordPresence, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("uses the Windows named pipe and Linux runtime socket names", () => {
  assert.equal(discordSocketPaths("win32", {})[0], "\\\\.\\pipe\\discord-ipc-0");
  const linux = discordSocketPaths("linux", { XDG_RUNTIME_DIR: "/run/user/1000" });
  assert.ok(linux.includes("/run/user/1000/discord-ipc-0"));
  assert.ok(linux.includes("/run/user/1000/app/com.discordapp.Discord/discord-ipc-0"));
  assert.ok(linux.includes("/run/user/1000/snap.discord/discord-ipc-0"));
});

test("publishes activity over a fake Discord IPC socket and clears it on disconnect", async () => {
  const fake = await createFakeDiscord();
  const client = new DiscordPresence({
    clientId: "1570436651749085264",
    socketPaths: () => [fake.address],
    connectTimeoutMs: 1_000,
    reconnectDelayMs: 0,
  });

  try {
    const activity: DiscordActivity = {
      type: 2,
      status_display_type: 2,
      details: "Bluebird",
      state: "One Self",
    };

    await withTimeout(client.update(activity));
    await withTimeout(fake.ready);
    assert.equal(client.connected, true);
    assert.deepEqual(await withTimeout(fake.nextActivity()), activity);

    const cleared = fake.nextActivity();
    client.disconnect();
    assert.equal(await withTimeout(cleared), null);

    const reconnected: DiscordActivity = {
      type: 2,
      status_display_type: 2,
      details: "Bluebird",
      state: "One Self",
    };
    await withTimeout(client.update(reconnected));
    assert.equal(client.connected, true);
    assert.deepEqual(await withTimeout(fake.nextActivity()), reconnected);
  } finally {
    client.disconnect();
    await fake.close();
  }
});
