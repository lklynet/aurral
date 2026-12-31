import assert from "node:assert/strict";
import { afterAll, afterEach, beforeEach, describe, it } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "./helpers/backendTestHarness.ts";

const [paths] = await setupIsolatedBackend("lounge-local-test");

const { loungeService } = await import("../backend/services/loungeService.ts");
const { createLoungeShareApp } = await import("../backend/services/shareLinks/loungeShareApp.ts");
const { createLoungeGuestPageApp } = await import("../backend/routes/loungeGuestPage.ts");
const { getShareInstance } = await import("../backend/services/shareLinks/store.ts");
const { bindLoungeTransport } = await import("../backend/services/loungeTransport.ts");

bindLoungeTransport({ isClientConnected: (clientId) => Boolean(clientId) });

const originalLoungeOrigin = process.env.AURRAL_LOUNGE_ORIGIN;

beforeEach(() => {
  process.env.AURRAL_LOUNGE_ORIGIN = "https://music.example.test";
});

afterEach(() => {
  if (originalLoungeOrigin === undefined) delete process.env.AURRAL_LOUNGE_ORIGIN;
  else process.env.AURRAL_LOUNGE_ORIGIN = originalLoungeOrigin;
  loungeService.clear();
});

afterAll(async () => {
  loungeService.clear();
  await cleanupIsolatedState(paths);
});

describe("local lounge hosting", () => {
  it("builds invite links on this server and marks the host tunnel state local", () => {
    const hosted = loungeService.createLounge({
      hostUserId: 1,
      hostName: "Lee",
      hostClientId: "test_ws_host",
      playback: { currentTrack: null, isPlaying: false, positionMs: 0 },
      queue: [],
    });
    const token = hosted.inviteUrl!.split("/").at(-1)!;
    assert.equal(
      hosted.inviteUrl,
      `https://music.example.test/l/${getShareInstance().id}/${token}`,
    );
    assert.equal(hosted.tunnelState, "local");
  });

  it("renders the guest page from the local server without aurral.org", async () => {
    const hosted = loungeService.createLounge({
      hostUserId: 1,
      hostName: "Lee",
      hostClientId: "test_ws_host",
      playback: { currentTrack: null, isPlaying: false, positionMs: 0 },
      queue: [],
    });
    const token = hosted.inviteUrl!.split("/").at(-1)!;
    const pageApp = createLoungeGuestPageApp();

    const response = await pageApp.request(`/l/${getShareInstance().id}/${token}`);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, new RegExp(`data-lounge-base="/share/lounge/${token}"`));
    assert.match(html, /<script src="\/lounge-page\.js" defer><\/script>/);
    assert.match(html, /<link rel="stylesheet" href="\/lounge-page\.css" \/>/);
    assert.match(html, /data-code-hint/);
    assert.match(html, /data-player-mode/);
    assert.match(html, /data-pm-close/);
    assert.match(html, /data-player-open-btn/);
    assert.doesNotMatch(html, /aurral\.org/);

    const copied = await pageApp.request(`/l/${getShareInstance().id}/${token}%20(code:%206847)`);
    assert.equal(copied.status, 200);
    const copiedHtml = await copied.text();
    assert.match(copiedHtml, new RegExp(`data-lounge-base="/share/lounge/${token}"`));
    assert.doesNotMatch(copiedHtml, new RegExp(`/share/lounge/${token}%20`));

    const wrongInstance = await pageApp.request(`/l/AAAAAAAAAAAAAAAA/${token}`);
    assert.equal(wrongInstance.status, 404);
    assert.match(await wrongInstance.text(), /This Lounge link is invalid/);

    loungeService.clear();
    const ended = await pageApp.request(`/l/${getShareInstance().id}/${token}`);
    assert.equal(ended.status, 404);
    assert.match(await ended.text(), /This Lounge isn(?:'|&#39;)t live right now/);
  });

  it("serves guest lounge endpoints from the local app", async () => {
    const hosted = loungeService.createLounge({
      hostUserId: 1,
      hostName: "Lee",
      hostClientId: "test_ws_host",
      playback: { currentTrack: null, isPlaying: false, positionMs: 0 },
      queue: [],
    });
    const token = hosted.inviteUrl!.split("/").at(-1)!;
    const shareApp = createLoungeShareApp();

    const info = await shareApp.request(`/share/lounge/${token}`);
    assert.equal(info.status, 200);
    assert.equal(((await info.json()) as { hostName: string }).hostName, "Lee");

    const join = await shareApp.request(`/share/lounge/${token}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: hosted.accessCode, displayName: "Jules" }),
    });
    assert.equal(join.status, 200);
    const { guestToken } = (await join.json()) as { guestToken: string };
    assert.ok(guestToken);

    const time = await shareApp.request(
      `/share/lounge/${token}/time?guest=${encodeURIComponent(guestToken)}`,
    );
    assert.equal(time.status, 200);
    assert.equal(typeof ((await time.json()) as { serverTimeMs: number }).serverTimeMs, "number");
  });
});
