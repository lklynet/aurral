import assert from "node:assert/strict";
import { afterEach, test, vi } from "vite-plus/test";
import { queryClient } from "../../frontend/src/queryClient.ts";
import { findGuestClip } from "../../frontend/src/utils/guestClip.ts";
import { normalizePreviewTrack } from "../../frontend/src/utils/audioQueue.ts";
import { previewClips } from "../../frontend/src/utils/previewPlayback.ts";

vi.mock("../../frontend/src/utils/server.ts", async (original) => ({
  ...(await original<typeof import("../../frontend/src/utils/server.ts")>()),
  GUEST: true,
}));

const clip = "https://audio-ssl.itunes.apple.com/itunes-assets/airbag.m4a";
const song = {
  artistName: "Radiohead",
  trackName: "Airbag",
  collectionName: "OK Computer",
  trackTimeMillis: 282000,
  previewUrl: clip,
};
const src = "/catalog/preview?artist=Radiohead&track=Airbag&durationMs=282100&album=OK+Computer";
const reply = (...results: unknown[]) => vi.fn(async (_url: string) => Response.json({ results }));

afterEach(() => {
  vi.unstubAllGlobals();
  queryClient.clear();
});

test("the browser asks iTunes for the matching clip once, without a media type", async () => {
  const fetch = reply(
    { trackId: "malformed" },
    { ...song, artistName: "Cover band", previewUrl: "https://audio-ssl.itunes.apple.com/cover" },
    { ...song, trackTimeMillis: 200000, previewUrl: "https://audio-ssl.itunes.apple.com/short" },
    { ...song, collectionName: "Live", previewUrl: "https://audio-ssl.itunes.apple.com/live" },
    song,
  );
  vi.stubGlobal("fetch", fetch);
  assert.equal(await findGuestClip(src), clip);
  assert.equal(await findGuestClip(src), clip);
  assert.equal(fetch.mock.calls.length, 1);
  const url = new URL(fetch.mock.calls[0]![0]);
  assert.equal(url.origin + url.pathname, "https://itunes.apple.com/search");
  // With `media=music`, Apple redirects iPhones to the Music app.
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    term: "Radiohead Airbag",
    entity: "song",
    limit: "10",
  });
});

test("a guest track searches iTunes before its catalog address", async () => {
  const track = normalizePreviewTrack({ title: "Airbag", durationMs: 282000 }, "Radiohead");
  const clips = previewClips(track, track.src ?? "", false);
  assert.equal(clips.src, "/catalog/preview?artist=Radiohead&track=Airbag&durationMs=282000");
  assert.ok("findClip" in clips && clips.findClip);
  vi.stubGlobal("fetch", reply(song));
  assert.equal(await clips.findClip(), clip);
});

test("a missing match, refusal or untrusted clip leaves the track to the fallback", async () => {
  for (const fetch of [
    reply(),
    reply({ ...song, trackName: "Let Down" }),
    ...[
      "http://audio-ssl.itunes.apple.com/song.m4a",
      "https://audio-ssl.itunes.apple.com.example.org/song.m4a",
      "https://user:pass@audio-ssl.itunes.apple.com/song.m4a",
      "not a URL",
      null,
    ].map((previewUrl) => reply({ ...song, previewUrl })),
    vi.fn(async () => new Response(null, { status: 403 })),
    vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))),
  ]) {
    queryClient.clear();
    vi.stubGlobal("fetch", fetch);
    assert.equal(await findGuestClip(src), null);
    assert.equal(fetch.mock.calls.length, 1);
  }
});

test("a refused search is tried again the next time the song plays", async () => {
  vi.stubGlobal("fetch", async () => new Response(null, { status: 403 }));
  assert.equal(await findGuestClip(src), null);
  vi.stubGlobal("fetch", reply(song));
  assert.equal(await findGuestClip(src), clip);
});
