import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import {
  createSystemMediaControlGuard,
  mediaKeyAction,
  mediaSessionArtwork,
  mediaSessionPosition,
} from "../../frontend/src/utils/mediaSession.ts";

const page = "https://aurral.example/library";

test("lock-screen artwork names its size and type when the cover URL shows them", () => {
  assert.deepEqual(
    mediaSessionArtwork(
      "https://e-cdns-images.dzcdn.net/images/cover/abc/500x500-000000-80-0-0.jpg",
      page,
    ),
    [
      {
        src: "https://e-cdns-images.dzcdn.net/images/cover/abc/500x500-000000-80-0-0.jpg",
        sizes: "500x500",
        type: "image/jpeg",
      },
    ],
  );
  assert.deepEqual(
    mediaSessionArtwork("https://coverartarchive.org/release-group/abc/front-250", page),
    [{ src: "https://coverartarchive.org/release-group/abc/front-250", sizes: "250x250" }],
  );
  assert.deepEqual(mediaSessionArtwork("/api/image-proxy/abc.png", page), [
    { src: "https://aurral.example/api/image-proxy/abc.png", type: "image/png" },
  ]);
  assert.deepEqual(mediaSessionArtwork("/api/image-proxy/abc.constructor", page), [
    { src: "https://aurral.example/api/image-proxy/abc.constructor" },
  ]);
  assert.deepEqual(mediaSessionArtwork(null, page), []);
});

test("lock-screen position stays inside the track and clears without a usable duration", () => {
  assert.deepEqual(mediaSessionPosition(60, 12.5), {
    duration: 60,
    position: 12.5,
    playbackRate: 1,
  });
  assert.deepEqual(mediaSessionPosition(60, 75), { duration: 60, position: 60, playbackRate: 1 });
  assert.deepEqual(mediaSessionPosition(60, Number.NaN), {
    duration: 60,
    position: 0,
    playbackRate: 1,
  });
  assert.equal(mediaSessionPosition(0, 5), null);
  assert.equal(mediaSessionPosition(Number.POSITIVE_INFINITY, 5), null);
  assert.equal(mediaSessionPosition(Number.NaN, 5), null);
});

test("a paused player stays paused through the system pause at sleep and play on wake", () => {
  const guard = createSystemMediaControlGuard();
  assert.equal(guard.allowPause(false), false);
  assert.equal(guard.allowPlay(false), false);
  assert.equal(guard.allowPlay(false), true);
});

test("a player that was playing still pauses at sleep and resumes on wake", () => {
  const guard = createSystemMediaControlGuard();
  assert.equal(guard.allowPause(true), true);
  assert.equal(guard.allowPlay(false), true);
});

test("reset clears a pending system pause", () => {
  const guard = createSystemMediaControlGuard();
  assert.equal(guard.allowPause(false), false);
  guard.reset();
  assert.equal(guard.allowPlay(false), true);
});

test("a system play while already running does not toggle playback", () => {
  const guard = createSystemMediaControlGuard();
  assert.equal(guard.allowPlay(true), false);
  assert.equal(guard.allowPause(true), true);
  assert.equal(guard.allowPlay(false), true);
});

test("a TV remote's media keys map to the player's Media Session actions", () => {
  assert.equal(mediaKeyAction("MediaPlayPause"), "playpause");
  assert.equal(mediaKeyAction("MediaPlay"), "play");
  assert.equal(mediaKeyAction("MediaPause"), "pause");
  assert.equal(mediaKeyAction("MediaTrackNext"), "nexttrack");
  assert.equal(mediaKeyAction("MediaTrackPrevious"), "previoustrack");
  assert.equal(mediaKeyAction(" "), null);
  assert.equal(mediaKeyAction("MediaStop"), null);
  assert.equal(mediaKeyAction("constructor"), null);
});
