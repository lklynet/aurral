import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";

const { extractYoutubeChannelId, getArtistVideos } =
  await import("../../frontend/src/utils/api/endpoints/artists.ts");

test("getArtistVideos requests the artist videos shelf with optional track, channel, and limit", async () => {
  let requestedUrl = "";
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    requestedUrl = String(url);
    return new Response(
      JSON.stringify({
        videos: [
          {
            videoId: "video000001",
            embedUrl: "https://www.youtube-nocookie.com/embed/video000001",
            trackTitle: "I Wanna Get Better",
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });

  const result = await getArtistVideos("artist-id", "Bleachers", {
    trackTitle: "I Wanna Get Better",
    channelId: "UC4I8aMvF6G_x6n-1ZWnlq1Q",
    limit: 3,
  });

  const parsed = new URL(requestedUrl, "http://localhost");
  assert.equal(parsed.pathname, "/api/artists/artist-id/videos");
  assert.equal(parsed.searchParams.get("artistName"), "Bleachers");
  assert.equal(parsed.searchParams.get("trackTitle"), "I Wanna Get Better");
  assert.equal(parsed.searchParams.get("channelId"), "UC4I8aMvF6G_x6n-1ZWnlq1Q");
  assert.equal(parsed.searchParams.get("limit"), "3");
  assert.equal(result.failed, false);
  assert.equal(result.videos.length, 1);
});

test("getArtistVideos marks failure on 503 and recovers on retry", async () => {
  let failed = true;
  vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    failed
      ? new Response(JSON.stringify({ error: "Search unavailable" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        })
      : new Response(
          JSON.stringify({
            videos: [
              {
                videoId: "video000001",
                embedUrl: "https://www.youtube-nocookie.com/embed/video000001",
                trackTitle: "Rollercoaster",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
  );

  const first = await getArtistVideos("artist-id", "Bleachers");
  assert.equal(first.failed, true);
  assert.deepEqual(first.videos, []);

  failed = false;
  const retry = await getArtistVideos("artist-id", "Bleachers");
  assert.equal(retry.failed, false);
  assert.equal(retry.videos[0]?.videoId, "video000001");
});

test("getArtistVideos propagates abort errors", async () => {
  const controller = new AbortController();
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    controller.abort();
    throw new DOMException("Aborted", "AbortError");
  });
  await assert.rejects(getArtistVideos("artist-id", "Bleachers", { signal: controller.signal }), {
    name: "AbortError",
  });
});

test("extractYoutubeChannelId finds UC channel IDs from artist links and relations", () => {
  assert.equal(
    extractYoutubeChannelId({
      links: [
        { type: "official homepage", target: "https://example.com" },
        { type: "youtube", target: "https://www.youtube.com/channel/UC4I8aMvF6G_x6n-1ZWnlq1Q" },
      ],
    }),
    "UC4I8aMvF6G_x6n-1ZWnlq1Q",
  );
  assert.equal(
    extractYoutubeChannelId({
      relations: [
        {
          type: "youtube",
          url: { resource: "https://music.youtube.com/channel/UC4I8aMvF6G_x6n-1ZWnlq1Q" },
        },
      ],
    }),
    "UC4I8aMvF6G_x6n-1ZWnlq1Q",
  );
  assert.equal(
    extractYoutubeChannelId({
      links: [{ type: "youtube", target: "https://www.youtube.com/@bleachers" }],
    }),
    undefined,
  );
});
