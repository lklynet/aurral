import assert from "node:assert/strict";
import { test, afterAll, vi } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "./helpers/backendTestHarness.ts";

const [state, { default: preview }, { http }] = await setupIsolatedBackend(
  "artist-preview-query",
  () => import("../backend/routes/artists/handlers/preview.ts"),
  () => import("../lib/http.ts"),
);
const mbid = "58e235fc-f6ea-4614-9ed4-9855a5665ae1";

afterAll(() => cleanupIsolatedState(state));

test("a repeated artistName query is ignored and top tracks come from AurralBrainz", async () => {
  const requests: string[] = [];
  vi.spyOn(http, "get").mockImplementation(async (url) => {
    requests.push(String(url));
    return {
      status: 200,
      statusText: "OK",
      headers: {},
      data: {
        id: mbid,
        name: "Queen",
        topTracks: [{ recordingId: "r1", title: "Bohemian Rhapsody", durationMs: 354000 }],
      },
    };
  });
  const response = await preview.request(
    `/artists/${mbid}/preview?artistName=Queen&artistName=Bowie`,
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).tracks.length, 1);
  assert.equal(
    requests.some((url) => url.includes("api.deezer.com")),
    false,
  );
});

const unlinkedMbid = "5b11f4ce-a62d-471e-81fc-a69a8278c7da";

test(
  "missing AurralBrainz artists return an empty preview list quickly without calling Deezer",
  { timeout: 1_000 },
  async () => {
    const requests: string[] = [];
    vi.spyOn(http, "get").mockImplementation(async (url) => {
      requests.push(String(url));
      throw Object.assign(new Error("Not found"), { response: { status: 404 } });
    });
    const spaced = `a${" ".repeat(100_000)}b`;
    const response = await preview.request(
      `/artists/${unlinkedMbid}/preview?${new URLSearchParams({ artistName: spaced })}`,
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { tracks: [] });
    assert.equal(
      requests.some((url) => url.includes("api.deezer.com")),
      false,
    );
  },
);
