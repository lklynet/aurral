import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { fullPreviewUrl, previewClips } from "../../frontend/src/utils/previewPlayback.ts";
import { normalizeQueueTrack } from "../../frontend/src/utils/audioQueue.ts";

test("fullPreviewUrl keeps direct manual-search, library, staging, and local blob previews untouched", () => {
  const base = {
    id: "preview-1",
    title: "15 Step",
    artist: "Radiohead",
    album: "In Rainbows",
    durationMs: 238_000,
    isPreview: true,
  };

  for (const src of [
    "blob:http://localhost:5173/abc-123",
    "/api/playlists/staging-stream/job-1?token=abc",
    "/api/playlists/jobs/job-1/manual-search/preview?sessionId=s1&resultId=r1&token=abc",
    "/api/playlists/jobs/job-1/library-files/42/stream?token=abc",
  ]) {
    const track = normalizeQueueTrack({ ...base, src });
    assert.deepEqual(previewClips(track, src, true), { src });
    assert.equal(fullPreviewUrl(track), undefined, `Expected no override for ${src}`);
  }

  const catalogPreview = normalizeQueueTrack({
    ...base,
    src: "/api/deezer/preview/12345.mp3",
  });
  assert.match(fullPreviewUrl(catalogPreview) ?? "", /^\/api\/previews\?/);
});
