import assert from "node:assert/strict";
import { test, afterAll, vi } from "vite-plus/test";
import { browsePlaylistSource } from "../../lib/browsePlaylists.ts";
import { http } from "../../lib/http.ts";
import { setupIsolatedBackend, cleanupIsolatedState } from "../helpers/backendTestHarness.ts";

const [
  state,
  { db },
  { userOps },
  { updateListenHistory },
  { musicNeighbor, playableTracks, weeklyCards, listenBrainzMix },
  { addDiscoveryFeedback },
  { requireImportList },
] = await setupIsolatedBackend(
  "listenbrainz-discovery",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/listeningHistory.ts"),
  () => import("../../backend/services/discovery/listenBrainz.ts"),
  () => import("../../backend/services/discovery/feedback.ts"),
  () => import("../../backend/services/importLists/importPlaylist.ts"),
);
afterAll(() => cleanupIsolatedState(state));
const ok = (data: unknown) => ({ data, status: 200, statusText: "OK", headers: {} });
test("neighbors use public data, skip played songs and respect the listener’s blocklist", async () => {
  const user = userOps.createUser("neighbors", "hash");
  assert.ok(user);
  const get = vi.spyOn(http, "get").mockImplementation(async (url, options) => {
    assert.equal(options?.headers?.Authorization, undefined);
    if (url.endsWith("/similar-users"))
      return ok({ payload: [{ user_name: "juniper", similarity: 0.7 }] });
    if (url.endsWith("/artists"))
      return ok({ payload: { artists: [{ artist_name: "Slowdive" }] } });
    assert.ok(url.endsWith("/juniper/recordings"));
    return ok({
      payload: {
        recordings: [
          {
            artist_name: "Slowdive",
            track_name: "Spanish Air",
            artist_mbids: [null, "a3cb23fc-acd3-4ce0-8f36-1e5aa6a18432"],
            caa_id: 44218204547,
            caa_release_mbid: "5c1f1a40-29a4-4b3d-9c3e-0e1f2a3b4c5d",
          },
          { artist_name: "Slowdive", track_name: "Alison" },
          { artist_name: "Hidden", track_name: "Invisible" },
        ],
      },
    });
  });
  assert.equal(await musicNeighbor(user.id), null);
  assert.deepEqual(await weeklyCards(user.id), []);
  assert.equal(get.mock.calls.length, 0);
  updateListenHistory(user.id, { listenbrainz: "my-profile" });
  addDiscoveryFeedback(user.id, { action: "block_artist", artistName: "Hidden" });
  const play = db.prepare<[number, string]>(
    "INSERT INTO play_events (user_id,track_id,artist,title,played_at,source,created_at) VALUES (?,'x','Slowdive',?,1,'test',1)",
  );
  play.run(user.id, "alison");
  const neighbor = await musicNeighbor(user.id);
  assert.equal(neighbor?.username, "juniper");
  assert.deepEqual(neighbor.sharedArtists, ["Slowdive"]);
  assert.deepEqual(
    neighbor.tracks.map((t) => t.trackName),
    ["Spanish Air"],
  );
  assert.equal(neighbor.tracks[0]?.artistMbid, "a3cb23fc-acd3-4ce0-8f36-1e5aa6a18432");
  assert.equal(
    neighbor.tracks[0]?.artworkUrl,
    "https://coverartarchive.org/release/5c1f1a40-29a4-4b3d-9c3e-0e1f2a3b4c5d/44218204547-500.jpg",
  );
  play.run(user.id, "Spanish Air");
  assert.equal(await musicNeighbor(user.id), null);
  assert.equal(get.mock.calls.length, 3);
  get.mockRestore();
});

test("neighbors skip 204 candidates and fall back to all_time artists for shared taste", async () => {
  const user = userOps.createUser("neighbors-fallback", "hash");
  assert.ok(user);
  const noContent = () => ({ data: null, status: 204, statusText: "No Content", headers: {} });
  const get = vi.spyOn(http, "get").mockImplementation(async (url, options) => {
    if (url.endsWith("/similar-users")) {
      return ok({
        payload: [
          { user_name: "quiet-a", similarity: 0.9 },
          { user_name: "active-b", similarity: 0.8 },
        ],
      });
    }
    if (url.endsWith("/artists")) {
      if (options?.query?.range === "month") return noContent();
      return ok({ payload: { artists: [{ artist_name: "Boards of Canada" }] } });
    }
    if (url.endsWith("/quiet-a/recordings")) return noContent();
    return ok({
      payload: {
        recordings: [{ artist_name: "Boards of Canada", track_name: "Roygbiv" }],
      },
    });
  });
  updateListenHistory(user.id, { listenbrainz: "fallback-profile" });
  const neighbor = await musicNeighbor(user.id);
  assert.equal(neighbor?.username, "active-b");
  assert.deepEqual(neighbor.sharedArtists, ["Boards of Canada"]);
  assert.deepEqual(
    neighbor.tracks.map((t) => t.trackName),
    ["Roygbiv"],
  );
  assert.equal(neighbor.tracks[0]?.artworkUrl, null);
  get.mockRestore();
});

test("weekly mixes use the latest public edition and never switch the saved source to a different profile", async () => {
  const user = userOps.createUser("mixes", "hash");
  assert.ok(user);
  const id = "00000000-0000-4000-8000-000000000002";
  const entry = (id: string, date: string) => ({
    playlist: {
      date,
      identifier: "https://listenbrainz.org/playlist/" + id,
      extension: {
        "https://musicbrainz.org/doc/jspf#playlist": {
          additional_metadata: { algorithm_metadata: { source_patch: "weekly-exploration" } },
        },
      },
    },
  });
  const get = vi.spyOn(http, "get").mockImplementation(async (url, options) => {
    assert.equal(options?.headers?.Authorization, undefined);
    if (url.endsWith("/createdfor"))
      return ok({
        playlists: [
          entry(id, "2026-12-14"),
          entry("00000000-0000-4000-8000-000000000001", "2026-12-07"),
        ],
      });
    assert.ok(url.endsWith("/playlist/" + id));
    return ok({
      playlist: {
        track: [
          {
            title: "Kyoto",
            creator: "Phoebe Bridgers",
            extension: {
              "https://musicbrainz.org/doc/jspf#track": {
                additional_metadata: {
                  caa_id: 12345678,
                  caa_release_mbid: "6c1f1a40-29a4-4b3d-9c3e-0e1f2a3b4c5d",
                },
              },
            },
          },
        ],
      },
    });
  });
  updateListenHistory(user.id, { listenbrainz: "river" });
  const [card] = await weeklyCards(user.id);
  assert.ok(card);
  assert.equal(card.name, "Weekly Exploration");
  const list = requireImportList("listenbrainz-createdfor");
  const ref = { userId: user.id, externalId: card.id };
  const source = { provider: "listenbrainz-createdfor", syncEnabled: true };
  assert.deepEqual(browsePlaylistSource({ ...source, externalId: card.id }), {
    provider: "listenbrainz",
    id: card.id,
  });
  assert.equal(browsePlaylistSource({ ...source, externalId: "weekly-jams" }), null);
  assert.equal(list.isConnected?.(user.id, card.id), true);
  assert.equal(list.connectionKey?.(card.id), "listenbrainz-profile");
  assert.equal(list.connectionKey?.("weekly-jams"), "ListenBrainz");
  assert.equal((await list.fetch(ref)).tracks[0]?.trackName, "Kyoto");
  const mix = await listenBrainzMix(user.id, card.id);
  assert.equal(mix.card.updatedAt, "2026-12-14T00:00:00.000Z");
  assert.equal(
    playableTracks(mix.tracks)[0]?.artworkUrl,
    "https://coverartarchive.org/release/6c1f1a40-29a4-4b3d-9c3e-0e1f2a3b4c5d/12345678-500.jpg",
  );
  assert.equal(list.isConnected?.(user.id, "weekly-jams"), false);
  addDiscoveryFeedback(user.id, { action: "block_artist", artistName: "Phoebe Bridgers" });
  await assert.rejects(list.fetch(ref), { code: "PLAYLIST_NOT_FOUND" });
  assert.equal(get.mock.calls.length, 2);
  updateListenHistory(user.id, { listenbrainz: "brook" });
  await assert.rejects(list.fetch(ref), { message: "No current ListenBrainz mix" });
  updateListenHistory(user.id, { listenbrainz: null });
  assert.equal(list.isConnected?.(user.id, card.id), false);
  get.mockRestore();
});
