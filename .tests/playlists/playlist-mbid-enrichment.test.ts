import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { dbOps },
  { flowPlaylistConfig },
  { downloadTracker },
  { playlistManager },
  { enrichStaticPlaylistMbids },
] = await setupIsolatedBackend(
  "playlist-mbid-enrichment",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/playlists/playlistManager.ts"),
  () => import("../../backend/services/playlistMbidEnrichmentService.ts"),
);

type Resolver = NonNullable<
  NonNullable<Parameters<typeof enrichStaticPlaylistMbids>[1]>["resolveTrackContext"]
>;
type ResolvedTrack = Awaited<ReturnType<Resolver>>;

const resolved = (
  track: Parameters<Resolver>[0],
  overrides: Partial<ResolvedTrack> = {},
): ResolvedTrack => ({
  albumName: null,
  artistMbid: null,
  albumMbid: null,
  trackMbid: null,
  releaseMbid: null,
  durationMs: null,
  ...track,
  artistName: track.artistName ?? "",
  trackName: track.trackName ?? "",
  recordingMbidAliases: track.recordingMbidAliases ?? [],
  releaseYear: track.releaseYear == null ? null : String(track.releaseYear),
  artistAliases: track.artistAliases ?? [],
  ...overrides,
});

beforeEach(() => {
  downloadTracker.clearAll();
  resetDatabase(db);
  dbOps.updateSettings({
    integrations: {},
    onboardingComplete: true,
    flows: [],
    staticPlaylists: [],
  });
});

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

test("enrichStaticPlaylistMbids fills missing playlist and job MBIDs", async () => {
  const track = { artistName: "Refused", trackName: "New Noise" };
  const jobId = downloadTracker.addJob(track, "library");
  assert.ok(jobId != null);
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Imported",
    tracks: [{ ...track, canonicalJobId: jobId }],
  });

  const result = await enrichStaticPlaylistMbids(playlist.id, {
    resolveTrackContext: async (track) =>
      resolved(track, {
        albumName: "The Shape of Punk to Come",
        artistMbid: "artist-refused",
        albumMbid: "album-shape",
        trackMbid: "track-new-noise",
        releaseYear: "1998",
        durationMs: 308000,
        artistAliases: ["Refused SE"],
        trackNumber: 1,
        albumTrackCount: 12,
        albumTrackTitles: ["Worms of the Senses", "New Noise"],
      }),
  });

  const storedTrack = flowPlaylistConfig.getStaticPlaylist(playlist.id)?.tracks?.[0];
  assert.ok(storedTrack != null);
  const storedJob = downloadTracker.getJob(jobId);
  assert.ok(storedJob != null);

  assert.equal(result.changed, true);
  assert.equal(result.playlistTracksUpdated, 1);
  assert.equal(result.jobsUpdated, 1);
  assert.equal(storedTrack.artistMbid, "artist-refused");
  assert.equal(storedTrack.albumMbid, "album-shape");
  assert.equal(storedTrack.trackMbid, "track-new-noise");
  assert.equal(storedTrack.albumName, "The Shape of Punk to Come");
  assert.equal(storedJob.artistMbid, "artist-refused");
  assert.equal(storedJob.albumMbid, "album-shape");
  assert.equal(storedJob.trackMbid, "track-new-noise");
  assert.equal(storedJob.trackNumber, 1);
  assert.equal(storedJob.albumTrackCount, 12);
});

test("enrichStaticPlaylistMbids resolves a track that names no album on its job's album", async () => {
  const song = { artistName: "Refused", trackName: "New Noise" };
  const liveJobId = downloadTracker.addJob({ ...song, albumName: "Live at the Ritz" }, "library");
  const jobId = downloadTracker.addJob(
    { ...song, albumName: "The Shape of Punk to Come" },
    "library",
  );
  assert.ok(liveJobId != null && jobId != null);
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Imported",
    tracks: [
      {
        ...song,
        albumName: "Greatest Hits",
        artistMbid: "artist-refused",
        albumMbid: "album-hits",
        trackMbid: "track-hits",
      },
      { ...song, albumName: "Live at the Ritz", canonicalJobId: liveJobId },
      { ...song, canonicalJobId: jobId },
    ],
  });

  await enrichStaticPlaylistMbids(playlist.id, {
    resolveTrackContext: async (track) =>
      resolved(track, {
        albumMbid: {
          "The Shape of Punk to Come": "album-shape",
          "Live at the Ritz": "album-live",
        }[String(track.albumName)],
        trackMbid: "track-new-noise",
      }),
  });

  assert.equal(downloadTracker.getJob(jobId)?.albumMbid, "album-shape");
  assert.equal(downloadTracker.getJob(liveJobId)?.albumMbid, "album-live");
  const [, , stored] = flowPlaylistConfig.getStaticPlaylist(playlist.id)?.tracks ?? [];
  assert.equal(stored?.albumName, "The Shape of Punk to Come");
  assert.equal(stored?.albumMbid, "album-shape");
});

test("enrichStaticPlaylistMbids keeps a Library file's own album when the playlist names another", async () => {
  const song = { artistName: "Kate Bush", trackName: "Running Up That Hill" };
  const links = ["recording-hounds", null].map((trackMbid) => {
    const jobId = downloadTracker.addJob(
      { ...song, albumName: "Hounds of Love", trackMbid },
      "library",
    );
    assert.ok(jobId != null);
    downloadTracker.setDone(jobId, `/library/Kate Bush/${trackMbid}.flac`);
    return { jobId, trackMbid };
  });
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Imported",
    tracks: links.map(({ jobId }, index) => ({
      ...song,
      albumName: `Music of the Millennium ${index + 1}`,
      canonicalJobId: jobId,
    })),
  });

  await enrichStaticPlaylistMbids(playlist.id, {
    resolveTrackContext: async (track) =>
      resolved(track, {
        artistMbid: "artist-kate",
        albumMbid: "album-millennium",
        trackMbid: "recording-millennium",
        trackNumber: 12,
      }),
  });

  const stored = flowPlaylistConfig.getStaticPlaylist(playlist.id)?.tracks ?? [];
  assert.deepEqual(
    stored.map((track) => [track.albumMbid, track.trackMbid]),
    [
      ["album-millennium", "recording-hounds"],
      ["album-millennium", "recording-millennium"],
    ],
  );
  assert.deepEqual(
    links.map(({ jobId }) => {
      const job = downloadTracker.getJob(jobId);
      return [job?.albumName, job?.artistMbid, job?.albumMbid, job?.trackMbid, job?.trackNumber];
    }),
    links.map(({ trackMbid }) => ["Hounds of Love", null, null, trackMbid, null]),
  );
});

test("enrichStaticPlaylistMbids fills a job that still downloads and a file on the album the playlist means", async () => {
  const jobs = [
    { trackName: "Cloudbusting", albumName: "Best Of" },
    { trackName: "The Big Sky", albumName: "Best Of", trackMbid: "recording-asked" },
    { trackName: "Waking the Witch", albumName: "Hounds (Remaster)", albumMbid: "album-hounds" },
  ].map((job) => {
    const id = downloadTracker.addJob({ ...job, artistName: "Kate Bush" }, "library");
    assert.ok(id != null);
    return { id, trackName: job.trackName };
  });
  downloadTracker.setDone(jobs[2]!.id, "/library/Kate Bush/Waking the Witch.flac");
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Imported",
    tracks: jobs.map(({ id, trackName }) => ({
      artistName: "Kate Bush",
      trackName,
      albumName: "Hounds of Love",
      canonicalJobId: id,
    })),
  });

  await enrichStaticPlaylistMbids(playlist.id, {
    resolveTrackContext: async (track) =>
      resolved(track, { albumMbid: "album-hounds", trackMbid: "recording-found", trackNumber: 5 }),
  });

  assert.deepEqual(
    jobs.map(({ id }) => downloadTracker.getJob(id)?.trackNumber),
    [5, null, 5],
  );
  assert.deepEqual(
    flowPlaylistConfig.getStaticPlaylist(playlist.id)?.tracks.map(({ trackMbid }) => trackMbid),
    ["recording-found", "recording-found", "recording-found"],
  );
});

test("enrichStaticPlaylistMbids rescans only an updated downloaded job's file", async () => {
  const finalPath = "/library/Refused/New Noise.flac";
  const jobId = downloadTracker.addJob(
    { artistName: "Refused", trackName: "New Noise" },
    "library",
  );
  assert.ok(jobId != null);
  downloadTracker.setDone(jobId, finalPath);
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Downloaded",
    tracks: [{ artistName: "Refused", trackName: "New Noise", canonicalJobId: jobId }],
  });
  const scheduleScanLibrary = vi
    .spyOn(playlistManager, "scheduleScanLibrary")
    .mockImplementation(() => 1);

  await enrichStaticPlaylistMbids(playlist.id, {
    resolveTrackContext: async (track) =>
      resolved(track, {
        artistMbid: "artist-refused",
        albumMbid: "album-shape",
        trackMbid: "track-new-noise",
      }),
  });

  assert.deepEqual(scheduleScanLibrary.mock.calls, [[false, [finalPath]]]);
});

test("enrichStaticPlaylistMbids does not scan for a job that has no file yet", async () => {
  const track = { artistName: "Refused", trackName: "New Noise" };
  const jobId = downloadTracker.addJob(track, "library");
  assert.ok(jobId != null);
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Downloading",
    tracks: [{ ...track, canonicalJobId: jobId }],
  });
  const scheduleScanLibrary = vi
    .spyOn(playlistManager, "scheduleScanLibrary")
    .mockImplementation(() => 1);

  const result = await enrichStaticPlaylistMbids(playlist.id, {
    resolveTrackContext: async (track) =>
      resolved(track, {
        artistMbid: "artist-refused",
        albumMbid: "album-shape",
        trackMbid: "track-new-noise",
      }),
  });

  assert.equal(result.jobsUpdated, 1);
  assert.equal(scheduleScanLibrary.mock.calls.length, 0);
});

test("enrichStaticPlaylistMbids returns missing when playlist not found", async () => {
  const result = await enrichStaticPlaylistMbids("nonexistent-id");
  assert.equal(result.missing, true);
  assert.equal(result.changed, false);
});

test("enrichStaticPlaylistMbids handles resolveTrackContext throwing by falling back to original track", async () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Fragile",
    tracks: [{ artistName: "Unknown", trackName: "Ghost" }],
  });

  const result = await enrichStaticPlaylistMbids(playlist.id, {
    resolveTrackContext: () => {
      throw new Error("resolve failed");
    },
  });

  assert.equal(result.changed, false);
  const storedTrack = flowPlaylistConfig.getStaticPlaylist(playlist.id)?.tracks?.[0];
  assert.ok(storedTrack != null);
  assert.ok(!storedTrack.artistMbid);
});

test("enrichStaticPlaylistMbids stops retrying the same unavailable album within one run", async () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Unavailable album",
    tracks: ["First", "Second", "Third"].map((trackName) => ({
      artistName: "Tool",
      albumName: "Undertow",
      albumMbid: "undertow-mbid",
      trackName,
    })),
  });
  let resolverCalls = 0;

  const result = await enrichStaticPlaylistMbids(playlist.id, {
    resolveTrackContext: () => {
      resolverCalls += 1;
      throw new Error("metadata unavailable");
    },
  });

  assert.equal(resolverCalls, 1);
  assert.equal(result.changed, false);
});

test("enrichStaticPlaylistMbids leaves already-enriched tracks unchanged", async () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Enriched",
    tracks: [
      {
        artistName: "Radiohead",
        trackName: "Creep",
        artistMbid: "radiohead-mbid",
        trackMbid: "creep-mbid",
      },
    ],
  });

  const result = await enrichStaticPlaylistMbids(playlist.id, {
    resolveTrackContext: async (track) =>
      resolved(track, {
        albumName: "Pablo Honey",
        albumMbid: "pablo-honey-mbid",
      }),
  });

  assert.equal(result.changed, true);
  assert.equal(result.playlistTracksUpdated, 1);
});

test("enrichStaticPlaylistMbids does not re-resolve complete tracks", async () => {
  const playlist = flowPlaylistConfig.createStaticPlaylist({
    name: "Complete",
    tracks: [
      {
        artistName: "Radiohead",
        trackName: "Creep",
        artistMbid: "radiohead-mbid",
        albumMbid: "pablo-honey-mbid",
        trackMbid: "creep-mbid",
      },
    ],
  });
  let resolverCalls = 0;

  const result = await enrichStaticPlaylistMbids(playlist.id, {
    resolveTrackContext: async (track) => {
      resolverCalls += 1;
      return resolved(track);
    },
  });

  assert.equal(resolverCalls, 0);
  assert.equal(result.changed, false);
});
