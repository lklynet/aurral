import assert from "node:assert/strict";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "./helpers/backendTestHarness.ts";

const [
  state,
  { default: artistVideo },
  { youtubeArtistVideoSearch, youtubeVideoSearch },
  { clearApiCaches },
] = await setupIsolatedBackend(
  "artist-videos",
  () => import("../backend/routes/artists/handlers/video.ts"),
  () => import("../backend/services/apiClients/youtube.ts"),
  () => import("../backend/services/apiClients/clearCache.ts"),
);
const mbid = "58e235fc-f6ea-4614-9ed4-9855a5665ae1";

async function findVideo(trackTitle = "I Wanna Get Better", artistName = "Bleachers") {
  const response = await artistVideo.request(
    `/artists/${mbid}/video?${new URLSearchParams({ artistName, trackTitle })}`,
  );
  return { status: response.status, ...(await response.json()) };
}

async function findArtistVideos(
  params: { artistName?: string; trackTitle?: string; channelId?: string; limit?: string } = {},
) {
  const query = new URLSearchParams({ artistName: "Bleachers", ...params });
  const response = await artistVideo.request(`/artists/${mbid}/videos?${query}`);
  return { status: response.status, ...(await response.json()) };
}

const video = (id: string, title: string, channel = "bleachers", live = false) => ({
  id,
  title,
  channel,
  live,
});

beforeEach(() => clearApiCaches());
afterAll(() => cleanupIsolatedState(state));

test("artist videos prefer the matching official music video over release audio", async () => {
  const search = vi
    .spyOn(youtubeVideoSearch, "search")
    .mockImplementation(async () => [
      video("topic000001", "Bleachers - I Wanna Get Better", "Bleachers - Topic"),
      video("audio000001", "Bleachers - I Wanna Get Better (Official Audio)"),
      video("wrong000001", "Bleachers - Don't Take the Money (Official Video)"),
      video("video000001", "Bleachers - I Wanna Get Better (Official Video)"),
    ]);
  assert.equal((await findVideo()).video?.videoId, "video000001");
  assert.equal(search.mock.calls.length, 1);
});

for (const [name, title, channel, live] of [
  ["another song", "Bleachers - I Wanna Get Better Soon (Official Video)", "bleachers", false],
  ["another artist", "Other Artist - I Wanna Get Better (Official Video)", "Other Artist", false],
  [
    "a cover on the artist's channel",
    "Other Artist - I Wanna Get Better (Cover)",
    "bleachers",
    false,
  ],
  ["a live version", "Bleachers - I Wanna Get Better (Live at Red Rocks)", "bleachers", false],
  ["a remix", "Bleachers - I Wanna Get Better (Remix)", "bleachers", false],
  ["karaoke", "Bleachers - I Wanna Get Better (Karaoke Version)", "Karaoke", false],
  ["a lyric video", "I Wanna Get Better - Bleachers (Lyric Video)", "BleachersVEVO", false],
  ["a visualizer", "Bleachers - I Wanna Get Better (Official Visualizer)", "bleachers", false],
  [
    "an official audio upload",
    "Bleachers - I Wanna Get Better (Official Audio)",
    "bleachers",
    false,
  ],
  ["a Topic auto-upload", "I Wanna Get Better (Official Video)", "Bleachers - Topic", false],
  ["a plain non-video upload", "Bleachers - I Wanna Get Better", "bleachers", false],
  ["a stream", "Bleachers - I Wanna Get Better (Official Video)", "bleachers", true],
] as const) {
  test(`artist videos skip ${name}`, async () => {
    vi.spyOn(youtubeVideoSearch, "search").mockImplementation(async () => [
      video("wrong000001", title, channel, live),
    ]);
    assert.equal((await findVideo()).video, null);
  });
}

test("artist videos accept label-channel music videos and understand title-first VEVO credits", async () => {
  vi.spyOn(youtubeVideoSearch, "search").mockImplementation(async () => [
    video("label000001", "Bleachers - I Wanna Get Better (Official Music Video)", "RCA Records"),
  ]);
  const labelResult = await findVideo();
  assert.equal(labelResult.video?.videoId, "label000001");

  clearApiCaches();
  vi.spyOn(youtubeVideoSearch, "search").mockImplementation(async () => [
    video("vevo0000001", "I Wanna Get Better - Bleachers (Official Video)", "BleachersVEVO"),
  ]);
  const vevoResult = await findVideo();
  assert.equal(vevoResult.video?.videoId, "vevo0000001");
  assert.equal(vevoResult.video?.embedUrl, "https://www.youtube-nocookie.com/embed/vevo0000001");
});

test("artist video matches are reused for later requests", async () => {
  const search = vi
    .spyOn(youtubeVideoSearch, "search")
    .mockImplementation(async () => [
      video("video000001", "Bleachers - I Wanna Get Better (Official Video)"),
    ]);
  const first = await findVideo();
  assert.deepEqual(await findVideo(), first);
  assert.equal(search.mock.calls.length, 1);
});

test("simultaneous artist video requests share the same search", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const search = vi.spyOn(youtubeVideoSearch, "search").mockImplementation(async () => {
    await pending;
    return [video("video000001", "Bleachers - I Wanna Get Better (Official Video)")];
  });
  const first = findVideo();
  const second = findVideo();
  release();
  const results = await Promise.all([first, second]);
  assert.equal(results[0].video?.videoId, "video000001");
  assert.deepEqual(results[1], results[0]);
  assert.equal(search.mock.calls.length, 1);
});

test("artist video search failures remain errors and can recover on retry", async () => {
  let failing = true;
  vi.spyOn(youtubeVideoSearch, "search").mockImplementation(async () => {
    if (failing) throw new Error("yt-dlp unavailable");
    return [video("video000001", "Bleachers - I Wanna Get Better (Official Video)")];
  });
  assert.equal((await findVideo()).status, 503);
  failing = false;
  assert.equal((await findVideo()).video?.videoId, "video000001");
});

test("artist videos shelf filters non-music-videos, cleans titles, and prioritizes the requested track", async () => {
  const fetchShelf = vi
    .spyOn(youtubeArtistVideoSearch, "fetch")
    .mockImplementation(async () => [
      video("vid00000001", "Rollercoaster (Official Video)"),
      video("lyric000001", "Chinatown (Lyric Video)"),
      video("topic000001", "Shadow", "Bleachers - Topic"),
      video("vid00000002", "Bleachers - I Wanna Get Better (Official Music Video)"),
      video("vid00000003", "I Wanna Get Better (Official Video)"),
      video("vid00000004", "Don't Take The Money (Official Video)"),
    ]);

  const artistPage = await findArtistVideos();
  assert.equal(artistPage.status, 200);
  assert.deepEqual(
    artistPage.videos.map((entry: { videoId: string; trackTitle: string }) => ({
      videoId: entry.videoId,
      trackTitle: entry.trackTitle,
    })),
    [
      { videoId: "vid00000001", trackTitle: "Rollercoaster" },
      { videoId: "vid00000002", trackTitle: "I Wanna Get Better" },
      { videoId: "vid00000004", trackTitle: "Don't Take The Money" },
    ],
  );

  const nowPlaying = await findArtistVideos({ trackTitle: "I Wanna Get Better", limit: "2" });
  assert.deepEqual(
    nowPlaying.videos.map((entry: { videoId: string }) => entry.videoId),
    ["vid00000002", "vid00000001"],
  );
  assert.equal(fetchShelf.mock.calls.length, 1);
});

test("artist videos shelf prepends a strict fallback match when the playing track is not on the shelf", async () => {
  vi.spyOn(youtubeArtistVideoSearch, "fetch").mockImplementation(async () => [
    video("vid00000001", "Rollercoaster (Official Video)"),
    video("vid00000004", "Don't Take The Money (Official Video)"),
  ]);
  vi.spyOn(youtubeVideoSearch, "search").mockImplementation(async () => [
    video("vid00000009", "Bleachers - Tiny Moves (Official Music Video)"),
  ]);

  const result = await findArtistVideos({ trackTitle: "Tiny Moves", limit: "3" });
  assert.deepEqual(
    result.videos.map((entry: { videoId: string; trackTitle: string }) => ({
      videoId: entry.videoId,
      trackTitle: entry.trackTitle,
    })),
    [
      { videoId: "vid00000009", trackTitle: "Tiny Moves" },
      { videoId: "vid00000001", trackTitle: "Rollercoaster" },
      { videoId: "vid00000004", trackTitle: "Don't Take The Money" },
    ],
  );
});
