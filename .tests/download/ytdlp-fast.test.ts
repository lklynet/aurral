import { afterAll, afterEach, test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseFile } from "music-metadata";
import {
  clearPrefetchedYoutubeWebVideoSearches,
  prefetchYoutubeWebVideoSearch,
  youtubeWebVideoSearch,
} from "../../backend/services/apiClients/youtube.ts";
import { onYoutubePaused } from "../../backend/services/apiClients/youtubeLimit.ts";
import { downloadAudioFast, toYoutubeSourceMetadata } from "../../backend/services/ytdlpFast.ts";
import {
  canKeepYtdlpRunning,
  extractAudio,
  keepYtdlpRunning,
  resolveExecutablePath,
  stopYtdlpProcesses,
} from "../../backend/services/ytdlpProcess.ts";

const tempDir = await mkdtemp(path.join(os.tmpdir(), "aurral-ytdlp-fast-"));
const hasPython3 = Boolean(resolveExecutablePath("python3"));
const hasFfmpeg = Boolean(resolveExecutablePath("ffmpeg"));

const sampleAudio = path.join(tempDir, "sample.m4a");
if (hasFfmpeg) {
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "anoisesrc=r=44100",
    "-t",
    "2",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    sampleAudio,
  ]);
}

afterEach(() => {
  vi.restoreAllMocks();
  stopYtdlpProcesses();
  clearPrefetchedYoutubeWebVideoSearches();
});

afterAll(async () => {
  stopYtdlpProcesses();
  await rm(tempDir, { recursive: true, force: true });
});

const setupOf = (binary: string, cookiesPath = "") => ({ binary, cookiesPath });
const songUrl = (id: string) => `https://music.youtube.com/watch?v=${id}`;
const audioOf = (binary: string, id: string, refresh = false) =>
  extractAudio(setupOf(binary), songUrl(id), { refresh, allowInTest: true });

// Stands in for yt-dlp: it loads the real plugin and answers with songs made from their IDs.
async function fakeYtdlp(name: string, audio: { url: string; size: number }) {
  const binary = path.join(tempDir, name);
  const log = `${binary}.log`;
  await writeFile(
    binary,
    `#!/usr/bin/env python3
import importlib.util, json, os, re, sys, time, types
LOG = ${JSON.stringify(log)}
def note(*parts):
    with open(LOG, "a") as f:
        f.write(" ".join(str(part) for part in parts) + "\\n")
class InfoExtractor:
    def _match_id(self, url):
        return re.match(self._VALID_URL, url).group("id")
    def playlist_result(self, entries, id):
        return {"entries": entries}
class Request:
    def __init__(self, url, headers=None, extensions=None):
        self.url = url
class Page:
    def read(self):
        return b'"visitorData":"visitor"'
    def close(self):
        pass
class Downloader:
    refuse = False
    def __init__(self):
        self.params = {"extractor_args": {}, "cookiefile": None}
        self.cookiejar = set()
    def urlopen(self, request):
        note("session", request.url)
        self.refuse = False
        return Page()
    def extract_info(self, url, download):
        id = url.split("v=")[1]
        note("song", id, os.getpid())
        if self.refuse or id == "refused":
            raise Exception("Sign in to confirm you're not a bot")
        if id == "stale":
            self.refuse = True
        if id == "limited":
            raise Exception("HTTP Error 429: Too Many Requests")
        if id.startswith("slow"):
            time.sleep(1)
        return {"id": id, "ext": "m4a", "title": "Get Lucky", "track": "Get Lucky",
                "artists": ["Daft Punk"], "album": "Random Access Memories", "protocol": "https",
                "url": ${JSON.stringify(audio.url)}, "filesize": ${audio.size}, "http_headers": {}}
for name in ("yt_dlp", "yt_dlp.extractor", "yt_dlp.extractor.common", "yt_dlp.networking"):
    sys.modules[name] = types.ModuleType(name)
sys.modules["yt_dlp.extractor.common"].InfoExtractor = InfoExtractor
sys.modules["yt_dlp.networking"].Request = Request
folder = sys.argv[sys.argv.index("--plugin-dirs") + 1]
spec = importlib.util.spec_from_file_location(
    "plugin", os.path.join(folder, "aurral", "yt_dlp_plugins", "extractor", "aurral.py"))
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)
if "--cookies" in sys.argv:
    note("cookies", open(sys.argv[sys.argv.index("--cookies") + 1]).read())
extractor = plugin.AurralIE()
extractor._downloader = Downloader()
extractor._real_extract(sys.argv[-1])
note("exit")
`,
  );
  await chmod(binary, 0o755);
  const read = async () =>
    (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean);
  return { binary, read };
}

test("toYoutubeSourceMetadata preserves YouTube Music metadata and leaves video titles raw", () => {
  assert.deepEqual(
    toYoutubeSourceMetadata(
      {
        title: "Hey Jude - Remastered 2015",
        track: "Hey Jude - Remastered 2015",
        artist: "The Beatles",
        album: "1 (Remastered)",
        channel: "The Beatles - Topic",
      },
      true,
    ),
    {
      title: "Hey Jude - Remastered 2015",
      artists: ["The Beatles"],
      album: "1 (Remastered)",
      videoTitle: "Hey Jude - Remastered 2015",
      channel: "The Beatles - Topic",
    },
  );
  assert.deepEqual(
    toYoutubeSourceMetadata(
      {
        title: "Shawn Mendes - Stitches (Official Audio)",
        uploader: "Random Channel",
      },
      false,
    ),
    {
      title: "Shawn Mendes - Stitches (Official Audio)",
      artists: [],
      album: null,
      videoTitle: "Shawn Mendes - Stitches (Official Audio)",
      channel: "Random Channel",
    },
  );
});

const withPython = { skip: process.platform === "win32" || !hasPython3 };
const withTools = { skip: withPython.skip || !hasFfmpeg };

test(
  "one yt-dlp keeps running, reuses links and its session, and exits by itself",
  withPython,
  async () => {
    const expires = Math.floor(Date.now() / 1000) + 6 * 3600;
    const { binary, read } = await fakeYtdlp("keeps-running", {
      url: `https://audio.googlevideo.com/song?expire=${expires}`,
      size: 1234,
    });
    keepYtdlpRunning(setupOf(binary), { allowInTest: true });
    const first = await audioOf(binary, "one");
    assert.equal(first?.info.track, "Get Lucky");
    assert.equal(first?.filesize, 1234);
    await audioOf(binary, "one");
    await Promise.all([audioOf(binary, "two"), audioOf(binary, "two")]);
    const songs = (await read()).filter((line) => line.startsWith("song"));
    assert.deepEqual(
      songs.map((line) => line.split(" ")[1]),
      ["one", "two"],
    );
    assert.equal(new Set(songs.map((line) => line.split(" ")[2])).size, 1);

    vi.spyOn(Date, "now").mockReturnValue((expires - 20 * 60) * 1000);
    await audioOf(binary, "one");
    assert.equal((await read()).filter((line) => line.startsWith("song one")).length, 1);
    vi.spyOn(Date, "now").mockReturnValue((expires - 5 * 60) * 1000);
    await audioOf(binary, "one");
    assert.equal((await read()).filter((line) => line.startsWith("song one")).length, 2);
    assert.equal((await read()).filter((line) => line.startsWith("session")).length, 1);

    stopYtdlpProcesses();
    await vi.waitFor(async () => assert.equal((await read()).at(-1), "exit"));
  },
);

test("a refused session is replaced once and its song still plays", withPython, async () => {
  const { binary, read } = await fakeYtdlp("refused", {
    url: "https://audio.googlevideo.com/song",
    size: 1234,
  });
  assert.ok(await audioOf(binary, "stale"));
  assert.ok(await audioOf(binary, "after"));
  assert.equal((await read()).filter((line) => line.startsWith("session")).length, 2);
  assert.equal(await audioOf(binary, "refused"), null);
  assert.equal((await read()).filter((line) => line.startsWith("song refused")).length, 2);
});

test("a busy yt-dlp gets help, and a limit stops them all", withPython, async () => {
  const { binary, read } = await fakeYtdlp("busy", {
    url: "https://audio.googlevideo.com/song",
    size: 1234,
  });
  const told = vi.fn();
  onYoutubePaused(told);
  const [slow, other] = await Promise.all([audioOf(binary, "slow"), audioOf(binary, "other")]);
  assert.ok(slow && other);
  const pids = (await read()).filter((line) => line.startsWith("song")).map((l) => l.split(" ")[2]);
  assert.equal(new Set(pids).size, 2);
  const hourAgo = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 60 * 60_000);
  await assert.rejects(audioOf(binary, "limited"), /429/);
  assert.equal(told.mock.calls.length, 1);
  assert.equal(await audioOf(binary, "another"), null);
  hourAgo.mockRestore();
  assert.ok(await audioOf(binary, "another"));
  onYoutubePaused(() => {});
});

test("stopping yt-dlp starts no other for the songs still waiting", withPython, async () => {
  const { binary, read } = await fakeYtdlp("stopping", {
    url: "https://audio.googlevideo.com/song",
    size: 1234,
  });
  const songs = Array.from({ length: 4 }, (_, index) =>
    extractAudio(setupOf(binary), `https://youtu.be/${index}?v=slow${index}`, {
      allowInTest: true,
    }),
  );
  await vi.waitFor(async () => assert.equal((await read()).length, 6));
  stopYtdlpProcesses();
  assert.deepEqual(await Promise.all(songs), [null, null, null, null]);
  await vi.waitFor(
    async () => assert.equal((await read()).filter((line) => line === "exit").length, 3),
    { timeout: 5000 },
  );
  assert.equal((await read()).filter((line) => line.startsWith("song")).length, 3);
});

test("a waiting song gives up after a limit or a new setup", withPython, async () => {
  const audio = { url: "https://audio.googlevideo.com/song", size: 1234 };
  const old = await fakeYtdlp("old-setup", audio);
  const next = await fakeYtdlp("new-setup", audio);
  const songs = async ({ read }: typeof old) =>
    (await read()).flatMap((line) => (line.startsWith("song") ? [line.split(" ")[1]] : []));
  assert.ok(await audioOf(old.binary, "one"));
  const earlier = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 30 * 60_000);
  const [, behind] = await Promise.allSettled([
    audioOf(old.binary, "limited"),
    audioOf(old.binary, "behind"),
  ]);
  earlier.mockRestore();
  assert.deepEqual(behind, { status: "fulfilled", value: null });
  assert.deepEqual(await songs(old), ["one", "limited"]);

  const results = Promise.all([audioOf(old.binary, "slow"), audioOf(old.binary, "behind")]);
  assert.ok(await audioOf(next.binary, "one"));
  const [playing, waiting] = await results;
  assert.ok(playing);
  assert.equal(waiting, null);
  assert.ok(await audioOf(next.binary, "two"));
  await vi.waitFor(async () => assert.equal((await old.read()).at(-1), "exit"));
  assert.deepEqual(await songs(old), ["one", "limited", "slow"]);
});

test("a download cancelled before it starts asks for no audio", async () => {
  const getAudio = vi.fn(() => Promise.reject(new Error("late")));
  const options = { url: songUrl("one"), directory: tempDir, isSong: true, timeoutMs: 1000 };
  const signal = AbortSignal.abort(new Error("cancelled"));
  await assert.rejects(downloadAudioFast({ getAudio, signal, ...options }), /cancelled/);
  assert.equal(getAudio.mock.calls.length, 0);
});

test(
  "signed-in yt-dlp reads a private copy of the cookies that is gone once it runs",
  withPython,
  async () => {
    const { binary, read } = await fakeYtdlp("cookies", {
      url: "https://audio.googlevideo.com/song",
      size: 1234,
    });
    const cookiesPath = path.join(tempDir, "cookies.txt");
    await writeFile(cookiesPath, "secret");
    const copies = async () =>
      (await readdir(os.tmpdir())).filter((name) => name.startsWith("aurral-ytdlp-cookies-"));
    const before = await copies();
    assert.ok(
      await extractAudio(setupOf(binary, cookiesPath), songUrl("one"), { allowInTest: true }),
    );
    assert.deepEqual(
      (await read()).filter((line) => !line.startsWith("song")),
      ["cookies secret"],
    );
    assert.deepEqual(await copies(), before);
  },
);

test(
  "a yt-dlp that cannot load the plugin is left to start once per song",
  withPython,
  async () => {
    const binary = path.join(tempDir, "no-plugins");
    await writeFile(binary, "#!/bin/sh\necho 'no such option: --plugin-dirs' >&2\nexit 2\n");
    await chmod(binary, 0o755);
    assert.equal(canKeepYtdlpRunning(setupOf(binary), { allowInTest: true }), true);
    assert.equal(await audioOf(binary, "one"), null);
    assert.equal(canKeepYtdlpRunning(setupOf(binary), { allowInTest: true }), false);
  },
);

test(
  "a song downloads in ranges, asks for a new link once, and leaves the rest to yt-dlp",
  withTools,
  async () => {
    const longAudio = path.join(tempDir, "long.m4a");
    execFileSync("ffmpeg", [
      ...["-v", "error", "-stream_loop", "39", "-i", sampleAudio, "-c", "copy", longAudio],
    ]);
    const audio = await readFile(longAudio);
    assert.ok(audio.length > 1_000_000);
    const ranges: string[] = [];
    let respond: (url: string) => number = () => 206;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const status = respond(String(input));
      if (status !== 206) return new Response(null, { status });
      const range = new Headers(init?.headers).get("range") ?? "";
      ranges.push(range);
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range) ?? [];
      return new Response(new Uint8Array(audio.subarray(Number(start), Number(end) + 1)), {
        status,
        headers: { "Content-Range": `bytes ${start}-${end}/${audio.length}` },
      });
    });
    const asked: boolean[] = [];
    const download = async (name: string, signal?: AbortSignal) => {
      const directory = path.join(tempDir, name);
      await mkdir(directory);
      const saved = await downloadAudioFast({
        getAudio: async ({ refresh = false } = {}) => {
          asked.push(refresh);
          return {
            url: refresh ? "https://new.test/a" : "https://old.test/a",
            filesize: audio.length,
            httpHeaders: {},
            info: { id: "rng11111111", ext: "m4a", track: "Get Lucky", artists: ["Daft Punk"] },
          };
        },
        url: songUrl("rng11111111"),
        directory,
        isSong: true,
        signal,
        timeoutMs: 15_000,
      });
      return { saved, files: await readdir(directory) };
    };

    const { saved, files } = await download("ranges");
    assert.deepEqual(files, ["rng11111111.m4a"]);
    assert.equal(ranges.length, 4);
    assert.equal(saved?.sourceMetadata.title, "Get Lucky");
    const parsed = await parseFile(saved.path);
    assert.ok((parsed.format.duration ?? 0) > 75);
    assert.equal(parsed.common.title, undefined);
    assert.deepEqual(asked.splice(0), [false]);

    respond = (url) => (url.includes("old") ? 403 : 206);
    assert.ok((await download("refused-link")).saved);
    assert.deepEqual(asked.splice(0), [false, true]);

    respond = () => 500;
    assert.deepEqual(await download("broken"), { saved: null, files: [] });

    respond = () => 429;
    await assert.rejects(download("limited"), /429/);
    await assert.rejects(
      download("stopped", AbortSignal.abort(new Error("cancelled"))),
      /cancelled/,
    );
  },
);

test("youtubeWebVideoSearch parses WEB search JSON, marks live streams, and reuses prefetched results", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      JSON.stringify({
        contents: {
          twoColumnSearchResultsRenderer: {
            primaryContents: {
              sectionListRenderer: {
                contents: [
                  {
                    itemSectionRenderer: {
                      contents: [
                        {
                          videoRenderer: {
                            videoId: "XFkzRNyygfk",
                            title: { runs: [{ text: "Radiohead - Creep" }] },
                            ownerText: { runs: [{ text: "Radiohead" }] },
                            lengthText: { simpleText: "3:57" },
                          },
                        },
                        {
                          videoRenderer: {
                            videoId: "live1111111",
                            title: { runs: [{ text: "Radiohead Live Stream" }] },
                            ownerText: { runs: [{ text: "Radiohead" }] },
                            badges: [{ metadataBadgeRenderer: { label: "LIVE" } }],
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );

  await prefetchYoutubeWebVideoSearch("Radiohead Creep", 5);
  const results = await youtubeWebVideoSearch.search("Radiohead Creep", { limit: 5 });
  assert.equal(fetchSpy.mock.calls.length, 1);
  assert.deepEqual(results, [
    {
      id: "XFkzRNyygfk",
      title: "Radiohead - Creep",
      url: "https://www.youtube.com/watch?v=XFkzRNyygfk",
      channel: "Radiohead",
      durationSec: 237,
      liveStatus: "",
    },
    {
      id: "live1111111",
      title: "Radiohead Live Stream",
      url: "https://www.youtube.com/watch?v=live1111111",
      channel: "Radiohead",
      durationSec: null,
      liveStatus: "is_live",
    },
  ]);
});
