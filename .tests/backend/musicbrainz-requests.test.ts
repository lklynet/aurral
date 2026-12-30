import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { resolveMusicbrainzUserAgent } from "../../backend/services/apiClients/musicbrainzHttp.ts";

test("MusicBrainz sees Aurral's name, or the one the owner sets", () => {
  assert.match(
    resolveMusicbrainzUserAgent(""),
    /^Aurral\/.+ \( https:\/\/github\.com\/lklynet\/aurral \)$/,
  );
  assert.equal(
    resolveMusicbrainzUserAgent("  my-music/1.0 ( me@example.com ) "),
    "my-music/1.0 ( me@example.com )",
  );
});

test("a 503 from MusicBrainz pauses its requests: Retry-After, else a doubling wait", async () => {
  const {
    noteMusicbrainzRefusal,
    musicbrainzRefusingUntil,
    resetMusicbrainzBackoff,
    musicbrainzGet,
  } = await import("../../backend/services/apiClients/musicbrainzHttp.ts");
  resetMusicbrainzBackoff();
  const waitSeconds = () =>
    Math.round(((musicbrainzRefusingUntil() ?? Date.now()) - Date.now()) / 1000);

  // MusicBrainz names one second; a refusal still waits the doubling pause.
  noteMusicbrainzRefusal({ "retry-after": "1" });
  assert.equal(waitSeconds(), 30);
  noteMusicbrainzRefusal();
  assert.equal(waitSeconds(), 60, "second refusal doubles the first 30 s");
  noteMusicbrainzRefusal({ "retry-after": "600" });
  assert.equal(waitSeconds(), 600, "a longer Retry-After is kept");

  // While refused, nothing is sent.
  await assert.rejects(
    musicbrainzGet({} as never, "/release-group/x", {}),
    (error: Error & { code?: string }) => error.code === "PAUSED",
  );
  resetMusicbrainzBackoff();
  assert.equal(musicbrainzRefusingUntil(), null);
});

test("refused searches pause searches only; ID lookups keep going", async () => {
  const { noteMusicbrainzRefusal, musicbrainzRefusingUntil, resetMusicbrainzBackoff } =
    await import("../../backend/services/apiClients/musicbrainzHttp.ts");
  resetMusicbrainzBackoff();
  noteMusicbrainzRefusal(
    { "retry-after": "1", "x-ratelimit-who": "search-shed" },
    { path: "/release-group", params: { query: "frozen", limit: 5 } },
  );
  assert.ok(musicbrainzRefusingUntil("search"));
  assert.equal(musicbrainzRefusingUntil("lookup"), null);
  resetMusicbrainzBackoff();
});
