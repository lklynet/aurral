import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";

const { onRequest: sharePage } = await import("../../web/functions/s/[[path]].js");
const { onRequestGet: previewLink } =
  await import("../../web/functions/api/deezer/preview/[id].js");

const TRACK_PAYLOAD = "AQMAU29uZwBBcnRpc3QAQWxidW0";

test("a shared track's preview resolves through iTunes", async () => {
  const previewUrl = "https://audio-ssl.itunes.apple.com/itunes-assets/preview-7.m4a";
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "itunes.apple.com" && url.pathname === "/search") {
      return Response.json({
        results: [
          {
            trackId: 7,
            trackName: "Song",
            artistName: "Artist",
            collectionName: "Album",
            artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/Music/100x100bb.jpg",
            trackViewUrl: "https://music.apple.com/us/album/song/7",
            previewUrl,
          },
        ],
      });
    }
    throw new Error(`unexpected request to ${url}`);
  });

  const page = await sharePage({
    request: new Request(`https://aurral.org/s/${TRACK_PAYLOAD}`),
    params: { path: [TRACK_PAYLOAD] },
    env: {},
  });
  const html = await page.text();
  assert.match(
    html,
    new RegExp(`<audio[^>]+src="${previewUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`),
  );
  assert.ok(html.includes("https://music.apple.com/us/album/song/7"));
  const pitch = html.indexOf('href="/get"');
  assert.ok(pitch > html.indexOf("data-player") && pitch < html.indexOf("Find it on"));
});

test("legacy Deezer preview route maps outage to 502 and missing track to 404", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/track/8") return Response.json({ error: { code: 4 } });
    if (url.pathname === "/track/9") return Response.json({ error: { code: 800 } });
    throw new Error(`unexpected request to ${url}`);
  });

  assert.equal((await previewLink({ params: { id: "8" } })).status, 502);
  assert.equal((await previewLink({ params: { id: "9" } })).status, 404);
});

for (const [kind, credits, hidden] of [
  ["artist", ["Artist", "Other"], []],
  ["album", ["Guest"], ["Ártist"]],
] as const) {
  test(`a shared ${kind} offers catalog previews credited only where the header does not`, async () => {
    const preview42 = "https://audio-ssl.itunes.apple.com/itunes-assets/42.m4a";
    const preview43 = "https://audio-ssl.itunes.apple.com/itunes-assets/43.m4a";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "itunes.apple.com" && url.pathname === "/search") {
        return Response.json({
          results: [
            kind === "artist"
              ? {
                  artistId: 7,
                  artistName: "Artist",
                  artistLinkUrl: "https://music.apple.com/us/artist/7",
                }
              : {
                  collectionId: 7,
                  collectionName: "Album",
                  artistName: "Artist",
                  artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/Music/100x100bb.jpg",
                  collectionViewUrl: "https://music.apple.com/us/album/7",
                },
          ],
        });
      }
      if (url.hostname === "itunes.apple.com" && url.pathname === "/lookup") {
        return Response.json({
          results: [
            { wrapperType: "collection", collectionId: 7 },
            {
              wrapperType: "track",
              trackId: 42,
              trackName: "Song <test>",
              artistName: "Ártist",
              collectionName: "Artist",
              previewUrl: preview42,
            },
            {
              wrapperType: "track",
              trackId: 43,
              trackName: "Feature",
              artistName: "Guest",
              collectionName: "Other",
              previewUrl: preview43,
            },
          ],
        });
      }
      throw new Error(`unexpected request to ${url}`);
    });
    const payload = kind === "artist" ? "AQEAQXJ0aXN0" : "AQIAQWxidW0AQXJ0aXN0";
    assert.ok(payload);
    const response = await sharePage({
      request: new Request(`https://aurral.org/s/${payload}`),
      params: { path: [payload] },
      env: {},
    });
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.ok(html.includes(`data-src="${preview42}"`));
    assert.ok(html.includes("Song &lt;test&gt;"));
    assert.ok(!html.includes("/stream"));
    for (const credit of credits) assert.ok(html.includes(`class="track-album">${credit}<`));
    for (const credit of hidden) assert.ok(!html.includes(`class="track-album">${credit}<`));
  });
}
