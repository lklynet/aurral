import assert from "node:assert/strict";
import { afterAll, test, vi } from "vite-plus/test";
import {
  applyIsolatedBackendEnv,
  cleanupIsolatedState,
  createIsolatedStateDir,
} from "./helpers/backendTestHarness.ts";
import {
  audioHintCentroid,
  audioHintDistance,
  rerankByCatalogAudioHints,
} from "../backend/services/discovery/catalogAudioHints.ts";
import type { RecordingAudioHints } from "../backend/services/providers/metadataMappers.ts";

const state = await createIsolatedStateDir("catalog-audio-hints");
applyIsolatedBackendEnv(state);

const { http } = await import("../lib/http.ts");
const { clearMetadataProviderCaches, getRecordingAudioHints } =
  await import("../backend/services/providers/metadataProvider.ts");

const SEED_ID = "11111111-1111-4111-8111-111111111111";
const CHILL_ID = "22222222-2222-4222-8222-222222222222";
const RAVE_ID = "33333333-3333-4333-8333-333333333333";

const CHILL_HINTS: RecordingAudioHints = {
  energy: 22,
  valence: 48,
  danceable: 0.25,
  acoustic: 0.9,
  aggressive: 0.05,
  electronic: 0.1,
  happy: 0.4,
  party: 0.1,
  relaxed: 0.92,
  sad: 0.45,
  instrumental: 0.35,
  bright: 0.3,
  confidence: 0.9,
};

const RAVE_HINTS: RecordingAudioHints = {
  energy: 92,
  valence: 76,
  danceable: 0.95,
  acoustic: 0.05,
  aggressive: 0.88,
  electronic: 0.96,
  happy: 0.7,
  party: 0.94,
  relaxed: 0.06,
  sad: 0.08,
  instrumental: 0.65,
  bright: 0.85,
  confidence: 0.9,
};

afterAll(async () => {
  await cleanupIsolatedState(state);
});

test("audioHintDistance and audioHintCentroid measure acoustic similarity and ignore low-confidence noise", () => {
  assert.equal(audioHintDistance(CHILL_HINTS, CHILL_HINTS), 0);
  assert.ok(audioHintDistance(CHILL_HINTS, RAVE_HINTS) > 0.65);

  const lowConfidence = { ...RAVE_HINTS, confidence: 0.1 };
  const centroid = audioHintCentroid([CHILL_HINTS, lowConfidence]);
  assert.ok(centroid);
  assert.equal(centroid.acoustic, CHILL_HINTS.acoustic);
  assert.equal(audioHintCentroid([lowConfidence]), null);
});

test("rerankByCatalogAudioHints promotes sonically compatible candidates over jarring ones", () => {
  const candidates = [
    { name: "Rave Track", trackMbid: RAVE_ID },
    { name: "Unhinted Track", trackMbid: null },
    { name: "Chill Acoustic Track", trackMbid: CHILL_ID },
  ];
  const hints = new Map<string, RecordingAudioHints>([
    [SEED_ID, CHILL_HINTS],
    [RAVE_ID, RAVE_HINTS],
    [CHILL_ID, CHILL_HINTS],
  ]);

  const reranked = rerankByCatalogAudioHints(candidates, [SEED_ID], hints);
  assert.equal(reranked[0]?.name, "Chill Acoustic Track");
  assert.equal(reranked[reranked.length - 1]?.name, "Rave Track");

  const unchanged = rerankByCatalogAudioHints(candidates, [SEED_ID], new Map());
  assert.deepEqual(
    unchanged.map((item) => item.name),
    candidates.map((item) => item.name),
  );
});

test("getRecordingAudioHints fetches /v1/audio and degrades gracefully on 404", async () => {
  clearMetadataProviderCaches();
  const seenUrls: string[] = [];
  const spy = vi.spyOn(http, "get").mockImplementation(async (url, options) => {
    const queryIds = String(options?.query?.ids ?? "");
    seenUrls.push(`${url}?ids=${queryIds}`);
    return {
      status: 200,
      statusText: "OK",
      headers: {},
      data: {
        audio: {
          [CHILL_ID]: CHILL_HINTS,
        },
      },
    };
  });

  try {
    const map = await getRecordingAudioHints([CHILL_ID.toUpperCase(), "bad-id", SEED_ID, CHILL_ID]);
    assert.equal(map.size, 1);
    assert.deepEqual(map.get(CHILL_ID), CHILL_HINTS);
    assert.equal(seenUrls.length, 1);
    assert.ok(seenUrls[0]?.includes(`/v1/audio?ids=${SEED_ID},${CHILL_ID}`), seenUrls[0]);
  } finally {
    spy.mockRestore();
  }

  clearMetadataProviderCaches();
  const notFoundSpy = vi
    .spyOn(http, "get")
    .mockRejectedValue(
      Object.assign(new Error("Not Found"), { response: { status: 404, headers: {}, data: {} } }),
    );
  try {
    const empty = await getRecordingAudioHints([RAVE_ID]);
    assert.equal(empty.size, 0);
  } finally {
    notFoundSpy.mockRestore();
  }
});
