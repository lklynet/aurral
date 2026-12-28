import "../helpers/unpacedMetadata.ts";
import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { signedInAs } from "../helpers/honoApp.ts";
import { testUser } from "../helpers/userFixtures.ts";
import { writeFlacFixture } from "../helpers/flacFixture.ts";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";
import type { LibraryTracksRow } from "../../backend/db/rows.ts";

const [
  isolatedState,
  { db },
  { dbOps, userOps },
  store,
  { addDiscoveryFeedback },
  { flowTrackSource },
  { favoriteSongKey, loadFavoriteCandidates, pickFavorites },
  { downloadTracker },
  { flowPlaylistConfig, invalidateFlowPlaylistConfigCache },
  { processPlaylistOperation },
  { downloadWorker },
  { playlistManager },
  { scanConfiguredLibrary },
  { saveReadOnlyFolderPaths },
  { libraryManager },
  { resolveDownloadRoot },
  { api },
] = await setupIsolatedBackend(
  "flow-favorites",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/discovery/feedback.ts"),
  () => import("../../backend/services/flows/flowTrackSource.ts"),
  () => import("../../backend/services/flows/favoriteTracks.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/playlists/playlistOperations.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/services/playlists/playlistManager.ts"),
  () => import("../../backend/services/libraryIndexService.ts"),
  () => import("../../backend/services/libraryFolders.ts"),
  () => import("../../backend/services/libraryManager.ts"),
  () => import("../../backend/services/downloadPaths.ts"),
  () => import("../../backend/routes/api.ts"),
);

afterAll(() => cleanupIsolatedState(isolatedState));

const DAY = 86_400_000;
const NOW = Date.now();
const FAVORITE = "One of your favorites";
const PLAYED = "One you play often";
const VA = "Various Artists";
const readOnlyRoot = path.join(isolatedState.baseDir, "read-only");
const mbid = (kind: number, n: number) =>
  `00000000-0000-4000-8000-${String(kind * 1000 + n).padStart(12, "0")}`;
const seeded = (seed: number) => () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};

let owner = 0;
let other = 0;

beforeEach(async () => {
  resetDatabase(db);
  dbOps.updateSettings({
    integrations: {
      ytdlp: { enabled: false },
      slskd: { enabled: true, url: "http://slskd", apiKey: "test" },
    },
    onboardingComplete: true,
    flows: [],
    staticPlaylists: [],
    playlistWorker: { concurrency: 1 },
  });
  invalidateFlowPlaylistConfigCache();
  downloadTracker.clearAll();
  saveReadOnlyFolderPaths([]);
  await rm(resolveDownloadRoot(), { recursive: true, force: true });
  await rm(readOnlyRoot, { recursive: true, force: true });
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 404 }));
  vi.spyOn(downloadWorker, "start").mockResolvedValue(undefined);
  vi.spyOn(playlistManager, "scheduleScanLibrary").mockReturnValue(0);
  vi.spyOn(flowTrackSource, "getDiscoverTracks").mockImplementation(async (limit) =>
    Array.from({ length: limit }, (_, index) =>
      flowTrackSource._buildTrackEntry({ artistName: `New ${index}`, trackName: "New Song" })!,
    ),
  );
  owner = userOps.createUser("owner", "hash", "admin")!.id;
  other = userOps.createUser("other", "hash", "user")!.id;
});

type Song = {
  artist: string;
  noTrackArtist?: boolean;
  title: string;
  album?: string;
  albumArtist?: string;
  year?: string;
  track?: number;
  source?: string;
  file?: string;
  available?: boolean;
  stars?: number[];
  plays?: number;
  playedAt?: number;
  taste?: boolean;
  playedAs?: string;
  albumLink?: "none" | "track only";
  ids?: { albumMbid: string | null; releaseMbid: string; trackMbid: string; artistMbid: string };
};

const albumOf = (song: Song) => song.album ?? `${song.artist} LP`;

function react(song: Song, track: Pick<LibraryTracksRow, "id" | "identity_key">) {
  const star = db.prepare(`INSERT INTO subsonic_stars (user_id, entity_kind, entity_key, created_at)
    VALUES (?, 'song', ?, 0)`);
  for (const userId of song.stars ?? []) star.run(userId, track.identity_key);
  const play = db.prepare(`INSERT INTO play_events
    (user_id, track_id, title, artist, played_at, source, created_at, include_in_taste)
    VALUES (?, ?, ?, ?, ?, 'test', 0, ?)`);
  const at = song.playedAt ?? NOW - 60 * DAY;
  for (let count = 0; count < (song.plays ?? 0); count += 1) {
    const title = count % 2 === 0 && song.playedAs ? song.playedAs : song.title;
    play.run(owner, String(track.id), title, song.artist, at, song.taste === false ? 0 : 1);
  }
}

function addSong(song: Song) {
  const albumArtist = song.albumArtist ?? song.artist;
  const artistId = store.upsertLibraryArtist({ identityKey: albumArtist, name: albumArtist }).id;
  const album = store.upsertLibraryAlbum({
    identityKey: `${albumArtist}:${albumOf(song)}`,
    artistId,
    title: albumOf(song),
    releaseDate: song.year ?? null,
  });
  const identityKey = `${albumOf(song)}:${song.title}`;
  const track = store.upsertLibraryTrack({
    identityKey,
    title: song.title,
    artistName: song.noTrackArtist ? null : song.artist,
  });
  if (song.albumLink !== "none") {
    store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  }
  store.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: song.albumLink ? null : album.id,
    source: song.source ?? "aurral",
    path: song.file ?? `/m/${song.title}.flac`,
    available: song.available ?? true,
  });
  react(song, track);
  return { trackId: track.id, albumId: album.id };
}

async function scanSongs(songs: Song[]) {
  const root = resolveDownloadRoot();
  const placed = songs.map((song) => {
    const folder = song.source === "readonly" ? readOnlyRoot : root;
    const albumArtist = song.albumArtist ?? song.artist;
    const file = path.join(folder, albumArtist, albumOf(song), `${song.title}.flac`);
    return { ...song, albumArtist, path: file };
  });
  for (const { artist, albumArtist, title, track = 1, ids, path: file, ...song } of placed) {
    await writeFlacFixture(file, {
      artist,
      album_artist: albumArtist,
      album: albumOf({ artist, title, ...song }),
      title,
      track,
      MUSICBRAINZ_ALBUMID: ids?.releaseMbid ?? "",
      MUSICBRAINZ_RELEASEGROUPID: ids?.albumMbid ?? "",
      MUSICBRAINZ_TRACKID: ids?.trackMbid ?? "",
      MUSICBRAINZ_ARTISTID: ids?.artistMbid ?? "",
      MUSICBRAINZ_ALBUMARTISTID: albumArtist === VA ? "89ad4ac3-39f7-470e-963a-56509c546377" : "",
    });
  }
  await mkdir(readOnlyRoot, { recursive: true });
  saveReadOnlyFolderPaths([readOnlyRoot]);
  await scanConfiguredLibrary({ musicRoot: root, includeReadOnly: true });
  return placed.map((song) => {
    const track = db
      .prepare<[string], Pick<LibraryTracksRow, "id" | "identity_key"> & { album_id: number }>(
        `SELECT track.id, track.identity_key, media.album_id FROM library_media_files AS media
         JOIN library_tracks AS track ON track.id = media.track_id
         WHERE media.path = ? AND media.available = 1`,
      )
      .get(song.path);
    assert.ok(track, song.path);
    react(song, track);
    return { ...song, trackId: track.id, albumId: track.album_id };
  });
}

const requestPlaylists = (route: string, init?: RequestInit) =>
  signedInAs(testUser(owner, { role: "admin", permissions: { accessPlaylists: true } }))
    .route("/", api)
    .request(`/playlists${route}`, init);

const historyOf = (flowId: string) =>
  dbOps
    .getAurralHistory({ limit: 50 })
    .find((entry) => entry.kind === "flow_generating" && entry.href?.endsWith(flowId))?.subtitle;

const filesIn = (folder: string) =>
  readdir(folder, { recursive: true }).catch((error: NodeJS.ErrnoException) =>
    error.code === "ENOENT" ? [] : Promise.reject(error),
  );

const startFlow = async (flowId: string) =>
  (await processPlaylistOperation({ kind: "manual-start-flow", flowId })) as { empty?: boolean };

const walk = { batchSize: 24, artistLimit: 300 };
const artistIds = new Map<string, number>();
let candidates = 0;

function candidate(artistName: string, albumId?: number) {
  if (!artistIds.has(artistName)) artistIds.set(artistName, artistIds.size + 1);
  candidates += 1;
  const artistId = artistIds.get(artistName)!;
  return {
    trackId: candidates,
    artistId,
    albumId: albumId ?? 10_000 + candidates,
    artistName,
    path: `/m/${candidates}.flac`,
  };
}

const byArtist = (artistName: string, count: number, albumId?: number) =>
  Array.from({ length: count }, () => candidate(artistName, albumId));
const manyArtists = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => candidate(`${prefix} ${index}`));

test("the walk keeps the count full, applies the caps without padding, and bounds the tag checks", async () => {
  const stat = async () => ({});
  const ranked = ["A", "B", "C", "D"].map((artist) => candidate(artist));
  const missing = async (file: string) =>
    file === ranked[0]?.path ? Promise.reject(new Error("ENOENT")) : {};
  const full = await pickFavorites(ranked, 3, { ...walk, stat: missing });
  assert.deepEqual(full.map((pick) => pick.artistName).sort(), ["B", "C", "D"]);

  const ten = [...byArtist("X", 4), ...byArtist("Y", 3), ...byArtist("Z", 3)];
  const capped = await pickFavorites(ten, 9, { ...walk, stat });
  assert.deepEqual(capped.map((pick) => pick.artistName).sort(), ["X", "X", "Y", "Y", "Z", "Z"]);
  assert.ok(capped.every((pick, index) => pick.artistId !== capped[index - 1]?.artistId));
  assert.equal((await pickFavorites(byArtist("One Album", 4, 1), 48, { ...walk, stat })).length, 3);
  const statted = vi.fn(async () => ({}));
  const busy = await pickFavorites(byArtist("Busy", 100), 36, { ...walk, stat: statted });
  assert.deepEqual([busy.length, statted.mock.calls.length], [3, 24]);

  const keepAll = vi.fn(async (artists: string[]) => new Set(artists));
  const kept = await pickFavorites(manyArtists("Kept", 100), 10, {
    ...walk,
    stat,
    keepArtists: keepAll,
  });
  assert.deepEqual([kept.length, keepAll.mock.calls.length], [10, 1]);
  const dropAll = vi.fn(async (_artists: string[]) => new Set<string>());
  const dropped = await pickFavorites(manyArtists("Dropped", 400), 10, {
    ...walk,
    stat,
    keepArtists: dropAll,
  });
  const checked = dropAll.mock.calls.flatMap(([artists]) => artists).length;
  assert.deepEqual(dropped, []);
  assert.ok(checked > 276 && checked <= 300, `${checked} artists checked`);
});

type Context = Parameters<typeof flowTrackSource.getFavoriteTracks>[1];

const favoritesFor = async (
  limit: number,
  context: Context,
  seed = 1,
  stat = async (_: string) => ({}),
) =>
  (await flowTrackSource.getFavoriteTracks(limit, context, { random: seeded(seed), stat }))
    .map(({ artistName, trackName, libraryFile, reason }) => {
      const readOnly = libraryFile.readOnly ? " (read-only)" : "";
      return `${artistName} - ${trackName} @ ${libraryFile.path}${readOnly}: ${reason}`;
    })
    .sort();

test("Favorites picks the owner's favorited songs and songs played 3 or more times, one copy per song, and nothing else", async () => {
  const me = [owner];
  const flowsFolder = path.join(resolveDownloadRoot(), "_flows", "old");
  const songs: Song[] = [
    { artist: "Band A", title: "Fav Song", year: "1995", stars: me },
    { artist: "Band B", title: "Played Song", year: "2005", plays: 3 },
    { artist: "Band C", title: "Played Twice", plays: 2 },
    { artist: "Band D", title: "Left Out Of Taste", plays: 3, taste: false },
    { artist: "Band E", title: "Unavailable", stars: me, available: false },
    { artist: "Band F", title: "Flow File", stars: me, source: "flow" },
    { artist: "Band G", title: "Friend File", stars: me, source: "friend" },
    { artist: "Band H", title: "Under Flows", stars: me, file: `${flowsFolder}/x.flac` },
    { artist: "Band N", title: "Missing", stars: me },
    { artist: "Blocked Band", title: "Blocked Song", stars: me },
    { artist: "Band I", title: "Their Song", stars: [other] },
    { artist: "Band J", title: "Shared", plays: 3, file: "/m/Shared (album).flac" },
    { artist: "Band J", title: "Shared", album: "Comp Three", albumArtist: VA, stars: me },
    { artist: "Band K", title: "Both", stars: me, file: "/m/Both (first).flac" },
    { artist: "Band K", title: "Both", album: "K Live", stars: me },
    { artist: "Band L", title: "Read Only", source: "readonly", stars: me, file: "/ro/x.flac" },
    { artist: "Band P", title: "Same", year: "1985", stars: me, file: "/m/Same (old).flac" },
    { artist: "Band P", title: "Same", year: "1995", album: "P Comp", albumArtist: VA, plays: 1 },
    { artist: "Band Q", title: "Retagged", plays: 4, playedAs: "Retagged (2011 Remaster)" },
    { artist: "Band U", title: "Hit (2011 Remaster)", plays: 4, playedAs: "Hit" },
    { artist: "Band R", title: "Twice Favorite", stars: me, plays: 2 },
    { artist: "Band T", title: "Split Plays", plays: 2, file: "/m/Split Plays (album).flac" },
    {
      artist: "Band T",
      title: "Split Plays",
      album: "T Comp",
      albumArtist: VA,
      plays: 1,
      playedAs: "Split Plays - 2011 Remaster",
    },
    {
      artist: "Linked Artist",
      noTrackArtist: true,
      title: "Loose",
      year: "1995",
      stars: me,
      albumLink: "track only",
    },
    { artist: "Band S", title: "Orphan", stars: me, albumLink: "none" },
    ...[1, 2, 3, 4].map((n) => ({
      artist: `Perf ${n}`,
      title: `Perf ${n} Song`,
      album: n < 3 ? "Comp One" : "Comp Two",
      albumArtist: VA,
      stars: me,
    })),
  ];
  songs.forEach(addSong);
  const twoAlbums = addSong({
    artist: "Band V",
    title: "Two Albums",
    album: "V Best Of",
    year: "2015",
    stars: me,
    albumLink: "track only",
  });
  const debut = store.upsertLibraryAlbum({
    identityKey: "Band V:V Debut",
    artistId: store.upsertLibraryArtist({ identityKey: "Band V", name: "Band V" }).id,
    title: "V Debut",
    releaseDate: "1994",
  });
  store.linkLibraryAlbumTrack({ albumId: debut.id, trackId: twoAlbums.trackId, trackNumber: 1 });
  const twoFiles = addSong({ artist: "Band M", title: "Two Files", stars: me });
  store.upsertLibraryMediaFile({ ...twoFiles, source: "readonly", path: "/a/Two Files.flac" });
  addDiscoveryFeedback(owner, { action: "block_artist", artistName: "Blocked Band" });

  const nineties = flowTrackSource._buildFilters({ yearFrom: 1990, yearTo: 1999 }, new Set());
  const stat = async (file: string) =>
    file.endsWith("Missing.flac") ? Promise.reject(new Error("ENOENT")) : {};
  const picks = (context: Context) => favoritesFor(20, context, 1, stat);
  const expected = [
    `Band A - Fav Song @ /m/Fav Song.flac: ${FAVORITE}`,
    `Band B - Played Song @ /m/Played Song.flac: ${PLAYED}`,
    `Band J - Shared @ /m/Shared.flac: ${FAVORITE}`,
    `Band K - Both @ /m/Both (first).flac: ${FAVORITE}`,
    `Band L - Read Only @ /ro/x.flac (read-only): ${FAVORITE}`,
    `Band M - Two Files @ /m/Two Files.flac: ${FAVORITE}`,
    `Band P - Same @ /m/Same (old).flac: ${FAVORITE}`,
    `Band Q - Retagged @ /m/Retagged.flac: ${PLAYED}`,
    `Band R - Twice Favorite @ /m/Twice Favorite.flac: ${FAVORITE}`,
    `Band T - Split Plays @ /m/Split Plays (album).flac: ${PLAYED}`,
    `Band U - Hit (2011 Remaster) @ /m/Hit (2011 Remaster).flac: ${PLAYED}`,
    `Band V - Two Albums @ /m/Two Albums.flac: ${FAVORITE}`,
    `Linked Artist - Loose @ /m/Loose.flac: ${FAVORITE}`,
    ...[1, 2, 3, 4].map((n) => `Perf ${n} - Perf ${n} Song @ /m/Perf ${n} Song.flac: ${FAVORITE}`),
  ];
  assert.deepEqual(await picks({ ownerUserId: owner }), expected);
  assert.deepEqual(await picks({ ownerUserId: null }), expected);
  assert.deepEqual(await picks({ ownerUserId: other }), [
    `Band I - Their Song @ /m/Their Song.flac: ${FAVORITE}`,
  ]);
  assert.deepEqual(await picks({ ownerUserId: owner, filters: nineties }), [
    expected[0],
    `Band P - Same @ /m/Same.flac: ${FAVORITE}`,
    `Band V - Two Albums @ /m/Two Albums.flac: ${FAVORITE}`,
    `Linked Artist - Loose @ /m/Loose.flac: ${FAVORITE}`,
  ]);
  const plays = loadFavoriteCandidates(owner, Date.now(), () => true);
  assert.deepEqual(
    ["Twice Favorite", "Split Plays"].map(
      (title) => plays.find((song) => song.trackName === title)?.plays,
    ),
    [2, 3],
  );
});

test("songs not heard for 30 days and not in the last run come first", async () => {
  const me = [owner];
  const recently = NOW - 2 * DAY;
  const longAgo = NOW - 40 * DAY;
  const songs: Song[] = [
    { artist: "Fresh A", title: "Never Played", stars: me },
    { artist: "Fresh B", title: "Played Long Ago", plays: 3, playedAt: longAgo },
    { artist: "Fresh C", title: "Heard Last Month", stars: me, plays: 1, playedAt: longAgo },
    { artist: "Fresh D", title: "Also Never Played", stars: me },
    { artist: "Heard A", title: "Lately", stars: me, plays: 1, playedAt: recently },
    { artist: "Heard B", title: "Untasted", stars: me, plays: 1, playedAt: recently, taste: false },
    { artist: "Heard C", title: "Other Copy", plays: 1, playedAt: recently },
    { artist: "Heard C", title: "Other Copy", album: "Comp", albumArtist: VA, stars: me },
    { artist: "Again A", title: "Last Run", stars: me },
    { artist: "Again B", title: "Swapped Copy" },
    { artist: "Again B", title: "Swapped Copy", album: "Comp", albumArtist: VA, stars: me },
  ];
  songs.forEach(addSong);
  const lastRunSongKeys = new Set([
    favoriteSongKey("Again A", "Last Run"),
    favoriteSongKey("Again B", "Swapped Copy"),
  ]);
  const titles = async (limit: number, seed: number) =>
    (await favoritesFor(limit, { ownerUserId: owner, lastRunSongKeys }, seed))
      .map((line) => line.split(" - ")[1]!.split(" @ ")[0])
      .sort();
  for (const seed of [1, 2, 3, 4, 5]) {
    assert.deepEqual(
      await titles(4, seed),
      ["Also Never Played", "Heard Last Month", "Never Played", "Played Long Ago"],
      `seed ${seed}`,
    );
  }
  assert.equal((await titles(9, 1)).length, 9);
});

test("the finished flow: 40 songs at 36/4 seed 36 done Library links and 4 queued downloads", async () => {
  const songs = await scanSongs(
    Array.from({ length: 36 }, (_, index) => {
      const n = Math.floor(index / 3);
      return {
        artist: `Artist ${n}`,
        title: `Song ${index}`,
        track: (index % 3) + 1,
        ...(n === 11 && { album: "Hits", albumArtist: VA }),
        ...(n === 1 ? { plays: 3 } : { stars: [owner] }),
        ids: {
          albumMbid: n === 0 ? null : mbid(2, n),
          releaseMbid: mbid(1, n),
          trackMbid: mbid(3, index),
          artistMbid: mbid(4, n),
        },
      };
    }),
  );
  const byPath = new Map(songs.map((song) => [song.path, song]));
  const [gone, kept] = [songs[0]!, songs[6]!];
  const libraryJob = downloadTracker.addJob(
    { artistName: kept.artist, trackName: kept.title },
    "library",
  );
  assert.ok(libraryJob);
  const quality = { tier: "flac-standard", upgradeCheckedAt: NOW - DAY, upgradeMisses: 2 };
  downloadTracker.setDone(libraryJob, kept.path, albumOf(kept), null, { quality });
  const flow = flowPlaylistConfig.createFlow({
    name: "Familiar",
    size: 40,
    mix: { favorites: 9, discover: 1 },
  });

  await startFlow(flow.id);

  const jobs = downloadTracker.getByPlaylistType(flow.id);
  const linked = jobs.filter((job) => byPath.has(job.finalPath ?? ""));
  const libraryJobNow = downloadTracker.getJob(libraryJob);
  assert.deepEqual(
    {
      newAt: jobs.flatMap((job, index) => (linked.includes(job) ? [] : [index + 1])),
      statuses: [...new Set(jobs.map((job) => `${job.status} ${linked.includes(job)}`))].sort(),
      linkedPaths: new Set(linked.map((job) => job.finalPath)).size,
      history: historyOf(flow.id),
      keptTier: linked.find((job) => job.finalPath === kept.path)?.qualityTier,
      backoff: [libraryJobNow?.qualityUpgradeCheckedAt, libraryJobNow?.qualityUpgradeMisses],
    },
    {
      newAt: [6, 16, 26, 36],
      statuses: ["done true", "pending false"],
      linkedPaths: 36,
      history: "4 tracks queued for download",
      keptTier: "flac-standard",
      backoff: [NOW - DAY, 2],
    },
  );
  const response = await requestPlaylists(`/jobs/${flow.id}`);
  const rows = (await response.json()) as {
    id: string;
    libraryTrackId?: number;
    libraryAlbumId?: number;
  }[];
  const fields = (job: (typeof linked)[number]) => {
    const { libraryTrackId, libraryAlbumId } = rows.find((row) => row.id === job.id) ?? {};
    const { albumMbid, releaseMbid, trackMbid, artistMbid, trackNumber, reason } = job;
    return {
      albumMbid,
      releaseMbid,
      trackMbid,
      artistMbid,
      trackNumber,
      reason,
      libraryTrackId,
      libraryAlbumId,
    };
  };
  assert.deepEqual(
    linked.map(fields),
    linked.map((job) => {
      const song = byPath.get(job.finalPath ?? "")!;
      return {
        ...song.ids,
        trackNumber: song.track,
        reason: song.plays ? PLAYED : FAVORITE,
        libraryTrackId: song.trackId,
        libraryAlbumId: song.albumId,
      };
    }),
  );

  db.prepare("UPDATE library_media_files SET available = 0 WHERE path = ?").run(gone.path);
  const link = (song: Song & { path: string }) => ({
    artistName: song.artist,
    trackName: song.title,
    libraryFile: { path: song.path, readOnly: false },
  });
  assert.ok("seedFlowRun" in downloadWorker);
  const reseeded = await downloadWorker.seedFlowRun(flow.id, flow, {
    plan: { primaryTracks: [link(gone), link(kept)] },
  });
  assert.deepEqual(
    reseeded.jobIds.map((id) => downloadTracker.getJob(id)?.finalPath),
    [kept.path],
  );
});

test("Library files survive refresh, Show in Library, a Library delete, Save as playlist and deleting the flow", async () => {
  const songs = await scanSongs([
    { artist: "Keeper", title: "Owned One", stars: [owner] },
    { artist: "Keeper Two", title: "Owned Two", stars: [owner] },
    { artist: "Shelf", title: "Shelved", source: "readonly", stars: [owner] },
  ]);
  const [deleted, ...survivors] = songs;
  assert.ok(deleted);
  const indexRows = (paths: string[]) =>
    db
      .prepare(
        `SELECT path, source, available, track_id FROM library_media_files
         WHERE path IN (SELECT value FROM json_each(?)) ORDER BY path, source`,
      )
      .all(JSON.stringify(paths));
  const bytes = await Promise.all(songs.map((song) => readFile(song.path)));
  const indexed = songs.map((song) => indexRows([song.path]));
  const flow = flowPlaylistConfig.createFlow({ name: "Keepers", size: 3, mix: { favorites: 1 } });
  const flowDir = path.join(resolveDownloadRoot(), "_flows", flow.id);
  const intact = async (step: string) => {
    for (const [index, song] of songs.entries()) {
      if (step !== "refresh" && step !== "show in library" && song === deleted) continue;
      assert.deepEqual(await readFile(song.path), bytes[index], step);
      assert.deepEqual(indexRows([song.path]), indexed[index], step);
    }
    assert.deepEqual(downloadTracker.getByStatus("pending"), [], step);
  };
  const flowLinks = () =>
    downloadTracker
      .getByPlaylistType(flow.id)
      .map((job) => `${job.status} ${job.finalPath}`)
      .sort();

  const first = await startFlow(flow.id);
  assert.deepEqual(
    [flowLinks(), first.empty, historyOf(flow.id)],
    [songs.map((song) => `done ${song.path}`).sort(), false, "3 tracks found"],
  );
  await mkdir(flowDir, { recursive: true });
  await writeFile(path.join(flowDir, "stale.flac"), "stale");
  await startFlow(flow.id);
  await intact("refresh");
  assert.deepEqual(await filesIn(flowDir), []);

  flowPlaylistConfig.updateFlow(flow.id, { showInLibrary: true });
  await scanConfiguredLibrary({ musicRoot: resolveDownloadRoot(), includeReadOnly: true });
  await intact("show in library");

  assert.deepEqual(await libraryManager.deleteTrack(String(deleted.trackId)), { success: true });
  assert.deepEqual(flowLinks(), survivors.map((song) => `done ${song.path}`).sort());
  await intact("library delete");

  const saved = await requestPlaylists(`/flows/${flow.id}/static-playlist`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Kept" }),
  });
  assert.equal(saved.status, 200);
  await intact("save as playlist");

  await processPlaylistOperation({ kind: "delete-flow", flowId: flow.id });
  await intact("delete flow");
  assert.deepEqual(await filesIn(flowDir), []);
});

test("the Library share leans to the artists someone plays and skips songs they just heard", async () => {
  const random = vi.spyOn(Math, "random").mockImplementation(seeded(3));
  const topTracks = vi
    .spyOn(flowTrackSource, "_getArtistTopTrackList")
    .mockImplementation(async () =>
      ["Heard", "Next"].map((name) => ({
        name,
        albumName: `${name} LP`,
        mbid: null,
        durationMs: null,
        popularity: 0,
      })),
    );
  try {
    for (let index = 0; index < 60; index += 1) {
      const played = index < 10;
      addSong({
        artist: `${played ? "Played" : "Shelved"} ${index}`,
        title: "Owned",
        plays: played ? 20 : 0,
        playedAt: NOW - DAY,
      });
      if (played) {
        db.prepare(`INSERT INTO play_events
          (user_id, track_id, title, artist, played_at, source, created_at)
          VALUES (?, 'elsewhere', 'Heard', ?, ?, 'test', 0)`).run(
          owner,
          `Played ${index}`,
          NOW - DAY,
        );
      }
    }
    flowTrackSource.libraryArtistKeysCache = null;

    const { primaryTracks } = await flowTrackSource.buildFlowRunPlan({
      ownerUserId: owner,
      size: 10,
      mix: { mix: 100 },
    });

    const played = primaryTracks.filter((track) => track.artistName.startsWith("Played"));
    assert.equal(primaryTracks.length, 10);
    assert.ok(played.length >= 8, String(primaryTracks.map((track) => track.artistName)));
    assert.deepEqual(new Set(played.map((track) => track.trackName)), new Set(["Next"]));
  } finally {
    random.mockRestore();
    topTracks.mockRestore();
    flowTrackSource.libraryArtistKeysCache = null;
  }
});
