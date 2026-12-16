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
  extractYoutubeSourceTags,
  invalidatePrimedYoutubeSession,
  isPythonZipapp,
  parseSetCookiesToNetscape,
  prefetchYtdlpExtract,
  resolveExecutablePath,
  searchVideosFast,
  shutdownYtdlpWorkers,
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

afterEach(async () => {
  vi.restoreAllMocks();
  shutdownYtdlpWorkers();
  clearPrefetchedYtdlpExtractions();
  clearPrefetchedYoutubeWebVideoSearches();
  await invalidatePrimedYoutubeSession();
});

afterAll(async () => {
  shutdownYtdlpWorkers();
  await invalidatePrimedYoutubeSession();
  await rm(tempDir, { recursive: true, force: true });
});

function stubYoutubeSessionFetch() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    const headers = new Headers();
    headers.append(
      "set-cookie",
      "VISITOR_INFO1_LIVE=abc123; Domain=.youtube.com; Path=/; Secure; Expires=Wed, 01 Jan 2031 00:00:00 GMT",
    );
    headers.append("set-cookie", "YSC=xyz789; Domain=.youtube.com; Path=/; HttpOnly");
    return new Response('<html>"visitorData":"CgtTestVisitor123"</html>', { status: 200, headers });
  });
}

function createFakeZipapp(zipPath: string, pidLogPath: string) {
  const moduleCode = [
    "import os, shutil, time",
    "from http.cookiejar import MozillaCookieJar",
    "class YoutubeDL:",
    "    def __init__(self, params=None):",
    "        self.params = dict(params or {})",
    "        self.cookiejar = MozillaCookieJar()",
    "    def extract_info(self, url, download=False):",
    `        with open(${JSON.stringify(pidLogPath)}, 'a') as f:`,
    "            f.write(str(os.getpid()) + '\\n')",
    "        if 'fail-403' in url:",
    "            raise RuntimeError('HTTP Error 403: Forbidden')",
    "        if 'fail-429' in url:",
    "            raise RuntimeError('HTTP Error 429: Too Many Requests')",
    "        if 'hang-abort' in url:",
    "            time.sleep(30)",
    "        if url.startswith('ytsearch'):",
    "            return {",
    "                'entries': [",
    "                    {",
    "                        'id': 'srch1111111',",
    "                        'title': 'Radiohead - Creep',",
    "                        'webpage_url': 'https://www.youtube.com/watch?v=srch1111111',",
    "                        'channel': 'Radiohead',",
    "                        'duration': 239,",
    "                        'live_status': 'not_live',",
    "                    }",
    "                ]",
    "            }",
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

test("parseSetCookiesToNetscape formats YouTube Set-Cookie headers cleanly", () => {
  const netscape = parseSetCookiesToNetscape([
    "VISITOR_INFO1_LIVE=tok1; Domain=.youtube.com; Path=/; Secure; Expires=Wed, 01 Jan 2031 00:00:00 GMT",
    "YSC=tok2; Domain=youtube.com; Path=/watch",
  ]);
  assert.match(netscape, /^# Netscape HTTP Cookie File\n/);
  assert.match(netscape, /\.youtube\.com\tTRUE\t\/\tTRUE\t\d+\tVISITOR_INFO1_LIVE\ttok1/);
  assert.match(netscape, /\.youtube\.com\tTRUE\t\/watch\tFALSE\t0\tYSC\ttok2/);
});

test("extractYoutubeSourceTags keeps YouTube Music dashes intact and splits video titles", () => {
  assert.deepEqual(
    extractYoutubeSourceTags(
      {
        title: "Hey Jude - Remastered 2015",
        track: "Hey Jude - Remastered 2015",
        artist: "The Beatles",
        album: "1 (Remastered)",
      },
      true,
    ),
    {
      title: "Hey Jude - Remastered 2015",
      artist: "The Beatles",
      album: "1 (Remastered)",
    },
  );
  assert.deepEqual(
    extractYoutubeSourceTags(
      {
        title: "Shawn Mendes - Stitches (Official Audio)",
        uploader: "Random Channel",
      },
      false,
    ),
    {
      title: "Stitches (Official Audio)",
      artist: "Shawn Mendes",
      album: "",
    },
  );
});

test(
  "persistent Python yt-dlp worker reuses one process, writes clean tags, aborts, and falls back on errors",
  { skip: process.platform === "win32" || !hasPython3 || !hasFfmpeg },
  async () => {
    const zipPath = path.join(tempDir, "fake-yt-dlp");
    const pidLog = path.join(tempDir, "worker-pids.txt");
    createFakeZipapp(zipPath, pidLog);
    await chmod(zipPath, 0o755);

    const nodeScript = path.join(tempDir, "node-yt-dlp");
    await writeFile(nodeScript, `#!${process.execPath}\nconsole.log('ok');\n`);
    await chmod(nodeScript, 0o755);

    assert.equal(isPythonZipapp(zipPath).zipapp, true);
    assert.equal(isPythonZipapp(nodeScript).zipapp, false);

    const fetchSpy = stubYoutubeSessionFetch();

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
    const parsed1 = await parseFile(out1);
    assert.equal(parsed1.common.title, "Hey Jude - Remastered 2015");
    assert.equal(parsed1.common.artist, "The Beatles");
    assert.equal(parsed1.common.album, "1 (Remastered)");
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
    const parsed2 = await parseFile(out2);
    assert.equal(parsed2.common.title, "Creep (Official Audio)");
    assert.equal(parsed2.common.artist, "Radiohead");

    const searchEntries = await searchVideosFast({
      binary: zipPath,
      query: "Radiohead Creep",
      limit: 5,
      timeoutMs: 15_000,
      allowInTest: true,
    });
    assert.deepEqual(searchEntries, [
      {
        id: "srch1111111",
        title: "Radiohead - Creep",
        webpage_url: "https://www.youtube.com/watch?v=srch1111111",
        url: null,
        channel: "Radiohead",
        uploader: null,
        duration: 239,
        live_status: "not_live",
      },
    ]);
    assert.equal(
      await searchVideosFast({
        binary: zipPath,
        query: "fail-403",
        limit: 5,
        timeoutMs: 15_000,
        allowInTest: true,
      }),
      null,
    );
    await assert.rejects(
      searchVideosFast({
        binary: zipPath,
        query: "fail-429",
        limit: 5,
        timeoutMs: 15_000,
        allowInTest: true,
      }),
      /HTTP Error 429/,
    );

    const pids = (await readFile(pidLog, "utf8")).trim().split("\n");
    assert.equal(pids.length, 5);
    assert.equal(new Set(pids).size, 1);
    assert.equal(fetchSpy.mock.calls.length, 1);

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
  "fast CLI path passes primed cookies and skips webpage/JS runtime before remuxing",
  { skip: process.platform === "win32" || !hasFfmpeg },
  async () => {
    const cliPath = path.join(tempDir, "cli-yt-dlp");
    const seenArgsPath = path.join(tempDir, "cli-args.json");
    await writeFile(
      cliPath,
      [
        `#!${process.execPath}`,
        "const fs = require('node:fs');",
        "const args = process.argv.slice(2);",
        `fs.writeFileSync(${JSON.stringify(seenArgsPath)}, JSON.stringify(args));`,
        "const output = args[args.indexOf('-o') + 1].replace('%(id)s', 'cli12345678').replace('%(ext)s', 'm4a');",
        `fs.copyFileSync(${JSON.stringify(sampleAudio)}, output);`,
        "console.log(JSON.stringify({ id: 'cli12345678', ext: 'm4a', title: 'Creep', track: 'Creep', artist: 'Radiohead', album: 'Pablo Honey' }));",
      ].join("\n"),
    );
    await chmod(cliPath, 0o755);
    stubYoutubeSessionFetch();

    const dir = path.join(tempDir, "dl-cli");
    await mkdir(dir, { recursive: true });
    const out = await downloadAudioFast({
      binary: cliPath,
      url: "https://music.youtube.com/watch?v=cli12345678",
      directory: dir,
      isSong: true,
      timeoutMs: 15_000,
      allowInTest: true,
    });
    assert.ok(out);
    const seenArgs: string[] = JSON.parse(await readFile(seenArgsPath, "utf8"));
    assert.equal(seenArgs.includes("--no-js-runtimes"), true);
    assert.equal(seenArgs.includes("--fixup"), true);
    assert.equal(seenArgs.includes("--cookies"), true);
    const extractorArgs = seenArgs[seenArgs.indexOf("--extractor-args") + 1] ?? "";
    assert.match(extractorArgs, /player_skip=webpage,configs,initial_data/);
    assert.match(extractorArgs, /visitor_data=CgtTestVisitor123/);

    const parsed = await parseFile(out);
    assert.equal(parsed.common.title, "Creep");
    assert.equal(parsed.common.artist, "Radiohead");
    assert.equal(parsed.common.album, "Pablo Honey");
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

      const originalFetch = globalThis.fetch;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const target =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (target === "https://www.youtube.com/") {
          const headers = new Headers();
          headers.append("set-cookie", "VISITOR_INFO1_LIVE=abc; Domain=.youtube.com; Path=/");
          return new Response('<html>"visitorData":"CgtRangeTest"</html>', {
            status: 200,
            headers,
          });
        }
        return originalFetch(input, init);
      });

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
      const parsed1 = await parseFile(out1);
      assert.ok((parsed1.format.duration ?? 0) > 75);
      assert.equal(parsed1.common.title, "Get Lucky");
      assert.equal(parsed1.common.artist, "Daft Punk");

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
      const parsed2 = await parseFile(out2);
      assert.ok((parsed2.format.duration ?? 0) < 3);
      assert.equal(parsed2.common.title, "Get Lucky");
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
