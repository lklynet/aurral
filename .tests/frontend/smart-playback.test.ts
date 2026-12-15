import assert from "node:assert/strict";
import { afterEach, test, vi } from "vite-plus/test";
import { createShufflePlayback } from "../../frontend/src/utils/shufflePlayback.ts";
import { decodeTrack, prepareRepeat } from "../../frontend/src/utils/smartRepeat/prepare.ts";
import { createShuffleSession } from "../../frontend/src/utils/smartShuffle.ts";

const src = "https://music.test/api/library/stream/1/2?token=test";
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function audio() {
  const clock = { currentTime: 0 };
  const starts = vi.fn();
  const buffer = {
    duration: 300,
    length: 3000,
    numberOfChannels: 1,
    getChannelData: () => new Float32Array(3000),
  };
  const decode = vi.fn(async () => buffer);
  vi.stubGlobal("window", { location: new URL(src), setInterval, clearInterval });
  vi.stubGlobal(
    "AudioContext",
    class {
      get currentTime() {
        return clock.currentTime;
      }
      sampleRate = 10;
      createGain() {
        return { gain: {}, connect() {} };
      }
      createBufferSource() {
        return { connect: () => this.createGain(), start: starts, stop() {}, disconnect() {} };
      }
      createBuffer(_channels: number, frames: number) {
        return { ...buffer, duration: frames / this.sampleRate };
      }
      decodeAudioData = decode;
      async resume() {}
      async close() {}
    },
  );
  return { clock, starts, decode, context: new globalThis.AudioContext() };
}

test("Smart Shuffle and Smart Repeat request a playback session so iOS can keep playing when locked", async () => {
  audio();
  const audioSession = { type: "auto" };
  vi.stubGlobal("navigator", { audioSession });
  vi.stubGlobal("fetch", async () => Response.json({ plan: null }));

  const shuffle = createShufflePlayback(vi.fn(), vi.fn());
  shuffle.close();
  assert.equal(audioSession.type, "playback");

  audioSession.type = "auto";
  const task = new AbortController();
  await prepareRepeat(src, task.signal);
  task.abort();
  assert.equal(audioSession.type, "playback");
});

test("Smart Repeat retries undecodable audio as MP3 without changing the analysis URL", async () => {
  const { decode } = audio();
  decode.mockRejectedValueOnce(new DOMException("Bad audio", "EncodingError"));
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        plan: { overlap: 2, jumps: [{ exit: 15, enter: 5, score: 1 }] },
      }),
    )
    .mockResolvedValueOnce(new Response("original"))
    .mockResolvedValueOnce(new Response("mp3"));
  vi.stubGlobal("fetch", fetch);
  const track = await prepareRepeat(src, new AbortController().signal, true);
  assert.ok(track);
  assert.deepEqual(
    fetch.mock.calls.map(([url]) => String(url)),
    [src + "&smartRepeat=1", src, src + "&format=mp3"],
  );
});

test("an older server never receives a transcode request and access errors are not retried", async () => {
  const { context, decode } = audio();
  const signal = new AbortController().signal;
  const error = new DOMException("Bad audio", "EncodingError");
  decode.mockRejectedValueOnce(error);
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response("original"))
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  vi.stubGlobal("fetch", fetch);
  await assert.rejects(decodeTrack(context, src, signal, false), error);
  assert.equal(await decodeTrack(context, src, signal, true), null);
  assert.equal(fetch.mock.calls.length, 2);
});

test("slow lossless downloads yield to a smaller stream but cancellation never starts a retry", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { context } = audio();
  const requests: string[] = [];
  const fetch = async (url: string, { signal }: RequestInit) => {
    requests.push(String(url));
    if (String(url).includes("format=mp3")) return new Response("mp3");
    return new Response(
      new ReadableStream({
        start(controller) {
          signal?.addEventListener("abort", () => controller.error(signal.reason));
        },
      }),
      { headers: { "Content-Type": "audio/flac", "Content-Length": "40000000" } },
    );
  };
  vi.stubGlobal("fetch", fetch);
  const cancelled = new AbortController();
  const first = decodeTrack(context, src, cancelled.signal, true);
  await flush();
  cancelled.abort();
  await assert.rejects(first, { name: "AbortError" });
  const second = decodeTrack(context, src, new AbortController().signal, true);
  await vi.advanceTimersByTimeAsync(5000);
  assert.deepEqual(requests, [src, src, src + "&format=mp3"]);
  assert.ok(await second);
});

test("large originals that are on pace for the cue stay lossless", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { context } = audio();
  const fetch = vi.fn(
    async (_url: string, { signal }: RequestInit) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(1024 * 1024));
            const timer = setTimeout(() => controller.close(), 4000);
            signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              controller.error(signal.reason);
            });
          },
        }),
        { headers: { "Content-Type": "audio/flac", "Content-Length": "40000000" } },
      ),
  );
  vi.stubGlobal("fetch", fetch);
  const result = decodeTrack(context, src, new AbortController().signal, true, 55);
  await vi.advanceTimersByTimeAsync(4500);
  assert.equal(fetch.mock.calls.length, 1);
  assert.ok(await result);
});

function stationTracks(...ids: number[]) {
  return ids.map((id) => ({
    id: String(id),
    title: "Song",
    artist: "Artist",
    album: "Album",
    streamPath: "/library/stream/1/" + id,
    streamFormat: "flac",
    quality: null,
    durationMs: 300000,
    artistMbid: null,
    albumMbid: null,
    trackMbid: null,
    libraryTrackId: id,
    libraryAlbumId: 1,
    libraryArtistId: 1,
    artworkUrl: null,
    artworkSource: "album" as const,
  }));
}

test("Smart Shuffle prefers stronger openings and exits but can cross a weaker bridge", () => {
  audio();
  vi.spyOn(Math, "random").mockReturnValue(0);
  const cue = { exit: 80, enter: 20, overlap: 2 };
  const station = {
    remaining: 0,
    tracks: stationTracks(1, 2, 3, 4),
    links: [
      { ...cue, source: 2, target: 4, score: 0.75, next: [4] },
      { ...cue, source: 1, target: 2, score: 0.8, next: [0, 2] },
      { ...cue, source: 2, target: 3, score: 0.76, next: [3] },
      { ...cue, source: 3, target: 1, score: 0.73, next: [1] },
      { ...cue, source: 4, target: 1, score: 0.78, next: [1] },
    ],
  };
  const mix = createShuffleSession(station);
  assert.deepEqual(
    mix.take(4).map((t) => t.libraryTrackId),
    [1, 2, 3, 1],
  );
  const links = station.links.map((link) => ({ ...link, score: 0.74 }));
  assert.equal(createShuffleSession({ ...station, links }).take(10).length, 10);
});

test("a late next track takes the next compatible match and seeking back keeps the original cue", async () => {
  const { clock, starts } = audio();
  const late = Promise.withResolvers<Response>();
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValueOnce(new Response("one")).mockReturnValueOnce(late.promise),
  );
  vi.spyOn(Math, "random").mockReturnValue(0);
  const first = { source: 1, target: 2, exit: 100, enter: 30, overlap: 2, score: 1, next: [1] };
  const mix = createShuffleSession({
    remaining: 0,
    tracks: stationTracks(1, 2),
    links: [
      first,
      { ...first, source: 2, target: 3, exit: 80, next: [] },
      { ...first, exit: 110, enter: 90, next: [] },
      { ...first, exit: 115, score: 0.74 },
      { ...first, exit: 135, score: 0.73 },
      { ...first, exit: 120, enter: 40 },
    ],
  });
  const [a, b] = mix.take(2);
  assert.ok(a?.entryId && a.src && b?.entryId);
  const cue = mix.transition({ ...a, entryId: a.entryId }, { ...b, entryId: b.entryId });
  assert.ok(cue);
  const player = createShufflePlayback(vi.fn(), vi.fn());
  try {
    await player.load(
      a.src,
      mix.startAt(a.entryId),
      cue,
      Promise.resolve(1),
      Promise.resolve(1),
      false,
    );
    clock.currentTime = 64;
    late.resolve(new Response("two"));
    await flush();
    assert.deepEqual(starts.mock.calls, [
      [0, 45],
      [75, 0],
      [77, 42],
    ]);
    player.seek(125);
    assert.deepEqual(starts.mock.calls.slice(-3), [
      [64, 125],
      [74, 0],
      [76, 32],
    ]);
    player.seek(90);
    assert.deepEqual(starts.mock.calls.slice(-3), [
      [64, 90],
      [74, 0],
      [76, 32],
    ]);
  } finally {
    player.close();
  }
});
