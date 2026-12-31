import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { evaluateTrackCandidates } from "../../backend/services/trackMatching/decisionEngine.ts";
import { buildTrackRequest } from "../../backend/services/trackMatching/trackIdentity.ts";
import { requireFixture } from "../playlists/fixtures.ts";

const request = {
  artistName: "Daft Punk",
  trackName: "Get Lucky",
  albumName: "Random Access Memories",
  durationMs: 248000,
};

test("structured results select the recording and reject wrong variants and artists", async () => {
  const evaluation = await evaluateTrackCandidates({
    source: "plugin:tapes",
    context: request,
    candidates: [
      { id: "exact", title: "Get Lucky", artist: "Daft Punk", durationSec: 248 },
      { id: "karaoke", title: "Get Lucky (Karaoke)", artist: "Daft Punk", durationSec: 248 },
      { id: "other", title: "Get Lucky", artist: "Lounge Covers Inc", durationSec: 248 },
    ],
  });
  const byId = new Map(
    evaluation.evaluations.map((entry) => [requireFixture(entry.candidate).provider.id, entry]),
  );
  assert.equal(byId.get("exact")?.decision, "accept");
  assert.equal(byId.get("karaoke")?.decision, "reject");
  assert.equal(byId.get("other")?.decision, "reject");
});

test("the canonical request keeps recording and album identifiers separate", () => {
  const normalized = buildTrackRequest({ ...request, albumMbid: "album-only" });
  assert.equal(normalized.recordingMbid, null);
  assert.equal(normalized.albumMbid, "album-only");
});
