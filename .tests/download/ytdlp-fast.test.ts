import { afterAll, afterEach, test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { parseFile } from "music-metadata";
import {
  clearPrefetchedYoutubeWebVideoSearches,
  prefetchYoutubeWebVideoSearch,
  youtubeWebVideoSearch,
} from "../../backend/services/apiClients/youtube.ts";
import {
  clearPrefetchedYtdlpExtractions,
  downloadAudioFast,
  isPythonZipapp,
  prefetchYtdlpExtract,
  resolveExecutablePath,
  shutdownYtdlpWorkers,
  toYoutubeSourceMetadata,
  warmUpYtdlpFast,
} from "../../backend/services/ytdlpFast.ts";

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
  shutdownYtdlpWorkers();
  clearPrefetchedYtdlpExtractions();
  clearPrefetchedYoutubeWebVideoSearches();
});

afterAll(async () => {
  shutdownYtdlpWorkers();
  await rm(tempDir, { recursive: true, force: true });
});

function createFakeZipapp(zipPath: string, pidLogPath: string, primeLogPath?: string) {
  const moduleCode = [
    "import os, shutil, time",
    "from http.cookiejar import MozillaCookieJar",
    "class _Req:",
    "    def __init__(self, url, headers=None, extensions=None):",
    "        self.url = url",
    "class _Resp:",
    '    def read(self): return b\'<html>"visitorData":"CgtPrime123"</html>\'',
    "    def close(self): pass",
    "class networking:",
    "    Request = _Req",
    "class YoutubeDL:",
    "    def __init__(self, params=None):",
    "        self.params = dict(params or {})",
    "        self.cookiejar = MozillaCookieJar()",
    "    def urlopen(self, req):",
    ...(primeLogPath
      ? [
          `        with open(${JSON.stringify(primeLogPath)}, 'a') as f:`,
          "            f.write(req.url + '\\n')",
        ]
      : []),
    "        return _Resp()",
    "    def get_info_extractor(self, name):",
    "        return None",
    "    def extract_info(self, url, download=False):",
    `        with open(${JSON.stringify(pidLogPath)}, 'a') as f:`,
    "            f.write(str(os.getpid()) + '\\n')",
    "        if 'fail-403' in url:",
    "            raise RuntimeError('HTTP Error 403: Forbidden')",
    "        if 'fail-429' in url:",
    "            raise RuntimeError('HTTP Error 429: Too Many Requests')",
    "        if 'hang-abort' in url:",
    "            time.sleep(30)",
    "        vid = url.split('v=')[-1].split('&')[0]",
    "        return {",
    "            'id': vid,",
    "            'ext': 'm4a',",
    "            'title': 'Hey Jude - Remastered 2015' if 'music.' in url else 'Radiohead - Creep (Official Audio)',",
    "            'track': 'Hey Jude - Remastered 2015' if 'music.' in url else None,",
    "            'artist': 'The Beatles' if 'music.' in url else None,",
    "            'album': '1 (Remastered)' if 'music.' in url else None,",
    "            'uploader': 'Music Channel',",
    "        }",
    "    def prepare_filename(self, info):",
    "        tmpl = self.params['outtmpl']['default']",
    "        return tmpl.replace('%(id)s', info['id']).replace('%(ext)s', info['ext'])",
    "    def process_ie_result(self, info, download=True):",
    `        shutil.copyfile(${JSON.stringify(sampleAudio)}, self.prepare_filename(info))`,
  ].join("\n");
  execFileSync("python3", [
    "-c",
    [
      "import io, sys, zipfile",
      "buf = io.BytesIO()",
      "with zipfile.ZipFile(buf, 'w') as zf:",
      "    zf.writestr('yt_dlp/__init__.py', sys.argv[2])",
      "with open(sys.argv[1], 'wb') as f:",
      "    f.write(b'#!/usr/bin/env python3\\n' + buf.getvalue())",
    ].join("\n"),
    zipPath,
    moduleCode,
  ]);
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

test(
  "persistent Python yt-dlp worker self-primes once, reuses one process, remuxes without throwaway tags, and handles errors",
  { skip: process.platform === "win32" || !hasPython3 || !hasFfmpeg },
  async () => {
    const zipPath = path.join(tempDir, "fake-yt-dlp");
    const pidLog = path.join(tempDir, "worker-pids.txt");
    const primeLog = path.join(tempDir, "worker-primes.txt");
    createFakeZipapp(zipPath, pidLog, primeLog);
    await chmod(zipPath, 0o755);

    const nodeScript = path.join(tempDir, "node-yt-dlp");
    await writeFile(nodeScript, `#!${process.execPath}\nconsole.log('ok');\n`);
    await chmod(nodeScript, 0o755);

    assert.equal(isPythonZipapp(zipPath).zipapp, true);
    assert.equal(isPythonZipapp(nodeScript).zipapp, false);

    // Non-zipapp binaries skip the fast path and fall through to standard CLI.
    const dirNonZip = path.join(tempDir, "dl-nonzip");
    await mkdir(dirNonZip, { recursive: true });
    assert.equal(
      await downloadAudioFast({
        binary: nodeScript,
        url: "https://music.youtube.com/watch?v=nonzip11111",
        directory: dirNonZip,
        isSong: true,
        timeoutMs: 15_000,
        allowInTest: true,
      }),
      null,
    );

    const dir1 = path.join(tempDir, "dl1");
    const dir2 = path.join(tempDir, "dl2");
    await mkdir(dir1, { recursive: true });
    await mkdir(dir2, { recursive: true });

    const out1 = await downloadAudioFast({
      binary: zipPath,
      url: "https://music.youtube.com/watch?v=song1111111",
      directory: dir1,
      isSong: true,
      timeoutMs: 15_000,
      allowInTest: true,
    });
    assert.ok(out1);
    assert.deepEqual(out1.sourceMetadata, {
      title: "Hey Jude - Remastered 2015",
      artists: ["The Beatles"],
      album: "1 (Remastered)",
      videoTitle: "Hey Jude - Remastered 2015",
      channel: "Music Channel",
    });
    const parsed1 = await parseFile(out1.path);
    assert.equal(parsed1.common.title, undefined);
    assert.deepEqual(await readdir(dir1), ["song1111111.m4a"]);

    const out2 = await downloadAudioFast({
      binary: zipPath,
      url: "https://www.youtube.com/watch?v=video222222",
      directory: dir2,
      isSong: false,
      timeoutMs: 15_000,
      allowInTest: true,
    });
    assert.ok(out2);
    assert.deepEqual(out2.sourceMetadata, {
      title: "Radiohead - Creep (Official Audio)",
      artists: [],
      album: null,
      videoTitle: "Radiohead - Creep (Official Audio)",
      channel: "Music Channel",
    });

    const pids = (await readFile(pidLog, "utf8")).trim().split("\n");
    assert.equal(pids.length, 2);
    assert.equal(new Set(pids).size, 1);
    const primes = (await readFile(primeLog, "utf8")).trim().split("\n");
    assert.deepEqual(primes, ["https://www.youtube.com/"]);

    const dir403 = path.join(tempDir, "dl403");
    await mkdir(dir403, { recursive: true });
    const fallbackResult = await downloadAudioFast({
      binary: zipPath,
      url: "https://www.youtube.com/watch?v=fail-403",
      directory: dir403,
      isSong: false,
      timeoutMs: 15_000,
      allowInTest: true,
    });
    assert.equal(fallbackResult, null);
    assert.deepEqual(await readdir(dir403), []);

    // A 403 retires the stale-session worker so the next run spawns and primes fresh.
    const dirAfter403 = path.join(tempDir, "dl-after-403");
    await mkdir(dirAfter403, { recursive: true });
    const recovered = await downloadAudioFast({
      binary: zipPath,
      url: "https://music.youtube.com/watch?v=song3333333",
      directory: dirAfter403,
      isSong: true,
      timeoutMs: 15_000,
      allowInTest: true,
    });
    assert.ok(recovered);
    const primesAfter403 = (await readFile(primeLog, "utf8")).trim().split("\n");
    assert.equal(primesAfter403.length, 2);

    const dir429 = path.join(tempDir, "dl429");
    await mkdir(dir429, { recursive: true });
    await assert.rejects(
      downloadAudioFast({
        binary: zipPath,
        url: "https://www.youtube.com/watch?v=fail-429",
        directory: dir429,
        isSong: false,
        timeoutMs: 15_000,
        allowInTest: true,
      }),
      /HTTP Error 429/,
    );

    const dirAbort = path.join(tempDir, "dlAbort");
    await mkdir(dirAbort, { recursive: true });
    const controller = new AbortController();
    const pending = downloadAudioFast({
      binary: zipPath,
      url: "https://www.youtube.com/watch?v=hang-abort",
      directory: dirAbort,
      isSong: false,
      signal: controller.signal,
      timeoutMs: 15_000,
      allowInTest: true,
    });
    setTimeout(() => controller.abort(new Error("user cancelled")), 100);
    await assert.rejects(pending, /user cancelled/);
  },
);

test(
  "parallel Range download uses prefetched extraction without re-running Python extract and falls back on Range error",
  { skip: process.platform === "win32" || !hasPython3 || !hasFfmpeg },
  async () => {
    const longAudio = path.join(tempDir, "long.m4a");
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-stream_loop",
      "39",
      "-i",
      sampleAudio,
      "-c",
      "copy",
      longAudio,
    ]);
    const rawAudio = await readFile(longAudio);
    assert.ok(rawAudio.length > 1_000_000);
    let failRange = false;
    const seenRanges: string[] = [];
    const server = http.createServer((req, res) => {
      const range = String(req.headers.range || "");
      seenRanges.push(range);

      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (!match) {
        res.statusCode = 400;
        res.end();
        return;
      }
      const start = Number(match[1]);
      const end = Number(match[2]);
      res.statusCode = 206;
      res.setHeader("content-length", String(end - start + 1));
      const offset = failRange && start > 0 ? 0 : start;
      res.setHeader("Content-Range", `bytes ${offset}-${offset + end - start}/${rawAudio.length}`);
      res.end(rawAudio.subarray(offset, offset + end - start + 1));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const audioUrl = `http://127.0.0.1:${port}/audio.m4a`;

    try {
      const zipPath = path.join(tempDir, "range-yt-dlp");
      const extractLog = path.join(tempDir, "range-extracts.txt");
      const moduleCode = [
        "import os, shutil",
        "from http.cookiejar import MozillaCookieJar",
        "class YoutubeDL:",
        "    def __init__(self, params=None):",
        "        self.params = dict(params or {})",
        "        self.cookiejar = MozillaCookieJar()",
        "    def get_info_extractor(self, name):",
        "        return None",
        "    def extract_info(self, url, download=False):",
        `        with open(${JSON.stringify(extractLog)}, 'a') as f:`,
        "            f.write(str(os.getpid()) + '\\n')",
        "        return {",
        "            'id': 'rng11111111',",
        "            'ext': 'm4a',",
        "            'title': 'Get Lucky',",
        "            'track': 'Get Lucky',",
        "            'artist': 'Daft Punk',",
        "            'album': 'Random Access Memories',",
        `            'url': ${JSON.stringify(audioUrl)},`,
        "            'protocol': 'http',",
        `            'filesize': ${rawAudio.length},`,
        "            'http_headers': {'X-Test': '1'},",
        "        }",
        "    def prepare_filename(self, info):",
        "        tmpl = self.params['outtmpl']['default']",
        "        return tmpl.replace('%(id)s', info['id']).replace('%(ext)s', info['ext'])",
        "    def process_ie_result(self, info, download=True):",
        `        shutil.copyfile(${JSON.stringify(sampleAudio)}, self.prepare_filename(info))`,
      ].join("\n");
      execFileSync("python3", [
        "-c",
        [
          "import io, sys, zipfile",
          "buf = io.BytesIO()",
          "with zipfile.ZipFile(buf, 'w') as zf:",
          "    zf.writestr('yt_dlp/__init__.py', sys.argv[2])",
          "with open(sys.argv[1], 'wb') as f:",
          "    f.write(b'#!/usr/bin/env python3\\n' + buf.getvalue())",
        ].join("\n"),
        zipPath,
        moduleCode,
      ]);
      await chmod(zipPath, 0o755);

      warmUpYtdlpFast(zipPath, { allowInTest: true });
      const prefetched = await prefetchYtdlpExtract(
        zipPath,
        "https://music.youtube.com/watch?v=rng11111111",
        { allowInTest: true },
      );
      assert.ok(prefetched);

      const dir1 = path.join(tempDir, "dl-range-1");
      await mkdir(dir1, { recursive: true });
      const out1 = await downloadAudioFast({
        binary: zipPath,
        url: "https://www.youtube.com/watch?v=rng11111111",
        directory: dir1,
        isSong: true,
        timeoutMs: 15_000,
        allowInTest: true,
      });
      assert.ok(out1);
      assert.equal(seenRanges.length, 4);
      assert.match(seenRanges[0] ?? "", /^bytes=0-/);
      const extractsAfterPrefetch = (await readFile(extractLog, "utf8")).trim().split("\n");
      assert.equal(extractsAfterPrefetch.length, 1);
      const parsed1 = await parseFile(out1.path);
      assert.ok((parsed1.format.duration ?? 0) > 75);
      assert.equal(out1.sourceMetadata.title, "Get Lucky");
      assert.deepEqual(out1.sourceMetadata.artists, ["Daft Punk"]);

      failRange = true;
      const dir2 = path.join(tempDir, "dl-range-fallback");
      await mkdir(dir2, { recursive: true });
      const out2 = await downloadAudioFast({
        binary: zipPath,
        url: "https://music.youtube.com/watch?v=rng11111111",
        directory: dir2,
        isSong: true,
        timeoutMs: 15_000,
        allowInTest: true,
      });
      assert.ok(out2);
      const parsed2 = await parseFile(out2.path);
      assert.ok((parsed2.format.duration ?? 0) < 3);
      assert.equal(out2.sourceMetadata.title, "Get Lucky");
    } finally {
      server.close();
    }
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
