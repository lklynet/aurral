import assert from "node:assert/strict";
import { beforeEach, test, vi } from "vite-plus/test";

import { http } from "../../lib/http.ts";
import { lrclibCache, lrclibGetLyrics } from "../../backend/services/apiClients/lrclib.ts";

const song = { artist: "Radiohead", title: "Karma Police", album: "OK Computer", durationSec: 264 };

function lrclib(respond: () => { status: number; data: unknown } | Promise<never>) {
  const requests: Record<string, unknown>[] = [];
  vi.spyOn(http, "get").mockImplementation(async (url, config) => {
    assert.equal(url, "https://lrclib.net/api/get");
    requests.push({ ...(config?.query || {}) });
    return { statusText: "", headers: {}, ...(await respond()) };
  });
  return requests;
}

beforeEach(() => lrclibCache.flushAll());

test("LRCLIB lyrics prefer synced lines and send what Aurral knows about the track", async () => {
  const requests = lrclib(() => ({
    status: 200,
    data: { plainLyrics: "Karma police", syncedLyrics: "[00:01.00] Karma police" },
  }));
  assert.equal(await lrclibGetLyrics(song), "[00:01.00] Karma police");
  assert.deepEqual(requests, [
    {
      artist_name: "Radiohead",
      track_name: "Karma Police",
      album_name: "OK Computer",
      duration: 264,
    },
  ]);
});

test("LRCLIB has no lyrics for instrumentals", async () => {
  lrclib(() => ({ status: 200, data: { instrumental: true, plainLyrics: "" } }));
  assert.equal(await lrclibGetLyrics(song), null);
});

test("an LRCLIB miss is remembered and a failure is asked again", async () => {
  let failing = true;
  const requests = lrclib(() =>
    failing ? Promise.reject(new Error("LRCLIB unavailable")) : { status: 404, data: {} },
  );
  assert.equal(await lrclibGetLyrics(song), null);
  failing = false;
  const { durationSec: _, ...untimed } = song;
  assert.equal(await lrclibGetLyrics(untimed), null);
  assert.equal(await lrclibGetLyrics(untimed), null);
  assert.equal(requests.length, 2);
});

test("a song LRCLIB credits differently is found by search, synced lyrics first", async () => {
  const found = (duration: number, extra: Record<string, unknown> = {}) => ({
    trackName: "Anything Goes",
    artistName: "Cole Porter with Vince Giordano and The Nighthawks",
    duration,
    plainLyrics: "plain",
    ...extra,
  });
  const searches: unknown[] = [];
  vi.spyOn(http, "get").mockImplementation(async (url, config) => {
    const reply = { statusText: "", headers: {} };
    if (url.endsWith("/get")) return { ...reply, status: 404, data: {} };
    searches.push(config?.query);
    return {
      ...reply,
      status: 200,
      data: [
        found(191),
        found(188, { syncedLyrics: "[00:01.00] right" }),
        found(191, { syncedLyrics: "[00:01.00] instrumental", instrumental: true }),
        found(191, { syncedLyrics: "[00:01.00] other song", trackName: "Anything Else" }),
        found(191, { syncedLyrics: "[00:01.00] other artist", artistName: "Ella Fitzgerald" }),
        found(200, { syncedLyrics: "[00:01.00] too long" }),
      ],
    };
  });
  const lyrics = await lrclibGetLyrics({
    artist: "Cole Porter with Vince Giordano and the Nighthawks",
    title: "Anything Goes (with Vince Giordano & The Nighthawks)",
    album: "It’s De Lovely",
    durationSec: 191,
  });
  assert.equal(lyrics, "[00:01.00] right");
  assert.deepEqual(searches, [
    {
      track_name: "Anything Goes",
      artist_name: "Cole Porter with Vince Giordano and the Nighthawks",
    },
  ]);
});

test("the search never takes lyrics from an artist whose name only contains the wanted one", async () => {
  let searches = 0;
  vi.spyOn(http, "get").mockImplementation(async (url) => {
    const reply = { statusText: "", headers: {} };
    if (url.endsWith("/get")) return { ...reply, status: 404, data: {} };
    searches += 1;
    const track = { trackName: "Alison", artistName: "Slowdive", duration: 230 };
    return { ...reply, status: 200, data: [{ ...track, plainLyrics: "wrong" }] };
  });
  const lookup = (artist: string) =>
    lrclibGetLyrics({ artist, title: "Alison", album: "", durationSec: 230 });
  assert.equal(await lookup("Low"), null);
  assert.equal(await lookup("!!!"), null);
  assert.equal(searches, 1);
});
