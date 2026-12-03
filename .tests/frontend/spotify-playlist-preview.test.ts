import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import { previewSelectedPlaylist } from "../../frontend/src/pages/playlists/import/PlaylistImportModal.tsx";

test("a Spotify preview can finish after the default request deadline", async () => {
  vi.useFakeTimers();
  try {
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    const response = Promise.withResolvers<Response>();
    vi.stubGlobal("fetch", async (_url: RequestInfo | URL, init: RequestInit) => {
      const result = await response.promise;
      init.signal?.throwIfAborted();
      return result;
    });

    const preview = previewSelectedPlaylist({ provider: "spotify-playlist", externalId: "large" });
    await vi.advanceTimersByTimeAsync(31_000);
    response.resolve(Response.json({ trackCount: 6001 }));
    assert.equal((await preview).trackCount, 6001);
  } finally {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
