import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, vi, afterAll } from "vite-plus/test";
import { setupIsolatedBackend, cleanupIsolatedState } from "../helpers/backendTestHarness.ts";

const [
  state,
  { clearPreviews, previewStream },
  { getDownloadClient },
  { youtubeLimited },
  { dbOps },
] = await setupIsolatedBackend(
  "preview-stream",
  () => import("../../backend/services/previewStream.ts"),
  () => import("../../backend/services/download/downloadClientSettings.ts"),
  () => import("../../backend/services/apiClients/youtubeLimit.ts"),
  () => import("../../backend/db/helpers/index.ts"),
);
afterAll(async () => {
  vi.restoreAllMocks();
  await cleanupIsolatedState(state);
});
const track = { artistName: "The Used", trackName: "I Caught Fire", durationMs: 205000 };
const request = (range?: string) =>
  new Request("http://localhost/previews", { headers: range ? { range } : {} });
const box = (type: string, ...parts: Uint8Array[]) => {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
};
const filled = (size: number) => Buffer.alloc(size, 7);
const header = (version: 0 | 1, size: number) => Buffer.concat([Buffer.of(version), filled(size)]);
const cleared = (source: Buffer, start: number, end: number) =>
  Buffer.from(source).fill(0, start, end);

test("fragmented audio states its length only in its fragments, so Safari doesn't add the two", async () => {
  const page: unknown = JSON.parse(
    await readFile(new URL("./youtube-music-search.fixtures.json", import.meta.url), "utf8"),
  );
  const client = getDownloadClient("ytdlp");
  vi.spyOn(client, "canStream").mockReturnValue(true);
  vi.spyOn(client, "keepRunning").mockImplementation(() => {});
  let audio: Buffer = Buffer.alloc(0);
  vi.spyOn(client, "previewAudio").mockImplementation(async () => ({
    info: { id: "FfaeB0jZAso", ext: "m4a" },
    filesize: audio.length,
    httpHeaders: {},
    url: "https://audio.googlevideo.com/audio",
  }));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
    String(input).includes(".googlevideo.com")
      ? new Response(new Uint8Array(audio))
      : Response.json(page),
  );
  const play = async (source: Buffer, albumName: string) => {
    audio = source;
    const response = await previewStream({ ...track, albumName }, request());
    assert.ok(response);
    return Buffer.from(await response.bytes());
  };
  const movie = (mdhd: Buffer, ...rest: Buffer[]) =>
    box("moov", box("mvhd", header(0, 99)), ...rest, box("trak", box("mdia", box("mdhd", mdhd))));
  const fragments = box("mvex", box("trex", filled(24)));

  const short = Buffer.concat([
    box("ftyp", filled(16)),
    movie(header(0, 23), fragments),
    filled(9),
  ]);
  const shortMdhd = short.indexOf("mdhd") + 4;
  assert.deepEqual(await play(short, "Short"), cleared(short, shortMdhd + 16, shortMdhd + 20));

  const long = Buffer.concat([movie(header(1, 35), fragments), filled(5)]);
  const longMdhd = long.indexOf("mdhd") + 4;
  assert.deepEqual(await play(long, "Long"), cleared(long, longMdhd + 24, longMdhd + 32));

  const whole = Buffer.concat([movie(header(0, 23)), filled(3)]);
  assert.deepEqual(await play(whole, "Whole"), whole);
});

test("full songs play when yt-dlp is off as a download source", async () => {
  const page: unknown = JSON.parse(
    await readFile(new URL("./youtube-music-search.fixtures.json", import.meta.url), "utf8"),
  );
  vi.restoreAllMocks();
  const bin = await mkdtemp(path.join(tmpdir(), "aurral-ytdlp-"));
  const exe = path.join(bin, process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
  await writeFile(exe, "", { mode: 0o755 });
  vi.stubEnv("PATH", bin);
  dbOps.updateSettings({ integrations: { ytdlp: { enabled: false } } });
  const client = getDownloadClient("ytdlp");
  try {
    assert.equal(client.isConfigured(), false);
    vi.spyOn(client, "keepRunning").mockImplementation(() => {});
    vi.spyOn(client, "previewAudio").mockResolvedValue({
      info: { id: "FfaeB0jZAso", ext: "m4a" },
      filesize: 9,
      httpHeaders: {},
      url: "https://audio.googlevideo.com/audio",
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      String(input).includes(".googlevideo.com")
        ? new Response(new Uint8Array(filled(9)))
        : Response.json(page),
    );
    const response = await previewStream({ ...track, albumName: "Off" }, request());
    assert.equal(response?.status, 200);
    assert.equal((await response.bytes()).length, 9);
  } finally {
    dbOps.updateSettings({ integrations: { ytdlp: { enabled: true } } });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(bin, { recursive: true, force: true });
  }
});

const words = (...values: number[]) => {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeUInt32BE(value, index * 4));
  return bytes;
};

/** A song as YouTube sends it: a header, then fragments that each list their own samples. */
function fragmentedSong(fragments: Buffer[][]) {
  const table = box("stbl", box("stsd", words(0, 0)), box("stts", words(0, 0)));
  const track = box("mdia", box("mdhd", words(0, 0, 0, 44100, 99, 0)), box("minf", table));
  const parts = fragments.map((samples) => {
    const moof = (audioAt: number) => {
      const list = samples.flatMap((sample, index) => [index ? 1024 : 1000, sample.length]);
      const run = box("trun", words(0x301, samples.length, audioAt, ...list));
      return box(
        "moof",
        box("mfhd", words(0, 1)),
        box("traf", box("tfhd", words(0x20000, 1)), run),
      );
    };
    return Buffer.concat([moof(moof(0).length + 8), box("mdat", ...samples)]);
  });
  return Buffer.concat([
    box("ftyp", Buffer.from("dash\0\0\0\0iso6mp41")),
    box("moov", box("trak", track), box("mvex", box("trex", words(0, 1, 1, 1024, 0, 0)))),
    ...parts,
  ]);
}

/** Reads the song the way a player does, from the tables in the header alone. */
function samplesIn(song: Buffer) {
  const table = (type: string) => {
    const at = song.indexOf(type) + 4;
    const size = song.readUInt32BE(at - 8) - 8;
    return Array.from({ length: size / 4 }, (_, index) => song.readUInt32BE(at + index * 4));
  };
  const [, , ...offsets] = table("stco");
  const [, , , ...sizes] = table("stsz");
  const [, , ...chunks] = table("stsc");
  const [, , ...times] = table("stts");
  const samples = offsets.flatMap((offset, index) => {
    let count = 0;
    for (let run = 0; run < chunks.length; run += 3)
      if ((chunks[run] ?? 0) <= index + 1) count = chunks[run + 1] ?? 0;
    return sizes.splice(0, count).map((size) => song.subarray(offset, (offset += size)));
  });
  return { samples, times, length: table("mdhd")[4] };
}

test("iPhones and Safari get a song they can start before it has all arrived", async () => {
  const page: unknown = JSON.parse(
    await readFile(new URL("./youtube-music-search.fixtures.json", import.meta.url), "utf8"),
  );
  const client = getDownloadClient("ytdlp");
  vi.spyOn(client, "canStream").mockReturnValue(true);
  vi.spyOn(client, "keepRunning").mockImplementation(() => {});
  const sample = (value: number) => Buffer.alloc(300_000 + value, value);
  const fragments = [[1, 2, 3], [4, 5, 6], [7]].map((values) => values.map(sample));
  let song = fragmentedSong(fragments);
  vi.spyOn(client, "previewAudio").mockImplementation(async () => ({
    info: { id: "FfaeB0jZAso", ext: "m4a" },
    filesize: song.length,
    httpHeaders: {},
    url: "https://audio.googlevideo.com/audio",
  }));
  let open = 0;
  let together = 0;
  let asked = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (!String(input).includes(".googlevideo.com")) return Response.json(page);
    const range = new Headers(init?.headers).get("range") || "";
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range) ?? [];
    asked++;
    together = Math.max(together, ++open);
    await new Promise(setImmediate);
    open--;
    return new Response(new Uint8Array(song.subarray(Number(start), Number(end) + 1)), {
      status: 206,
      headers: { "Content-Range": `bytes ${start}-${end}/${song.length}` },
    });
  });
  const iPhone =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1";
  const chrome =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
  const play = async (userAgent: string, range?: string) => {
    const headers = { "User-Agent": userAgent, ...(range && { range }) };
    const response = await previewStream(track, new Request("http://localhost", { headers }));
    assert.ok(response);
    return { response, bytes: Buffer.from(await response.bytes()) };
  };

  clearPreviews();
  const probe = await play(iPhone, "bytes=0-1");
  assert.ok(together > 1);
  const loaded = asked;
  const { bytes: plain } = await play(iPhone);
  assert.equal(probe.response.headers.get("content-range"), `bytes 0-1/${plain.length}`);
  assert.equal(plain.indexOf("moof"), -1);
  const { samples, times, length } = samplesIn(plain);
  assert.deepEqual(samples, fragments.flat());
  assert.deepEqual(times, [1, 1000, 2, 1024, 1, 1000, 2, 1024, 1, 1000]);
  assert.equal(length, 3 * 1000 + 4 * 1024);
  const middle = await play(iPhone, "bytes=1000000-1500000");
  assert.deepEqual(middle.bytes, plain.subarray(1_000_000, 1_500_001));
  assert.deepEqual((await play("AppleCoreMedia/1.0.0.23B85 (iPhone)")).bytes, plain);
  const aurralIos = "Aurral/1 CFNetwork/3860.700.2 Darwin/25.6.0";
  assert.deepEqual((await play(aurralIos)).bytes, plain);
  assert.equal(asked, loaded);

  const { bytes: original } = await play(chrome);
  assert.equal(original.length, song.length);
  assert.ok(original.includes("moof"));

  const endless = Buffer.from(song);
  const list = endless.indexOf("trun") + 4;
  endless.writeUInt32BE(0x201, list);
  endless.writeUInt32BE(0xffffffff, list + 4);
  const overrun = Buffer.from(song);
  overrun.writeUInt32BE(4, list + 4);
  for (const unusual of [song.subarray(0, song.length - 10), endless, overrun]) {
    clearPreviews();
    song = unusual;
    const { bytes } = await play(iPhone);
    assert.equal(bytes.length, song.length);
    assert.ok(bytes.includes("moof"));
  }
});

test("a song starts from whichever of YouTube's two servers answers first", async () => {
  const page: unknown = JSON.parse(
    await readFile(new URL("./youtube-music-search.fixtures.json", import.meta.url), "utf8"),
  );
  const client = getDownloadClient("ytdlp");
  vi.spyOn(client, "canStream").mockReturnValue(true);
  vi.spyOn(client, "keepRunning").mockImplementation(() => {});
  const size = 3 * 1024 * 1024;
  const lookups = vi.spyOn(client, "previewAudio").mockImplementation(async () => ({
    info: { id: "FfaeB0jZAso", ext: "m4a" },
    filesize: size,
    httpHeaders: {},
    url: "https://rr4---sn-near.googlevideo.com/audio?mn=sn-near%2Csn-far&fvip=2",
  }));
  let near: (signal: AbortSignal) => Promise<Response>;
  let asked: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (!url.hostname.endsWith(".googlevideo.com")) return Response.json(page);
    const range = new Headers(init?.headers).get("range") || "";
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range) ?? [];
    asked.push(`${url.hostname.split(".")[0]} ${start}`);
    assert.ok(init?.signal);
    if (url.hostname.startsWith("rr4---sn-near")) return near(init.signal);
    if (url.hostname.startsWith("rr2---sn-far"))
      return Response.redirect("https://moved.googlevideo.com/audio", 302);
    return new Response(new Uint8Array(Number(end) - Number(start) + 1), {
      status: 206,
      headers: { "Content-Range": `bytes ${start}-${end}/${size}` },
    });
  });
  const play = async (albumName: string) => {
    clearPreviews();
    asked = [];
    const response = await previewStream({ ...track, albumName }, request("bytes=0-99999"));
    assert.equal((await response?.bytes())?.length, 100_000);
    return asked;
  };
  const expected = [0, 65536].flatMap((start) =>
    ["rr4---sn-near", "rr2---sn-far", "moved"].map((server) => `${server} ${start}`),
  );

  let slow: AbortSignal | undefined;
  near = (signal) => {
    slow = signal;
    return new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }),
    );
  };
  assert.deepEqual(await play("Slow"), expected);
  assert.ok(slow?.aborted);

  lookups.mockClear();
  near = async () => new Response(null, { status: 403 });
  assert.deepEqual(await play("Refused"), expected);
  assert.equal(lookups.mock.calls.length, 1);
});

test("concurrent listeners reuse the prepared URL and audio, refresh a stale URL and back off on rate limits", async () => {
  const page: unknown = JSON.parse(
    await readFile(new URL("./youtube-music-search.fixtures.json", import.meta.url), "utf8"),
  );
  const client = getDownloadClient("ytdlp");
  vi.spyOn(client, "canStream").mockReturnValue(true);
  vi.spyOn(client, "keepRunning").mockImplementation(() => {});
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
