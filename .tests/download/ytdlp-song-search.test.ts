import "../helpers/nodeExecutables.ts";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseFile } from "music-metadata";
import sharp from "sharp";
import * as v from "valibot";

import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";
import { requireFixture } from "../playlists/fixtures.ts";
import { recordRejectedSource } from "../../backend/services/downloadJobs/rejectedSources.ts";

const [
  state,
  { db },
  { downloadTracker },
  { processSourcePipelinePayload },
  { ytdlpSource },
  {
    clearPrefetchedYoutubeSongSearches,
    clearPrefetchedYoutubeWebVideoSearches,
    prefetchYoutubeSongSearch,
    youtubeSongSearch,
  },
  { processPipelinePayload },
  { prepareFastYtdlpTrackHere, resetFastYtdlpPrepareState, resolvePreviewHere },
  { getDownloadClient },
] = await setupIsolatedBackend(
  "ytdlp-song-search",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/download/sourcePipeline.ts"),
  () => import("../../backend/services/ytdlpSource.ts"),
  () => import("../../backend/services/apiClients/youtube.ts"),
  () => import("../../backend/services/downloadPipeline.ts"),
  () => import("../../backend/services/ytdlpPrepare.ts"),
  () => import("../../backend/services/download/downloadClientSettings.ts"),
);

type YtdlpPayload = import("../../backend/services/download/sourcePipeline.ts").SourcePayload;
type YtdlpHelpers = import("../../backend/services/download/sourcePipeline.ts").SourceHelpers;
type SongFixture = {
  track: string;
  artists: string[];
  album: string;
  duration: number;
  cover?: string;
  fileDuration?: number;
  fileAlbum?: string;
  channel?: string;
  live_status?: string;
};
type Fixtures = {
  songLists: Record<string, { id: string; title?: string }[]>;
  songs: Record<string, SongFixture>;
  videos: Record<string, { id: string; title: string; channel: string; duration: number }[]>;
  limited?: boolean;
  refused?: boolean;
};

const recorded: Fixtures = JSON.parse(
  await readFile(new URL("./ytdlp-song-search.fixtures.json", import.meta.url), "utf8"),
);
const binDir = path.join(state.baseDir, "bin");
const fixturePath = path.join(state.baseDir, "ytdlp-fixtures.json");
const logPath = path.join(state.baseDir, "ytdlp-calls.jsonl");
const audioPath = path.join(state.baseDir, "tone.m4a");
const previousPath = process.env.PATH;

await mkdir(binDir, { recursive: true });
execFileSync("ffmpeg", [
  "-v",
  "error",
  "-f",
  "lavfi",
  "-i",
  "sine=frequency=440",
  "-t",
  "10",
  "-c:a",
  "aac",
  "-b:a",
  "160k",
  audioPath,
]);
// Answers the way yt-dlp does from recorded JSON: video searches, and
// downloads tagged as `--embed-metadata` tags them, made by repeating one
// encoded tone to the song's length.
await writeFile(
  path.join(binDir, "yt-dlp"),
  [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    "const { execFileSync } = require('node:child_process');",
    `const fixtures = JSON.parse(fs.readFileSync(${JSON.stringify(fixturePath)}, 'utf8'));`,
    "const args = process.argv.slice(2);",
    "const target = args.at(-1);",
    "const lookup = !target.startsWith('ytsearch') && args.includes('--dump-json');",
    `fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify((lookup ? 'LOOKUP ' : '') + target) + '\\n');`,
    "if (target.startsWith('ytsearch')) {",
    "  if (fixtures.refused) { process.stderr.write('ERROR: Unable to download API page: [Errno 111] Connection refused'); process.exit(1); }",
    "  const videos = fixtures.videos[target.slice(target.indexOf(':') + 1)] || [];",
    "  process.stdout.write(videos.map((entry) => JSON.stringify(entry)).join('\\n'));",
    "  process.exit(0);",
    "}",
    "if (fixtures.limited) {",
    `  process.stderr.write("ERROR: [youtube] x: Video unavailable. This content isn't available, try again later. The current session has been rate-limited by YouTube for up to an hour. It is recommended to use \`-t sleep\` to add a delay between video requests to avoid exceeding the rate limit. For more information, refer to  https://github.com/yt-dlp/yt-dlp/wiki/Extractors#this-content-isnt-available-try-again-later");`,
    "  process.exit(1);",
    "}",
    "const id = new URL(target).searchParams.get('v');",
    "const song = fixtures.songs[id];",
    "if (lookup) {",
    "  if (!song) { process.stderr.write('ERROR: Video unavailable'); process.exit(1); }",
    "  process.stdout.write(JSON.stringify({ id, title: song.track, webpage_url: target, channel: song.channel || song.artists[0], uploader: song.channel || song.artists[0], duration: song.fileDuration || song.duration, album: song.fileAlbum || song.album, live_status: song.live_status || 'not_live' }) + '\\n');",
    "  process.exit(0);",
    "}",
    "if (!song) { process.stderr.write('ERROR: Sign in to confirm your age'); process.exit(1); }",
    "const parse = args.find((arg, index) => args[index - 1] === '--parse-metadata' && arg.startsWith('title:'));",
    "const pair = parse ? new RegExp(parse.slice(6).replace(/\\(\\?P</g, '(?<')).exec(song.track) : null;",
    "const artist = pair ? pair.groups.artist : song.artists.join(', ');",
    "const output = args[args.indexOf('-o') + 1].replace('%(id)s', id).replace('%(ext)s', 'm4a');",
    `execFileSync('ffmpeg', ['-v', 'error', '-y', '-stream_loop', '-1', '-i', ${JSON.stringify(audioPath)}, '-t', String(song.fileDuration || song.duration),`,
    "  '-c', 'copy', '-metadata', `title=${song.track}`,",
    "  '-metadata', `artist=${artist}`, '-metadata', `album=${song.fileAlbum || song.album}`, output]);",
  ].join("\n"),
);
await chmod(path.join(binDir, "yt-dlp"), 0o755);
process.env.PATH = `${binDir}${path.delimiter}${previousPath || ""}`;

let current = recorded;
let songSearches: string[] = [];

beforeEach(async () => {
  resetDatabase(db);
  failureReason = "";
  songSearches = [];
  await useFixtures(() => {});
  await writeFile(logPath, "");
  vi.spyOn(youtubeSongSearch, "search").mockImplementation(async (query) => {
    songSearches.push(`song search ${query}`);
    const list = current.songLists[query];
    if (!list) throw new Error("YouTube Music did not answer");
    return list.flatMap(({ id }) => {
      const song = current.songs[id];
      return song
        ? [
            {
              id,
              title: song.track,
              artists: song.artists,
              album: song.album,
              durationSec: song.duration,
              cover: song.cover ?? null,
            },
          ]
        : [];
    });
  });
});

afterAll(async () => {
  process.env.PATH = previousPath;
  await cleanupIsolatedState(state);
});

async function useFixtures(change: (fixtures: Fixtures) => void) {
  current = structuredClone(recorded);
  change(current);
  await writeFile(fixturePath, JSON.stringify(current));
}

async function calls() {
  const ran = (await readFile(logPath, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const raw: string = JSON.parse(line);
      if (raw.startsWith("LOOKUP ")) {
        const target = raw.slice("LOOKUP ".length);
        return `lookup ${new URL(target).searchParams.get("v")}`;
      }
      return raw.startsWith("ytsearch")
        ? `video search ${raw.slice(raw.indexOf(":") + 1)}`
        : `download ${new URL(raw).searchParams.get("v")}`;
    });
  return [...songSearches, ...ran];
}

let failureReason = "";
const failSource: YtdlpHelpers = {
  failOrTryNextSource: async (_payload, _job, reason) => {
    failureReason = reason;
    return null;
  },
};

async function runPipeline(payload: YtdlpPayload) {
  const result = await processSourcePipelinePayload(payload, ytdlpSource, failSource);
  if (result === null) return null;
  assert.equal(result.jobId, payload.jobId);
  assert.equal(result.source, "ytdlp");
  return result;
}

async function search(track: Parameters<typeof downloadTracker.addJob>[0]) {
  const jobId = downloadTracker.addJob(track, "ytdlp-song-search");
  assert.ok(jobId);
  const next = await runPipeline({ phase: "search", source: "ytdlp", jobId });
  assert.ok(next, failureReason);
  assert.equal(next.phase, "download");
  assert.ok(next.candidates);
  return { jobId, next: { ...next, candidates: next.candidates } };
}

const choices = (next: Awaited<ReturnType<typeof search>>["next"]) =>
  next.candidates.map((entry) => [entry.raw.id, entry.evaluation?.decision]);

test("YouTube Music search reads a song's artists, album, length, and cover", async () => {
  const page: unknown = JSON.parse(
    await readFile(new URL("./youtube-music-search.fixtures.json", import.meta.url), "utf8"),
  );
  vi.restoreAllMocks();
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(page));
  assert.deepEqual(await youtubeSongSearch.search("recorded"), [
    {
      id: "FfaeB0jZAso",
      title: "I Caught Fire",
      artists: ["The Used"],
      album: "In Love and Death",
      durationSec: 205,
      cover:
        "https://yt3.googleusercontent.com/lftLAYNdviL-TyJlf41yA682OeLiOnMbMaQU07leruBVVmyoP3dn4OjGG5QqCiUJrGEpkaiqAXYXC4hU=w1200-h1200-l90-rj",
    },
    {
      id: "nbwn21TU4ec",
      title: "Under Pressure (Single Version; 2017 Remaster)",
      artists: ["Queen", "David Bowie"],
      album: "A New Career in a New Town (1977 - 1982)",
      durationSec: 249,
      cover:
        "https://yt3.googleusercontent.com/yQB8-HW-B1HdK2VCuIiVWGSmcHC_C7R7RxgeCBbfAW08ark7s8iYoqMXO8bYwHKNf1xJpOb2uCuMtkvI=w1200-h1200-l90-rj",
    },
    {
      id: "iCTdbOxpVNk",
      title: "Still Mad",
      artists: ["Artem Lidvall"],
      album: "Mind Conflict",
      durationSec: 336,
      cover:
        "https://yt3.googleusercontent.com/UQNNiLjracajxkNN6U3ggqUwhYY3tJjiuwQcfqcPo8mOEDjmuWPx0BG29Sf-PrNbfLa3ORxLx8coKL39UA=w1200-h1200-l90-rj",
    },
  ]);
});

test("prefetched YouTube Music song search reuses the in-flight request once and recovers from failure", async () => {
  const page: unknown = JSON.parse(
    await readFile(new URL("./youtube-music-search.fixtures.json", import.meta.url), "utf8"),
  );
  vi.restoreAllMocks();
  clearPrefetchedYoutubeSongSearches();
  let calls = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    calls += 1;
    if (calls === 2) return new Response("error", { status: 503 });
    return Response.json(page);
  });

  void prefetchYoutubeSongSearch("The Used I Caught Fire");
  const first = await youtubeSongSearch.search("The Used I Caught Fire");
  assert.equal(calls, 1);
  assert.equal(first[0]?.id, "FfaeB0jZAso");

  void prefetchYoutubeSongSearch("Retry Query");
  const retried = await youtubeSongSearch.search("Retry Query");
  assert.equal(calls, 3);
  assert.equal(retried[0]?.id, "FfaeB0jZAso");
  clearPrefetchedYoutubeSongSearches();
});

test("a download uses the search the main server already started", async () => {
  const page: unknown = JSON.parse(
    await readFile(new URL("./youtube-music-search.fixtures.json", import.meta.url), "utf8"),
  );
  vi.restoreAllMocks();
  clearPrefetchedYoutubeSongSearches();
  let calls = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    calls += 1;
    return Response.json(page);
  });
  const { runYtdlpCommand } = await import("../../backend/services/ytdlpClient.ts");
  const request = v.object({
    requestId: v.number(),
    method: v.string(),
    args: v.array(v.unknown()),
  });
  void prefetchYoutubeSongSearch("The Used I Caught Fire");
  const [started, none] = [
    await runYtdlpCommand("ytdlp:songSearch", ["The Used I Caught Fire"]),
    await runYtdlpCommand("ytdlp:songSearch", ["The Used I Caught Fire"]),
  ];
  assert.equal(none, null);
  const asked: string[] = [];
  const send = process.send;
  vi.stubEnv("AURRAL_BACKGROUND_WORKER_GROUP", "download-pipeline");
  Object.assign(process, {
    send(message: unknown) {
      const { requestId, method } = v.parse(request, message);
      asked.push(method);
      const result = asked.length === 1 ? started : null;
      process.emit(
        "message",
        { type: "download-owner-client-response", requestId, result },
        undefined,
      );
      return true;
    },
  });
  try {
    assert.equal((await youtubeSongSearch.search("The Used I Caught Fire"))[0]?.id, "FfaeB0jZAso");
    assert.equal(calls, 1);
    await youtubeSongSearch.search("The Used I Caught Fire");
    assert.equal(calls, 2);
  } finally {
    Object.assign(process, { send });
    vi.unstubAllEnvs();
  }
  assert.deepEqual(asked, ["ytdlp:songSearch", "ytdlp:songSearch"]);
});

for (const { name, track, chosen } of [
  {
    name: "accepts the one song that names the requested artist, title, and length",
    track: {
      artistName: "Daft Punk",
      trackName: "Get Lucky",
      albumName: "Random Access Memories",
      durationMs: 369000,
    },
    chosen: [["4D7u5KF7SP8", "accept"]],
  },
  {
    name: "rejects a tribute act and a cover by their artists",
    track: {
      artistName: "Queen",
      trackName: "Bohemian Rhapsody",
      albumName: "A Night at the Opera",
      durationMs: 354000,
    },
    chosen: [["BSTsnWoslP4", "accept"]],
  },
  {
    name: "keeps a compilation copy of the same recording to check after the album's",
    track: {
      artistName: "The Used",
      trackName: "Let It Bleed",
      albumName: "In Love and Death",
      durationMs: 190693,
    },
    chosen: [
      ["tMgH40LmQds", "accept"],
      ["Fs3h2a-JxHA", "verify"],
    ],
  },
]) {
  test(`yt-dlp YouTube Music search ${name}`, async () => {
    const { next } = await search(track);
    assert.deepEqual(choices(next), chosen);
    assert.deepEqual(await calls(), [`song search ${track.artistName} ${track.trackName}`]);
  });
}

async function useArtistUpload() {
  await useFixtures((fixtures) => {
    fixtures.songLists["Stub Artist Stub Title"] = [{ id: "OFFICIALAUD" }];
    fixtures.songs.OFFICIALAUD = {
      track: "Stub Title",
      artists: ["Stub Artist"],
      album: "Other Album",
      duration: 206,
    };
    fixtures.videos["Stub Artist Stub Title"] = [
      {
        id: "OFFICIALAUD",
        title: "Stub Artist - Stub Title",
        channel: "Stub Artist - Topic",
        duration: 206,
      },
      {
        id: "REUPLOAD001",
        title: "Stub Artist - Stub Title (Lyrics)",
        channel: "7clouds",
        duration: 196,
      },
    ];
  });
}

test("yt-dlp searches the artist's own upload when YouTube Music lists it on another album", async () => {
  await useArtistUpload();
  const { next } = await search({
    artistName: "Stub Artist",
    trackName: "Stub Title",
    albumName: "Requested Album",
    durationMs: 200000,
  });
  assert.equal(next.candidates[0]?.raw.id, "OFFICIALAUD");
  assert.equal("song" in next.candidates[0].raw, false);
  assert.deepEqual(await calls(), [
    "song search Stub Artist Stub Title",
    "video search Stub Artist Stub Title",
  ]);
});

test("yt-dlp offers a song once when the video search finds it again", async () => {
  await useArtistUpload();
  const { next } = await search({
    artistName: "Stub Artist",
    trackName: "Stub Title",
    albumName: "Other Album",
    durationMs: 197000,
  });
  assert.deepEqual(choices(next), [
    ["REUPLOAD001", "accept"],
    ["OFFICIALAUD", "review"],
  ]);
});

test("yt-dlp searches videos when the only YouTube Music song is one the user denied", async () => {
  await useFixtures((fixtures) => {
    fixtures.songs.FfaeB0jZAso = {
      track: "I Caught Fire",
      artists: ["The Used"],
      album: "In Love and Death",
      duration: 205,
    };
  });
  const track = {
    artistName: "The Used",
    trackName: "I Caught Fire",
    albumName: "In Love and Death",
    durationMs: 204760,
  };
  const jobId = downloadTracker.addJob(track, "ytdlp-song-search");
  assert.ok(jobId != null);
  downloadTracker.recordDeniedSource(jobId, "ytdlp", "FfaeB0jZAso");
  await runPipeline({ phase: "search", source: "ytdlp", jobId });
  assert.deepEqual((await calls()).slice(0, 2), [
    "song search The Used I Caught Fire",
    "video search The Used I Caught Fire",
  ]);
});

const help = {
  N4KvafPbauw: { track: "Help! (Remastered 2015)", album: "1", duration: 139 },
  MKUex3fci5c: { track: "Help! (Remastered 2009)", album: "Help!", duration: 140 },
  STEREOMIX01: { track: "Help! (2015 Stereo Mix)", album: "The Beatles 1962-1966", duration: 139 },
  HELPCOVER01: {
    track: "Help!",
    album: "Beatles Forever",
    duration: 141,
    artists: ["The Mersey Tribute"],
  },
  HELPCOVER02: { track: "Help!", album: "Help!", duration: 152, artists: ["Sound-Alike Studio"] },
};

async function useHelpSongs(
  ids: (keyof typeof help)[],
  change: (fixtures: Fixtures) => void = () => {},
) {
  await useFixtures((fixtures) => {
    fixtures.songLists["The Beatles Help!"] = ids.map((id) => ({ id }));
    for (const id of ids) fixtures.songs[id] = { artists: ["The Beatles"], ...help[id] };
    change(fixtures);
  });
}

test("yt-dlp accepts only the requested album's copy of a song outright and rejects another mix", async () => {
  await useHelpSongs(["N4KvafPbauw", "STEREOMIX01", "MKUex3fci5c"]);
  const { next } = await search({
    artistName: "The Beatles",
    trackName: "Help!",
    albumName: "Help!",
    durationMs: 138000,
  });
  assert.deepEqual(choices(next), [
    ["MKUex3fci5c", "accept"],
    ["N4KvafPbauw", "verify"],
  ]);
});

test("yt-dlp imports the requested album's song that YouTube Music labels mono", async () => {
  const satisfaction = "(I Can't Get No) Satisfaction";
  const songs: [string, string, string, string, number][] = [
    ["eUpb-ALfUzc", `${satisfaction} (Mono)`, "Out Of Our Heads", "The Rolling Stones", 223],
    [
      "MSSxnv1_J2g",
      `${satisfaction} (Mono)`,
      "The Rolling Stones In Mono",
      "The Rolling Stones",
      223,
    ],
    [
      "hLJju4s8HZU",
      "[I Can't Get No] Satisfaction",
      "40th Anniversary Special Live from the MGM Grand in Las Vegas",
      "The Four Tops",
      161,
    ],
  ];
  await useFixtures((fixtures) => {
    fixtures.songLists[`The Rolling Stones ${satisfaction}`] = songs.map(([id]) => ({ id }));
    for (const [id, track, album, artist, duration] of songs) {
      fixtures.songs[id] = { track, artists: [artist], album, duration };
    }
  });
  const { jobId, next: download } = await search({
    artistName: "The Rolling Stones",
    trackName: satisfaction,
    albumName: "Out of Our Heads",
    durationMs: 222000,
  });
  assert.equal(download.phase, "download");
  assert.deepEqual(choices(download), [
    ["eUpb-ALfUzc", "accept"],
    ["MSSxnv1_J2g", "verify"],
  ]);
  const finalize = await runPipeline({ ...download, destination: "ytdlp-song-search" });
  assert.ok(finalize != null);
  await runPipeline(finalize);
  const job = downloadTracker.getJob(jobId);
  assert.ok(job != null);
  assert.equal(job.status, "done", job.error || "");
  assert.equal(job.releaseGuid, "eUpb-ALfUzc");
});

test("yt-dlp finds the requested album's copy of a song listed below another album's", async () => {
  await useHelpSongs(["N4KvafPbauw", "HELPCOVER01", "HELPCOVER02", "MKUex3fci5c"]);
  const { next } = await search({
    artistName: "The Beatles",
    trackName: "Help!",
    albumName: "Help!",
    durationMs: 138000,
  });
  assert.deepEqual(choices(next), [
    ["MKUex3fci5c", "accept"],
    ["N4KvafPbauw", "verify"],
  ]);
});

for (const { name, albumName = "1", fileAlbum, imported } of [
  {
    name: "imports a song file 5 seconds longer than the request on the requested album",
    imported: true,
  },
  {
    name: "holds a song file 5 seconds longer than the request on another album",
    albumName: "Help!",
    imported: false,
  },
  {
    name: "holds a song file 5 seconds longer than the request when its own tag names another album",
    fileAlbum: "Help!",
    imported: false,
  },
]) {
  test(`yt-dlp ${name}`, async () => {
    await useHelpSongs(["N4KvafPbauw"], (fixtures) => {
      Object.assign(requireFixture(fixtures.songs.N4KvafPbauw), { fileDuration: 143, fileAlbum });
    });
    const { jobId, next: download } = await search({
      artistName: "The Beatles",
      trackName: "Help!",
      albumName,
      durationMs: 138000,
    });
    assert.equal(download.phase, "download");
    const finalize = await runPipeline({ ...download, destination: "ytdlp-song-search" });
    assert.ok(finalize != null);
    assert.equal(finalize.phase, "finalize");
    await runPipeline(finalize);
    const job = downloadTracker.getJob(jobId);
    assert.ok(job);
    assert.equal(job.status === "done", imported);
  });
}

test("yt-dlp keeps searching after an artist upload whose title only partly matches", async () => {
  const trackName = "This Is A Longer Exact Track Title";
  const query = `Stub Artist ${trackName}`;
  await useFixtures((fixtures) => {
    fixtures.songLists[query] = [];
    fixtures.videos[query] = [
      {
        id: "CONCEPT0001",
        title: `Stub Artist - ${trackName} (Concept)`,
        channel: "Stub Artist - Topic",
        duration: 200,
      },
    ];
    fixtures.videos[`${query} official audio`] = [
      {
        id: "OFFICIALAUD",
        title: `Stub Artist - ${trackName} (Official Audio)`,
        channel: "Stub Artist - Topic",
        duration: 200,
      },
    ];
  });
  const { next } = await search({
    artistName: "Stub Artist",
    trackName,
    durationMs: 200000,
  });
  assert.equal(next.candidates[0]?.raw.id, "OFFICIALAUD");
  assert.deepEqual(await calls(), [
    `song search ${query}`,
    `video search ${query}`,
    `video search ${query} official audio`,
  ]);
});

test("yt-dlp searches videos when no YouTube Music song is the requested recording", async () => {
  const { next } = await search({
    artistName: "宇多田ヒカル",
    artistAliases: ["Utada Hikaru", "Hikaru Utada"],
    trackName: "First Love",
    albumName: "First Love",
    durationMs: 257000,
  });
  assert.deepEqual(await calls(), [
    "song search 宇多田ヒカル First Love",
    "video search 宇多田ヒカル First Love",
  ]);
  assert.equal(next.candidates[0]?.raw.id, "o1sUaVJUeB0");
  assert.equal(
    next.candidates.some((entry) => "song" in entry.raw && entry.raw.song),
    false,
  );
});

test("yt-dlp tries the title before the artist when every video it found is unsuitable", async () => {
  await useFixtures((fixtures) => {
    fixtures.videos["Fallback Artist Fallback Song"] = [
      {
        id: "KARAOKE0001",
        title: "Fallback Song (Karaoke Version)",
        channel: "Sing King",
        duration: 200,
      },
    ];
    fixtures.videos["Fallback Song Fallback Artist"] = [
      {
        id: "OFFICIAL002",
        title: "Fallback Artist - Fallback Song",
        channel: "Fallback Artist - Topic",
        duration: 200,
      },
    ];
  });
  const { next } = await search({
    artistName: "Fallback Artist",
    trackName: "Fallback Song",
    albumName: "Fallback Album",
    durationMs: 200000,
  });
  assert.deepEqual(await calls(), [
    "song search Fallback Artist Fallback Song",
    "video search Fallback Artist Fallback Song",
    "video search Fallback Artist Fallback Song official audio",
    "video search Fallback Song Fallback Artist",
  ]);
  assert.equal(next.candidates[0]?.raw.id, "OFFICIAL002");
});

test("yt-dlp searches videos when the YouTube Music search fails", async () => {
  const { next } = await search({
    artistName: "Nirvana",
    trackName: "Come as You Are",
    albumName: "Nevermind",
    durationMs: 216000,
  });
  assert.deepEqual((await calls()).slice(0, 2), [
    "song search Nirvana Come as You Are",
    "video search Nirvana Come as You Are",
  ]);
  assert.equal(next.phase, "download");
});

for (const track of [
  {
    artistName: "Black Sabbath",
    trackName: "Black Sabbath",
    albumName: "Black Sabbath",
    durationMs: 379893,
  },
  {
    artistName: "宇多田ヒカル",
    artistAliases: ["Hikaru Utada"],
    trackName: "First Love - From THE FIRST TAKE",
    albumName: "First Love - From THE FIRST TAKE",
    durationMs: 259000,
  },
]) {
  test(`yt-dlp imports the YouTube Music song "${track.trackName}" by its own tags`, async () => {
    const { jobId, next: download } = await search(track);
    assert.equal(download.phase, "download");
    const finalize = await runPipeline({ ...download, destination: "ytdlp-song-search" });
    assert.ok(finalize != null);
    assert.equal(finalize.phase, "finalize");
    const result = await runPipeline(finalize);
    assert.equal(result, null);
    const job = downloadTracker.getJob(jobId);
    assert.ok(job != null);
    assert.equal(job.status, "done", job.error || "");
    assert.equal(job.releaseGuid, requireFixture(download.candidates[0]).raw.id);
    assert.ok(job.finalPath);
    await access(job.finalPath);
    const { common } = await parseFile(job.finalPath);
    assert.equal(common.title, track.trackName);
    assert.ok(finalize.downloadedPath);
    await assert.rejects(access(path.dirname(finalize.downloadedPath)));
  });
}

const dreams = {
  artistName: "Fleetwood Mac",
  trackName: "Dreams",
  albumName: "Rumours",
  durationMs: 257000,
};
const COVER = "https://yt3.googleusercontent.com/cover=w1200-h1200-l90-rj";
const jpeg = await sharp({
  create: { width: 1200, height: 1200, channels: 3, background: "#c33" },
})
  .jpeg()
  .toBuffer();

async function useCover(answer: () => Response) {
  await useFixtures((fixtures) => {
    requireFixture(fixtures.songs.swJOIjjW69U).cover = COVER;
    requireFixture(fixtures.songs["5oWyMakvQew"]).cover = COVER;
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    assert.equal(String(input), COVER);
    return answer();
  });
}

async function importDreams() {
  const { jobId, next } = await search(dreams);
  const finalize = await runPipeline({ ...next, destination: "ytdlp-cover" });
  assert.ok(finalize);
  await runPipeline(finalize);
  const job = downloadTracker.getJob(jobId);
  assert.equal(job?.status, "done", job?.error || "");
  assert.ok(job.finalPath);
  return (await parseFile(job.finalPath)).common;
}

test("yt-dlp keeps a YouTube Music song's cover through its import", async () => {
  await useCover(() => new Response(jpeg, { headers: { "content-type": "image/jpeg" } }));
  const { title, picture } = await importDreams();
  assert.equal(title, "Dreams");
  assert.equal(picture?.length, 1);
  assert.equal(picture[0]?.format, "image/jpeg");
  assert.deepEqual(Buffer.from(picture[0]?.data ?? []), jpeg);
});

test("yt-dlp imports a YouTube Music song whose cover cannot be fetched", async () => {
  await useCover(() => new Response("gone", { status: 404 }));
  assert.equal((await importDreams()).picture, undefined);
});

test("yt-dlp does not block download on cover fetch and writes cover with tags during finalize", async () => {
  let releaseCover: ((response: Response) => void) | undefined;
  const coverReady = new Promise<Response>((resolve) => {
    releaseCover = resolve;
  });
  await useFixtures((fixtures) => {
    requireFixture(fixtures.songs.swJOIjjW69U).cover = COVER;
    requireFixture(fixtures.songs["5oWyMakvQew"]).cover = COVER;
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    assert.equal(String(input), COVER);
    return coverReady;
  });

  const { jobId, next } = await search(dreams);
  const finalize = await runPipeline({ ...next, destination: "ytdlp-cover-async" });
  assert.ok(
    finalize && "downloadedPath" in finalize && typeof finalize.downloadedPath === "string",
  );
  assert.equal((await parseFile(finalize.downloadedPath)).common.picture, undefined);

  releaseCover?.(new Response(jpeg, { headers: { "content-type": "image/jpeg" } }));
  await runPipeline(finalize);

  const job = downloadTracker.getJob(jobId);
  assert.equal(job?.status, "done", job?.error || "");
  assert.ok(job.finalPath);
  const { title, picture } = (await parseFile(job.finalPath)).common;
  assert.equal(title, "Dreams");
  assert.equal(picture?.length, 1);
  assert.deepEqual(Buffer.from(picture[0]?.data ?? []), jpeg);
});

for (const { name, request, kept } of [
  { name: "keeps the cover of a song on the requested album", request: {}, kept: true },
  {
    name: "leaves the cover to the release group when the request has one",
    request: { albumMbid: "416bb5e5-c7d1-3977-8fd7-7c9daf6c2be6" },
    kept: false,
  },
  {
    name: "leaves out the cover of a song on another album",
    request: { albumName: "Greatest Hits" },
    kept: false,
  },
]) {
  test(`yt-dlp ${name}`, async () => {
    await useCover(() => assert.fail("a search fetches no cover"));
    const { next } = await search({ ...dreams, ...request });
    const song = next.candidates.find((entry) => entry.raw.id === "swJOIjjW69U");
    assert.ok(song && "cover" in song.raw);
    assert.equal(song.raw.cover, kept ? COVER : null);
  });
}

type SearchTrack = Parameters<typeof ytdlpSource.tracks.search>[0];

const flowDreams: SearchTrack = {
  artistName: "Fleetwood Mac",
  trackName: "Dreams",
  albumName: "Rumours",
  artistMbid: "bd13909f-1c29-4c27-a874-d4aaf27c5b1a",
  albumMbid: "416bb5e5-c7d1-3977-8fd7-7c9daf6c2be6",
  releaseMbid: null,
  trackMbid: null,
  recordingMbidAliases: [],
  releaseYear: null,
  durationMs: 257000,
  trackNumber: null,
  discNumber: null,
  albumTrackCount: null,
  albumTrackTitles: [],
  artistAliases: [],
  manualReplacementSearch: false,
  upgradeForJobId: null,
};

test("yt-dlp keeps a song's cover for a flow, whose files no album cover is written beside", async () => {
  await useCover(() => assert.fail("a search fetches no cover"));
  const results = await ytdlpSource.tracks.search(flowDreams, {
    upgrade: null,
    denied: new Set(),
    ephemeral: true,
  });
  const song = results.find((entry) => entry.id === "swJOIjjW69U");
  assert.ok(song && "cover" in song);
  assert.equal(song.cover, COVER);
});

test("yt-dlp leaves a release group's cover in charge for a library download", async () => {
  await useCover(() => assert.fail("a search fetches no cover"));
  const results = await ytdlpSource.tracks.search(flowDreams, {
    upgrade: null,
    denied: new Set(),
    ephemeral: false,
  });
  const song = results.find((entry) => entry.id === "swJOIjjW69U");
  assert.ok(song && "cover" in song);
  assert.equal(song.cover, null);
});

const MINUTE = 60 * 1000;

// The client remembers YouTube's limit, so each of these tests runs on a past
// day of its own.
let daysAgo = 10;
function usePastClock() {
  daysAgo -= 1;
  const start = Date.now() - daysAgo * 24 * 60 * MINUTE;
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  return (minutes: number) => vi.setSystemTime(start + minutes * MINUTE);
}

const step = async (payload: Parameters<typeof processPipelinePayload>[0] | null) => {
  assert.ok(payload);
  return processPipelinePayload(payload);
};

const activity = (jobId: string) =>
  db
    .prepare<[string], { status_label: string | null; subtitle: string | null }>(
      "SELECT status_label, subtitle FROM aurral_history WHERE id = 'aurral-track_download-' || ?",
    )
    .get(jobId);

test("an exact playlist video downloads that video without a text search when its length agrees", async () => {
  const jobId = downloadTracker.addJob(
    {
      artistName: "Wrong Artist",
      trackName: "Wrong Title",
      albumName: "Wrong Album",
      durationMs: 258000,
      sourceVideoId: "swJOIjjW69U",
    },
    "playlist-source",
  );
  assert.ok(jobId);
  const searched = requireFixture(
    await runPipeline({
      phase: "search",
      source: "ytdlp",
      jobId,
      allowedSources: ["ytdlp"],
    }),
  );
  assert.equal(searched.phase, "download");
  assert.equal(searched.candidateIndex, 0);
  assert.deepEqual(
    searched.candidates?.map((entry) => requireFixture(entry).raw.id),
    ["swJOIjjW69U"],
  );
  assert.deepEqual(await calls(), ["lookup swJOIjjW69U"]);

  let payload: Parameters<typeof step>[0] = searched;
  for (let turns = 0; payload && turns < 5; turns += 1) payload = await step(payload);
  assert.equal(payload, null);
  assert.equal(downloadTracker.getJob(jobId)?.status, "done");
  assert.deepEqual(await calls(), ["lookup swJOIjjW69U", "download swJOIjjW69U"]);
});

test("a playlist video that no longer exists falls back to a text search", async () => {
  const jobId = downloadTracker.addJob(
    { ...dreams, sourceVideoId: "unavailable" },
    "playlist-source",
  );
  assert.ok(jobId);
  const searched = requireFixture(
    await runPipeline({
      phase: "search",
      source: "ytdlp",
      jobId,
      allowedSources: ["ytdlp"],
    }),
  );
  assert.equal(searched.phase, "download");
  assert.ok(searched.candidates?.length);
  const asked = await calls();
  assert.ok(asked.includes("lookup unavailable"));
  assert.ok(asked.some((call) => call.startsWith("song search")));

  let payload: Parameters<typeof step>[0] = searched;
  for (let turns = 0; payload && turns < 5; turns += 1) payload = await step(payload);
  assert.equal(payload, null);
  assert.equal(downloadTracker.getJob(jobId)?.status, "done");
});

test("a refused video search waits before trying again instead of firing more queries", async () => {
  const at = usePastClock();
  await useFixtures((fixtures) => {
    fixtures.songLists = {};
    fixtures.refused = true;
  });
  const jobId = downloadTracker.addJob(dreams, "ytdlp-offline");
  assert.ok(jobId);
  const waiting = await step({ phase: "search", source: "ytdlp", jobId });
  assert.equal(waiting?.delaySeconds, 60);
  assert.equal((await calls()).filter((call) => call.startsWith("video search")).length, 1);
  at(1);
  await useFixtures(() => {});
  assert.equal((await step(waiting))?.phase, "download");
});

test("yt-dlp waits out YouTube's limit without asking YouTube again and then finishes the track", async () => {
  const at = usePastClock();
  await useFixtures((fixtures) => {
    fixtures.limited = true;
  });
  const jobId = downloadTracker.addJob(dreams, "ytdlp-limit");
  const otherId = downloadTracker.addJob(
    {
      artistName: "Daft Punk",
      trackName: "Get Lucky",
      albumName: "Random Access Memories",
      durationMs: 369000,
    },
    "ytdlp-limit",
  );
  assert.ok(jobId && otherId);
  const search = { phase: "search", source: "ytdlp" as const };
  const download = await step({ ...search, jobId, destination: "ytdlp-limit" });
  const otherDownload = await step({ ...search, jobId: otherId });
  assert.deepEqual([download?.phase, otherDownload?.phase], ["download", "download"]);
  const waiting = await step(download);
  assert.deepEqual([waiting?.phase, waiting?.delaySeconds], ["search", 15 * 60]);
  assert.deepEqual(activity(jobId), {
    status_label: "Waiting",
    subtitle: "YouTube is limiting downloads right now. Aurral continues by itself.",
  });
  const asked = await calls();

  at(5);
  for (const payload of [waiting, otherDownload]) {
    const next = await step(payload);
    assert.deepEqual([next?.phase, next?.delaySeconds], ["search", 10 * 60]);
  }
  assert.deepEqual(await calls(), asked);

  at(16);
  await useFixtures(() => {});
  const resumed = await step(waiting);
  assert.deepEqual([resumed?.phase, resumed?.delaySeconds], ["download", 0]);
  assert.equal(await step(await step(resumed)), null);
  assert.equal(downloadTracker.getJob(jobId)?.status, "done");
});

const audioFor = (url: string) => ({
  url: "https://audio.googlevideo.com/song",
  filesize: 1234,
  httpHeaders: {},
  info: { id: new URL(url).searchParams.get("v"), ext: "m4a" },
});

test("a rate limit on a prepared song stops fallback searches and further preparations", async () => {
  const at = usePastClock();
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(null, { status: 429 }));
  const prepare = (trackName: string) =>
    prepareFastYtdlpTrackHere({ artistName: "Artist", trackName });
  await prepare("First");
  at(5);
  await prepare("Second");
  assert.equal(fetchSpy.mock.calls.length, 1);
  at(16);
  await prepare("Third");
  assert.equal(fetchSpy.mock.calls.length, 2);
});

test("yt-dlp gives up on a track after YouTube limits it for six hours", async () => {
  const at = usePastClock();
  await useFixtures((fixtures) => {
    fixtures.limited = true;
  });
  const jobId = downloadTracker.addJob(dreams, "ytdlp-limit");
  assert.ok(jobId);
  let payload = await step({ phase: "search", source: "ytdlp", jobId });
  let minutes = 0;
  for (; payload && minutes < 600; minutes += 5) {
    at(minutes);
    payload = await step(payload);
  }
  const job = downloadTracker.getJob(jobId);
  assert.equal(job?.status, "failed");
  assert.match(job.error ?? "", /YouTube is limiting downloads right now/);
  assert.ok(minutes >= 360 && minutes <= 380, `gave up after ${minutes} minutes`);
});

test("yt-dlp keeps a chosen Manual Search result through YouTube's limit", async () => {
  const at = usePastClock();
  await useFixtures((fixtures) => {
    fixtures.limited = true;
  });
  const { jobId, next } = await search(dreams);
  const chosen = { ...next, manualSelection: true, destination: "ytdlp-limit" };
  const waiting = await step(chosen);
  assert.deepEqual(
    [waiting?.phase, waiting?.delaySeconds, waiting?.candidateIndex],
    ["download", 15 * 60, 0],
  );
  at(16);
  await useFixtures(() => {});
  const finalize = await step(waiting);
  assert.deepEqual([finalize?.phase, finalize?.delaySeconds], ["finalize", 0]);
  await step(finalize);
  assert.equal(downloadTracker.getJob(jobId)?.status, "done");
});

test("ListenBrainz previews without a duration need an exact YouTube Music match", async () => {
  const youtube = await import("../../backend/services/apiClients/youtube.ts");
  const song = {
    id: "FfaeB0jZAso",
    title: "I Caught Fire",
    artists: ["The Used"],
    album: "In Love and Death",
    durationSec: 205,
    cover: null,
  };
  vi.spyOn(youtube, "prefetchYoutubeSongSearch").mockResolvedValue([song]);
  const videos = vi.spyOn(youtube, "prefetchYoutubeWebVideoSearch").mockResolvedValue([]);
  const client = getDownloadClient("ytdlp");
  vi.spyOn(client, "keepRunning").mockImplementation(() => {});
  const preview = vi.spyOn(client, "previewAudio").mockResolvedValue({
    info: { id: song.id, ext: "m4a" },
    url: "https://audio.googlevideo.com/preview",
    filesize: 1234,
    httpHeaders: {},
  });
  const track = { artistName: "The Used", trackName: song.title, albumName: song.album };
  assert.equal((await resolvePreviewHere(track))?.info.id, song.id);
  assert.equal(
    (await resolvePreviewHere({ ...track, albumName: null }, undefined, "hover"))?.info.id,
    song.id,
  );
  assert.equal(videos.mock.calls.length, 0);
  assert.equal(await resolvePreviewHere({ ...track, albumName: "Other Album" }), null);
  assert.equal(await resolvePreviewHere({ ...track, artistName: "Other Artist" }), null);
  assert.equal(await resolvePreviewHere({ ...track, durationMs: 300_000 }), null);
  assert.equal(preview.mock.calls.length, 2);
});

test("a found song plays again without a search, until YouTube removes it", async () => {
  const youtube = await import("../../backend/services/apiClients/youtube.ts");
  const metadata = await import("../../backend/services/providers/metadataProvider.ts");
  const published = vi.spyOn(metadata, "getRecordingVideos").mockResolvedValue([]);
  const songOf = (id: string) => ({
    id,
    title: "I Caught Fire",
    artists: ["The Used"],
    album: "In Love and Death",
    durationSec: 205,
    cover: null,
  });
  const search = vi
    .spyOn(youtube, "prefetchYoutubeSongSearch")
    .mockResolvedValue([songOf("FfaeB0jZAso")]);
  vi.spyOn(youtube, "prefetchYoutubeWebVideoSearch").mockResolvedValue([]);
  const client = getDownloadClient("ytdlp");
  vi.spyOn(client, "keepRunning").mockImplementation(() => {});
  let removed = "";
  vi.spyOn(client, "previewAudio").mockImplementation(async (url) =>
    url.includes(removed || "none") ? null : audioFor(url),
  );
  const track = {
    artistName: "The Used",
    trackName: "I Caught Fire",
    albumName: "In Love and Death",
    trackMbid: "0f0b6b0e-6a10-4c8d-9d0c-0d1a3a0b7c11",
    durationMs: 205_000,
  };
  const played = async (from = track) => (await resolvePreviewHere(from))?.info.id;
  assert.equal(await played(), "FfaeB0jZAso");
  search.mockClear();
  published.mockClear();
  assert.equal(await played(), "FfaeB0jZAso");
  assert.equal(search.mock.calls.length + published.mock.calls.length, 0);

  assert.equal(await played({ ...track, trackName: "Take It Away" }), undefined);
  assert.equal(await played(), "FfaeB0jZAso");

  removed = "FfaeB0jZAso";
  search.mockResolvedValue([songOf("AbaeB0jZAso")]);
  assert.equal(await played(), "AbaeB0jZAso");
  search.mockClear();
  assert.equal(await played(), "AbaeB0jZAso");
  assert.equal(search.mock.calls.length, 0);

  const audio = vi.spyOn(client, "audio").mockImplementation(async (url) => audioFor(url));
  const found = vi.spyOn(youtubeSongSearch, "search").mockResolvedValue([songOf("NewaeB0jZAs")]);
  const downloads = async (from = track) => {
    const results = await ytdlpSource.tracks.search(
      { ...flowDreams, artistMbid: null, albumMbid: null, ...from },
      { upgrade: null, denied: new Set(), ephemeral: false },
    );
    return results.map(({ id }) => id);
  };
  assert.deepEqual(await downloads(), ["AbaeB0jZAso"]);
  assert.equal(found.mock.calls.length, 0);
  // Another album's copy is fine to hear, but a download looks for the right one.
  const other = { ...track, albumName: "Berth" };
  assert.deepEqual(await downloads(other), ["NewaeB0jZAs"]);
  audio.mockResolvedValue(null);
  assert.deepEqual(await downloads(), ["NewaeB0jZAs"]);

  recordRejectedSource(track, "ytdlp", "AbaeB0jZAso", { explicit: true });
  search.mockResolvedValue([songOf("AbaeB0jZAso"), songOf("NewaeB0jZAs")]);
  assert.equal(await played(), "NewaeB0jZAs");
});

test("a published video plays without waiting for a search only when it is the song", async () => {
  const youtube = await import("../../backend/services/apiClients/youtube.ts");
  const metadata = await import("../../backend/services/providers/metadataProvider.ts");
  const published = vi
    .spyOn(metadata, "getRecordingVideos")
    .mockResolvedValue(["LiveVersion", "RightSong11"]);
  const search = vi
    .spyOn(youtube, "prefetchYoutubeSongSearch")
    .mockReturnValue(new Promise(() => {}));
  const client = getDownloadClient("ytdlp");
  vi.spyOn(client, "keepRunning").mockImplementation(() => {});
  const audio = async (url: string) => {
    const found = audioFor(url);
    const live = found.info.id === "LiveVersion";
    return {
      ...found,
      info: {
        ...found.info,
        track: live ? "I Caught Fire (Live)" : "I Caught Fire",
        artists: [found.info.id === "OtherArtist" ? "Other Band" : "The Used"],
        album: live ? "Live" : found.info.id === "OtherAlbum1" ? "Singles" : "In Love and Death",
        duration: live ? 290 : found.info.id === "OtherAlbum1" ? 209 : 205,
      },
    };
  };
  vi.spyOn(client, "audio").mockImplementation((url) =>
    url.includes("NeverLoads1") ? new Promise(() => {}) : audio(url),
  );
  vi.spyOn(client, "previewAudio").mockImplementation(audio);
  const play = async (trackMbid: string) => {
    const found = await resolvePreviewHere({
      artistName: "The Used",
      trackName: "I Caught Fire",
      albumName: "In Love and Death",
      trackMbid,
      durationMs: 205_000,
    });
    return found?.info.id;
  };
  assert.equal(await play("0f0b6b0e-6a10-4c8d-9d0c-0d1a3a0b7c12"), "RightSong11");
  published.mockResolvedValue(["OtherArtist", "RightSong11"]);
  assert.equal(await play("0f0b6b0e-6a10-4c8d-9d0c-0d1a3a0b7c13"), "RightSong11");

  published.mockResolvedValue(["OtherAlbum1"]);
  assert.equal(await play("0f0b6b0e-6a10-4c8d-9d0c-0d1a3a0b7c15"), "OtherAlbum1");
  published.mockClear();
  assert.equal(await play("0f0b6b0e-6a10-4c8d-9d0c-0d1a3a0b7c15"), "OtherAlbum1");
  assert.equal(published.mock.calls.length, 0);

  published.mockResolvedValue(["NeverLoads1"]);
  search.mockResolvedValue([
    {
      id: "SearchFirst",
      title: "I Caught Fire",
      artists: ["The Used"],
      album: "In Love and Death",
      durationSec: 205,
      cover: null,
    },
  ]);
  assert.equal(await play("0f0b6b0e-6a10-4c8d-9d0c-0d1a3a0b7c14"), "SearchFirst");
});

test("a preview uses the official video when YouTube Music only has a longer version", async () => {
  const youtube = await import("../../backend/services/apiClients/youtube.ts");
  vi.spyOn(youtube, "prefetchYoutubeSongSearch").mockResolvedValue([
    {
      id: "IOqXiyqNAnU",
      title: "Summer of 69 (Classic Version)",
      artists: ["Bryan Adams"],
      album: "Classic",
      durationSec: 249,
      cover: null,
    },
  ]);
  const url = "https://www.youtube.com/watch?v=9f06QZCVUHg";
  const videos = vi.spyOn(youtube, "prefetchYoutubeWebVideoSearch").mockResolvedValue([
    {
      id: "9f06QZCVUHg",
      title: "Bryan Adams - Summer Of 69 (Official Music Video)",
      channel: "Bryan Adams",
      url,
      durationSec: 208,
      liveStatus: "",
    },
  ]);
  const client = getDownloadClient("ytdlp");
  vi.spyOn(client, "keepRunning").mockImplementation(() => {});
  const audio = {
    info: { id: "9f06QZCVUHg", ext: "m4a" },
    url: "https://audio.googlevideo.com/preview",
    filesize: 1234,
    httpHeaders: {},
  };
  const preview = vi.spyOn(client, "previewAudio").mockResolvedValue(audio);
  const track = {
    artistName: "Bryan Adams",
    trackName: "Summer of ’69",
    albumName: "Reckless",
    durationMs: 216_373,
  };
  const { previewStream } = await import("../../backend/services/previewStream.ts");
  vi.spyOn(globalThis, "fetch").mockImplementation(
    async () =>
      new Response(new Uint8Array(audio.filesize), {
        status: 206,
        headers: { "Content-Range": "bytes 0-1233/1234" },
      }),
  );
  const request = new Request("http://localhost/previews", { headers: { range: "bytes=0-3" } });
  const hover = previewStream(track, request, "resolve");
  const play = previewStream(track, request);
  assert.equal(await hover, null);
  assert.equal((await play)?.status, 206);
  assert.equal(videos.mock.calls.length, 2);
  assert.deepEqual(preview.mock.calls, [[url, { refresh: false }]]);

  // A hover still busy with a published video doesn't hold up playing the official one.
  const metadata = await import("../../backend/services/providers/metadataProvider.ts");
  vi.spyOn(metadata, "getRecordingVideos").mockResolvedValue(["SlowVideo11"]);
  const slow = Promise.withResolvers<null>();
  vi.spyOn(client, "audio").mockReturnValue(slow.promise);
  const recording = { ...track, trackMbid: "0f0b6b0e-6a10-4c8d-9d0c-0d1a3a0b7c15" };
  const slowHover = previewStream(recording, request, "resolve");
  assert.equal((await previewStream(recording, request))?.status, 206);
  slow.resolve(null);
  assert.equal(await slowHover, null);

  preview.mockResolvedValue({ ...audio, info: { ...audio.info, id: "IOqXiyqNAnU" } });
  assert.equal(await resolvePreviewHere(track), null);
});

test("prepareFastYtdlpTrackHere falls back to video prefetch when songs are review-only and dedupes", async () => {
  resetFastYtdlpPrepareState();
  clearPrefetchedYoutubeSongSearches();
  clearPrefetchedYoutubeWebVideoSearches();
  const ytdlp = getDownloadClient("ytdlp");
  const prefetchedUrls: string[] = [];
  vi.spyOn(ytdlp, "keepRunning").mockImplementation(() => {});
  vi.spyOn(ytdlp, "audio").mockImplementation((url: string) => {
    prefetchedUrls.push(url);
    return Promise.resolve(audioFor(url));
  });

  vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as {
      context?: { client?: { clientName?: string } };
      query?: string;
    };
    if (body.context?.client?.clientName === "WEB_REMIX") {
      return Response.json({
        contents: {
          tabbedSearchResultsRenderer: {
            tabs: [
              {
                tabRenderer: {
                  selected: true,
                  content: {
                    sectionListRenderer: {
                      contents: [
                        {
                          musicShelfRenderer: {
                            title: { runs: [{ text: "Songs" }] },
                            contents: [
                              {
                                musicResponsiveListItemRenderer: {
                                  playlistItemData: { videoId: "rev11111111" },
                                  flexColumns: [
                                    {
                                      musicResponsiveListItemFlexColumnRenderer: {
                                        text: { runs: [{ text: "Time" }] },
                                      },
                                    },
                                    {
                                      musicResponsiveListItemFlexColumnRenderer: {
                                        text: {
                                          runs: [
                                            { text: "Pink Floyd" },
                                            { text: " • " },
                                            {
                                              text: "The Dark Side of the Moon",
                                              navigationEndpoint: {
                                                browseEndpoint: { browseId: "MPREb_dsotm" },
                                              },
                                            },
                                            { text: " • " },
                                            { text: "6:54" },
                                          ],
                                        },
                                      },
                                    },
                                  ],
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
            ],
          },
        },
      });
    }
    return Response.json({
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
                          videoId: "vid22222222",
                          title: { runs: [{ text: "Pink Floyd - Time (Official Audio)" }] },
                          ownerText: { runs: [{ text: "Pink Floyd" }] },
                          lengthText: { simpleText: "7:03" },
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
    });
  });

  const track = {
    artistName: "Pink Floyd",
    trackName: "Time",
    albumName: "The Dark Side of the Moon",
    durationMs: 423_000,
  };
  assert.equal(await prepareFastYtdlpTrackHere(track), true);
  assert.deepEqual(prefetchedUrls, ["https://www.youtube.com/watch?v=vid22222222"]);
  assert.equal(await prepareFastYtdlpTrackHere(track), false);
  resetFastYtdlpPrepareState();
});

test("prepareFastYtdlpTrackHere respects busy downloads by default and bypasses when requested for an active job", async () => {
  resetFastYtdlpPrepareState();
  clearPrefetchedYoutubeSongSearches();
  clearPrefetchedYoutubeWebVideoSearches();
  const ytdlp = getDownloadClient("ytdlp");
  const prefetchedUrls: string[] = [];
  vi.spyOn(ytdlp, "keepRunning").mockImplementation(() => {});
  vi.spyOn(ytdlp, "audio").mockImplementation((url: string) => {
    prefetchedUrls.push(url);
    return Promise.resolve(audioFor(url));
  });
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({
      contents: {
        tabbedSearchResultsRenderer: {
          tabs: [
            {
              tabRenderer: {
                selected: true,
                content: {
                  sectionListRenderer: {
                    contents: [
                      {
                        musicShelfRenderer: {
                          title: { runs: [{ text: "Songs" }] },
                          contents: [
                            {
                              musicResponsiveListItemRenderer: {
                                playlistItemData: { videoId: "a5uQMwRMHcs" },
                                flexColumns: [
                                  {
                                    musicResponsiveListItemFlexColumnRenderer: {
                                      text: { runs: [{ text: "Instant Crush" }] },
                                    },
                                  },
                                  {
                                    musicResponsiveListItemFlexColumnRenderer: {
                                      text: {
                                        runs: [
                                          { text: "Daft Punk" },
                                          { text: " • " },
                                          {
                                            text: "Random Access Memories",
                                            navigationEndpoint: {
                                              browseEndpoint: { browseId: "MPREb_ram" },
                                            },
                                          },
                                          { text: " • " },
                                          { text: "5:37" },
                                        ],
                                      },
                                    },
                                  },
                                ],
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
          ],
        },
      },
    }),
  );

  const job1 = downloadTracker.addJob(
    { artistName: "Busy Artist 1", trackName: "Busy Track 1" },
    "library",
  );
  const job2 = downloadTracker.addJob(
    { artistName: "Busy Artist 2", trackName: "Busy Track 2" },
    "library",
  );
  assert.ok(job1 && job2);
  downloadTracker.setDownloading(job1);
  downloadTracker.setDownloading(job2);

  const track = {
    artistName: "Daft Punk",
    trackName: "Instant Crush",
    albumName: "Random Access Memories",
    durationMs: 337_000,
  };
  assert.equal(await prepareFastYtdlpTrackHere(track), false);
  assert.deepEqual(prefetchedUrls, []);

  assert.equal(await prepareFastYtdlpTrackHere(track, { bypassBusyCheck: true }), true);
  assert.deepEqual(prefetchedUrls, ["https://music.youtube.com/watch?v=a5uQMwRMHcs"]);
  resetFastYtdlpPrepareState();
});

test("prepareFastYtdlpTrackHere skips past streams and denied videos and keeps searching for official audio", async () => {
  resetFastYtdlpPrepareState();
  clearPrefetchedYoutubeSongSearches();
  clearPrefetchedYoutubeWebVideoSearches();
  const youtube = await import("../../backend/services/apiClients/youtube.ts");
  vi.spyOn(youtube, "prefetchYoutubeSongSearch").mockResolvedValue([]);
  const videoSearch = vi
    .spyOn(youtube, "prefetchYoutubeWebVideoSearch")
    .mockImplementation(async (query) =>
      query.endsWith("official audio")
        ? [
            {
              id: "off11111111",
              title: "Artist Name - Target Song",
              url: "https://www.youtube.com/watch?v=off11111111",
              channel: "Artist Name - Topic",
              durationSec: 200,
              liveStatus: "",
            },
          ]
        : [
            {
              id: "waslive1111",
              title: "Artist Name - Target Song",
              url: "https://www.youtube.com/watch?v=waslive1111",
              channel: "Artist Name - Topic",
              durationSec: 200,
              liveStatus: "was_live",
            },
            {
              id: "denied11111",
              title: "Artist Name - Target Song",
              url: "https://www.youtube.com/watch?v=denied11111",
              channel: "Artist Name - Topic",
              durationSec: 200,
              liveStatus: "",
            },
          ],
    );
  const jobId = downloadTracker.addJob(
    { artistName: "Artist Name", trackName: "Target Song" },
    "ytdlp-song-search",
  );
  assert.ok(jobId);
  downloadTracker.recordDeniedSource(jobId, "ytdlp", "denied11111");
  downloadTracker.setDone(jobId, "/music/target.flac");
  const ytdlp = getDownloadClient("ytdlp");
  const prefetchedUrls: string[] = [];
  vi.spyOn(ytdlp, "keepRunning").mockImplementation(() => {});
  vi.spyOn(ytdlp, "audio").mockImplementation((url: string) => {
    prefetchedUrls.push(url);
    return Promise.resolve(audioFor(url));
  });

  assert.equal(
    await prepareFastYtdlpTrackHere({
      artistName: "Artist Name",
      trackName: "Target Song",
      durationMs: 200_000,
    }),
    true,
  );
  assert.equal(videoSearch.mock.calls.length, 2);
  assert.deepEqual(prefetchedUrls, ["https://www.youtube.com/watch?v=off11111111"]);
  resetFastYtdlpPrepareState();
});
