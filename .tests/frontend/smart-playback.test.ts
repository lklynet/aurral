import assert from "node:assert/strict";
import { afterEach, test, vi } from "vite-plus/test";
import { decodeTrack, prepareRepeat } from "../../frontend/src/utils/smartRepeat/prepare.ts";

const src = "https://music.test/api/library/stream/1/2?token=test";
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function audio() {
  const buffer = {
    duration: 300,
    length: 3000,
    numberOfChannels: 1,
    getChannelData: () => new Float32Array(3000),
  };
  const decode = vi.fn(async () => buffer);
  vi.stubGlobal("window", { location: new URL(src) });
  vi.stubGlobal(
    "AudioContext",
    class {
      decodeAudioData = decode;
      async resume() {}
      async close() {}
    },
  );
  return { decode, context: new globalThis.AudioContext() };
}

test("Smart Repeat requests a playback session so iOS can keep playing when locked", async () => {
  audio();
  const audioSession = { type: "auto" };
  vi.stubGlobal("navigator", { audioSession });
  vi.stubGlobal("fetch", async () => Response.json({ plan: null }));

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
