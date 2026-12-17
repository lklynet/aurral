import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { lookupAcoustid } from "../backend/services/acoustid.ts";
import {
  POST_DOWNLOAD_DECISIONS,
  validateDownloadedTrackFile,
} from "../backend/services/trackMatching/index.ts";
import { audioMetadata } from "./download/fixtures.ts";

const EXPECTED_RECORDING_MBID = "11111111-1111-4111-8111-111111111111";
const OTHER_RECORDING_MBID = "22222222-2222-4222-8222-222222222222";
const ACOUSTID_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const REQUEST = {
  artistName: "Daft Punk",
  trackName: "Get Lucky",
  albumName: "Random Access Memories",
  recordingMbid: EXPECTED_RECORDING_MBID,
  releaseYear: 2013,
  trackNumber: 8,
  durationMs: 248000,
};

function ambiguousParsed() {
  return audioMetadata({
    common: {
      title: "Get Lucky",
      artist: "Daft Punk",
      album: "Random Access Memories",
    },
    format: {
      trackInfo: [],
      tagTypes: [],
      duration: 268,
      lossless: true,
      sampleRate: 44100,
      bitsPerSample: 16,
      bitrate: 900000,
    },
  });
}

test("lookupAcoustid returns null when no API key is configured", async () => {
  const previous = process.env.ACOUSTID_API_KEY;
  delete process.env.ACOUSTID_API_KEY;
  let fingerprinted = false;
  try {
    const result = await lookupAcoustid("/tmp/sample.flac", {
      fingerprintFn: async () => {
        fingerprinted = true;
        return { duration: 248, fingerprint: "AQADtM..." };
      },
    });
    assert.equal(result, null);
    assert.equal(fingerprinted, false);
  } finally {
    if (previous !== undefined) process.env.ACOUSTID_API_KEY = previous;
  }
});

test("lookupAcoustid selects the highest-scoring valid AcoustID match", async () => {
  const result = await lookupAcoustid("/tmp/sample.flac", {
    apiKey: "test-key",
    fingerprintFn: async () => ({ duration: 248, fingerprint: "AQADtM..." }),
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          status: "ok",
          results: [
            {
              id: "not-a-uuid",
              score: 0.99,
              recordings: [{ id: EXPECTED_RECORDING_MBID }],
            },
            {
              id: ACOUSTID_ID,
              score: 0.72,
              recordings: [{ id: OTHER_RECORDING_MBID }],
            },
            {
              id: ACOUSTID_ID,
              score: 0.94,
              recordings: [
                { id: EXPECTED_RECORDING_MBID.toUpperCase() },
                { id: "bad-id" },
                { id: EXPECTED_RECORDING_MBID },
              ],
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  });

  assert.deepEqual(result, {
    acoustidId: ACOUSTID_ID,
    score: 0.94,
    recordingMbids: [EXPECTED_RECORDING_MBID],
  });
});

test("validateDownloadedTrackFile resolves ambiguous downloads using AcoustID", async () => {
  const parsed = ambiguousParsed();
  const baseInput = {
    request: REQUEST,
    filePath: "/staging/08 Get Lucky.flac",
    source: "soulseek",
  };

  const verified = await validateDownloadedTrackFile({
    ...baseInput,
    options: {
      parseFile: async () => parsed,
      lookupAcoustid: async () => ({
        acoustidId: ACOUSTID_ID,
        score: 0.91,
        recordingMbids: [EXPECTED_RECORDING_MBID],
      }),
    },
  });
  assert.equal(verified.decision, POST_DOWNLOAD_DECISIONS.VERIFIED);
  assert.equal(verified.valid, true);
  assert.equal(verified.reason, null);

  const rejected = await validateDownloadedTrackFile({
    ...baseInput,
    options: {
      parseFile: async () => parsed,
      lookupAcoustid: async () => ({
        acoustidId: ACOUSTID_ID,
        score: 0.95,
        recordingMbids: [OTHER_RECORDING_MBID],
      }),
    },
  });
  assert.equal(rejected.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);
  assert.equal(rejected.valid, false);
  assert.ok(rejected.contradictions?.includes("acoustid-recording-mismatch"));

  const unchanged = await validateDownloadedTrackFile({
    ...baseInput,
    options: {
      parseFile: async () => parsed,
      lookupAcoustid: async () => null,
    },
  });
  assert.equal(unchanged.decision, POST_DOWNLOAD_DECISIONS.AMBIGUOUS);
  assert.equal(unchanged.blocked, true);
});
