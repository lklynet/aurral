import assert from "node:assert/strict";
import { afterAll, test } from "vite-plus/test";
import {
  applyIsolatedBackendEnv,
  cleanupIsolatedState,
  createIsolatedStateDir,
} from "./helpers/backendTestHarness.ts";

const state = await createIsolatedStateDir("listenbrainz-jspf-publish");
applyIsolatedBackendEnv(state);

const { db } = await import("../backend/config/db-sqlite.ts");
const { buildListenbrainzJspfPayload, listenbrainzCreatePlaylist } =
  await import("../backend/services/apiClients/listenbrainz.ts");
const { flowPlaylistConfig } = await import("../backend/services/playlists/flowPlaylistConfig.ts");
const { publishStaticPlaylistToListenBrainz } =
  await import("../backend/services/playlists/listenbrainzPublish.ts");
const { scrobbleConnectionStore } = await import("../backend/services/scrobbleConnectionStore.ts");

const RECORDING_A = "11111111-1111-4111-8111-111111111111";
const RECORDING_B = "22222222-2222-4222-8222-222222222222";
const PLAYLIST_MBID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function createTestUser(username: string) {
  const result = db
    .prepare("INSERT INTO users (username, password_hash, role) VALUES (?, 'hash', 'admin')")
    .run(username);
  return Number(result.lastInsertRowid);
}

afterAll(async () => {
  await cleanupIsolatedState(state);
});

test("buildListenbrainzJspfPayload formats standard JSPF tracks and skips invalid MBIDs", () => {
  const payload = buildListenbrainzJspfPayload({
    title: "Late Night Synths",
    description: "Warm analog favorites",
    isPublic: false,
    tracks: [
      {
        recordingMbid: RECORDING_A.toUpperCase(),
        title: "Midnight City",
        artist: "M83",
        album: "Hurry Up, We're Dreaming",
        durationMs: 243500,
      },
      {
        recordingMbid: "not-a-valid-uuid",
        title: "Skip Me",
      },
    ],
  });

  assert.deepEqual(payload, {
    playlist: {
      title: "Late Night Synths",
      annotation: "Warm analog favorites",
      extension: {
        "https://musicbrainz.org/doc/jspf#playlist": {
          public: false,
        },
      },
      track: [
        {
          identifier: [`https://musicbrainz.org/recording/${RECORDING_A}`],
          title: "Midnight City",
          creator: "M83",
          album: "Hurry Up, We're Dreaming",
          duration: 243500,
        },
      ],
    },
  });
});

test("publishStaticPlaylistToListenBrainz requires connection and resolves direct + library MBIDs", async () => {
  const userId = createTestUser("lb-publish");
  const now = Date.now();
  const trackRow = db
    .prepare(
      "INSERT INTO library_tracks (identity_key, mbid, title, artist_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run("lib-track-b", RECORDING_B, "Track B", "Artist B", now, now);
  const libraryTrackId = Number(trackRow.lastInsertRowid);

  const playlist = flowPlaylistConfig.createStaticPlaylist({
    id: "pl-publish-1",
    name: "Roadtrip Mix",
    description: "Exported from Aurral",
    ownerUserId: userId,
    tracks: [
      { artistName: "Artist A", trackName: "Track A", trackMbid: RECORDING_A, durationMs: 210000 },
      { artistName: "Artist B", trackName: "Track B", libraryTrackId },
      { artistName: "Artist C", trackName: "Untagged Local File" },
    ],
  });

  await assert.rejects(
    () => publishStaticPlaylistToListenBrainz(userId, playlist),
    (error: Error & { statusCode?: number }) => error.statusCode === 401,
  );

  scrobbleConnectionStore.saveConnection(userId, "listenbrainz", {
    token: "lb-publish-token",
    displayName: "ponzi",
  });

  const capturedCalls: Parameters<typeof listenbrainzCreatePlaylist>[0][] = [];
  const result = await publishStaticPlaylistToListenBrainz(userId, playlist, {
    createFn: async (input) => {
      capturedCalls.push(input);
      return {
        playlistMbid: PLAYLIST_MBID,
        url: `https://listenbrainz.org/playlist/${PLAYLIST_MBID}`,
      };
    },
  });

  assert.deepEqual(result, {
    playlistMbid: PLAYLIST_MBID,
    url: `https://listenbrainz.org/playlist/${PLAYLIST_MBID}`,
    exportedCount: 2,
    skippedCount: 1,
  });
  const [captured] = capturedCalls;
  assert.ok(captured);
  assert.equal(captured.title, "Roadtrip Mix");
  assert.equal(captured.description, "Exported from Aurral");
  assert.equal(captured.isPublic, false);
  assert.equal(captured.token, "lb-publish-token");
  assert.deepEqual(
    captured.tracks.map((track) => track.recordingMbid),
    [RECORDING_A, RECORDING_B],
  );

  const untaggedPlaylist = flowPlaylistConfig.createStaticPlaylist({
    id: "pl-publish-empty",
    name: "No MBIDs",
    ownerUserId: userId,
    tracks: [{ artistName: "Local", trackName: "Demo" }],
  });
  await assert.rejects(
    () => publishStaticPlaylistToListenBrainz(userId, untaggedPlaylist),
    (error: Error & { statusCode?: number }) => error.statusCode === 400,
  );
});
