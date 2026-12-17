import assert from "node:assert/strict";
import { afterAll, beforeEach, test } from "vite-plus/test";
import { createMockHttpServer } from "./helpers/backendTestHarness.ts";
import {
  listenbrainzCache,
  listenbrainzLookupRecording,
} from "../backend/services/apiClients/listenbrainz.ts";

const recordingMbid = "c2345678-1234-4234-8234-1234567890ab";
const releaseMbid = "d1392450-e666-3926-a536-22c65f834433";
const artistMbid = "a74b1b7f-71a5-4011-9441-d0b5e4122711";

let requests = 0;
let nextBody: unknown = {};

const mockLb = await createMockHttpServer((req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  if (url.pathname === "/1/metadata/lookup/") {
    requests += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(nextBody));
    return;
  }
  res.writeHead(404);
  res.end();
});

beforeEach(() => {
  requests = 0;
  nextBody = {};
  listenbrainzCache.flushAll();
});

afterAll(async () => {
  await mockLb.close();
});

test("listenbrainzLookupRecording maps messy track names to canonical MBIDs and caches hits", async () => {
  nextBody = {
    artist_credit_name: "Radiohead",
    artist_mbids: [artistMbid, "not-a-uuid"],
    recording_mbid: recordingMbid,
    recording_name: "Let Down",
    release_mbid: releaseMbid,
    release_name: "OK Computer",
  };

  const first = await listenbrainzLookupRecording(
    {
      artistName: "Radiohead",
      recordingName: "Let Down (2017 Remaster)",
      releaseName: "OK Computer OKNOTOK",
    },
    { baseUrl: mockLb.url },
  );
  assert.deepEqual(first, {
    recordingMbid,
    releaseMbid,
    artistMbids: [artistMbid],
    recordingName: "Let Down",
    artistName: "Radiohead",
    releaseName: "OK Computer",
  });

  const second = await listenbrainzLookupRecording(
    {
      artistName: "Radiohead",
      recordingName: "Let Down (2017 Remaster)",
      releaseName: "OK Computer OKNOTOK",
    },
    { baseUrl: mockLb.url },
  );
  assert.deepEqual(second, first);
  assert.equal(requests, 1);
});

test("listenbrainzLookupRecording returns null on empty response or invalid MBIDs", async () => {
  nextBody = {};
  const empty = await listenbrainzLookupRecording(
    { artistName: "Unknown", recordingName: "Nope" },
    { baseUrl: mockLb.url },
  );
  assert.equal(empty, null);

  nextBody = { recording_mbid: "garbage", release_mbid: "also-garbage" };
  const bad = await listenbrainzLookupRecording(
    { artistName: "Unknown", recordingName: "Bad" },
    { baseUrl: mockLb.url },
  );
  assert.equal(bad, null);
});
