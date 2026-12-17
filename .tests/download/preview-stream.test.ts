import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test, vi, afterAll } from "vite-plus/test";
import { setupIsolatedBackend, cleanupIsolatedState } from "../helpers/backendTestHarness.ts";

const [state, { previewStream }, { getDownloadClient }, { youtubeLimited }] =
  await setupIsolatedBackend(
    "preview-stream",
    () => import("../../backend/services/previewStream.ts"),
    () => import("../../backend/services/download/downloadClientSettings.ts"),
    () => import("../../backend/services/apiClients/youtubeLimit.ts"),
  );
afterAll(async () => {
  vi.restoreAllMocks();
  await cleanupIsolatedState(state);
});
const track = { artistName: "The Used", trackName: "I Caught Fire", durationMs: 205000 };
const request = (range?: string) =>
  new Request("http://localhost/previews", { headers: range ? { range } : {} });
test("concurrent listeners reuse the prepared URL and audio, refresh a stale URL and back off on rate limits", async () => {
  const page: unknown = JSON.parse(
    await readFile(new URL("./youtube-music-search.fixtures.json", import.meta.url), "utf8"),
  );
  const client = getDownloadClient("ytdlp");
  vi.spyOn(client, "isConfigured").mockReturnValue(true);
  vi.spyOn(client, "isEnabled").mockReturnValue(true);
  vi.spyOn(client, "warmUp").mockImplementation(() => {});
  const size = 2 * 1024 * 1024;
  let version = 0;
  let refreshed = false;
  vi.spyOn(client, "previewAudio").mockImplementation(async (_, { refresh = false } = {}) => {
    refreshed = refresh;
    return {
      info: { id: "FfaeB0jZAso", ext: "m4a" },
      filesize: size,
      httpHeaders: {},
      url: "https://audio.googlevideo.com/" + ++version,
    };
  });
  const ranges: string[] = [];
  let destination = "https://audio.googlevideo.com/1";
  const started = Promise.withResolvers<AbortSignal>();
  let stall = true;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (!String(input).includes(".googlevideo.com")) return Response.json(page);
    assert.equal(init?.redirect, "manual");
    if (String(input) === "https://audio.googlevideo.com/1") {
      return Response.redirect(destination, 302);
    }
    const range = new Headers(init?.headers).get("range") || "";
    ranges.push(range);
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range) ?? [];
    if (Number(start) > 1024 * 1024) {
      if (!stall) return new Response(null, { status: 429 });
      const signal = init?.signal;
      assert.ok(signal);
      started.resolve(signal);
      return new Promise<Response>((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }),
      );
    }
    if (start !== "0" && !refreshed) return new Response(null, { status: 403 });
    return new Response(
      new Uint8Array(Number(end) - Number(start) + 1).fill(Number(start) ? 2 : 1),
      { status: 206, headers: { "Content-Range": `bytes ${start}-${end}/${size}` } },
    );
  });
  assert.equal((await previewStream(track, request(), "resolve"))?.status, 204);
  assert.deepEqual(ranges, []);
  await assert.rejects(previewStream(track, request()), /Invalid preview redirect/);
  destination = "https://edge.googlevideo.com.example.org/audio";
  await assert.rejects(previewStream(track, request()), /Unexpected preview source/);
  assert.deepEqual(ranges, []);
  destination = "https://edge.googlevideo.com/audio";
  const [prepared, first] = await Promise.all([
    previewStream(track, request(), "buffer"),
    previewStream(track, request("bytes=0-3")),
  ]);
  assert.equal(prepared?.status, 204);
  assert.equal(first?.status, 206);
  assert.equal(first.headers.get("content-range"), "bytes 0-3/" + size);
  assert.deepEqual([...(await first.bytes())], [1, 1, 1, 1]);
  assert.equal(version, 1);
  assert.equal(refreshed, false);
  assert.deepEqual(ranges, ["bytes=0-65535"]);
  const crossing = await previewStream(track, request("bytes=65534-65537"));
  assert.ok(crossing);
  assert.deepEqual([...(await crossing.bytes())], [1, 1, 2, 2]);
  assert.equal(version, 2);
  assert.equal((await previewStream(track, request("bytes=99999999-")))?.status, 416);
  const stop = new AbortController();
  const transfer = previewStream(track, new Request(request("bytes=-5"), { signal: stop.signal }));
  const upstream = await started.promise;
  stop.abort();
  await assert.rejects(transfer, /cancelled/);
  assert.ok(upstream.aborted);
  stall = false;
  await assert.rejects(previewStream(track, request("bytes=-5")), /429/);
  assert.ok(youtubeLimited());
  assert.equal(await previewStream(track, request()), null);
});
