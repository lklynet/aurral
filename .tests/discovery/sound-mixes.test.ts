import assert from "node:assert/strict";
import { afterAll, beforeEach, test } from "vite-plus/test";
import { packBeats } from "../../backend/services/smartShuffle/fingerprint.ts";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [
  state,
  { db },
  store,
  { indexBatch },
  { getUserMixes, getUserMix, clearUserMixes },
  { getAurralPlaylist, importAurralPlaylist },
  { blockTag },
  { addDiscoveryFeedback },
  { pendingGroups },
] = await setupIsolatedBackend(
  "sound-mixes",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/smartShuffle/worker.ts"),
  () => import("../../backend/services/discovery/mixes.ts"),
  () => import("../../backend/services/discovery/aurralPlaylists.ts"),
  () => import("../../backend/services/discovery/blockedTags.ts"),
  () => import("../../backend/services/discovery/feedback.ts"),
  () => import("../../backend/services/soundGroups/store.ts"),
);
afterAll(() => cleanupIsolatedState(state));
beforeEach(() => {
  resetDatabase(db);
  clearUserMixes();
  db.exec("INSERT INTO users(id,username,password_hash) VALUES (1,'a',''),(2,'b','')");
});

function addSongs(prefix: string, count: number, bpm: number, genre: string) {
  const beats = packBeats(
    Array.from({ length: 64 }, (_, i) => ({
      time: (i * 60) / bpm,
      level: -6,
      band: Array.from({ length: 13 }, (_, j) => (prefix === "A" ? j : 12 - j) * 2 - 32),
      tone: Array.from({ length: 12 }, (_, j) => Number(j === 4)),
      pulse: [1, 0, 0, 0],
      contour: [-6, -9, -8, -9],
    })),
  );
  assert.ok(beats);
  const update = db.prepare(
    "UPDATE shuffle_songs SET bpm=?,beats=? WHERE file_id IN (SELECT id FROM library_media_files WHERE track_id=?)",
  );
  return Array.from({ length: count }, (_, index) => {
    const name = prefix + index;
    const artist = store.upsertLibraryArtist({ identityKey: name, name });
    const album = store.upsertLibraryAlbum({
      identityKey: name,
      artistId: artist.id,
      title: name,
      releaseDate: "2024-01-01",
    });
    const track = store.upsertLibraryTrack({
      identityKey: name,
      title: name,
      artistName: name,
      metadata: { genres: [genre] },
    });
    store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
    store.upsertLibraryMediaFile({
      trackId: track.id,
      albumId: album.id,
      source: "readonly",
      path: `/music/${name}.flac`,
      durationMs: 200000,
    });
    update.run(beats.bpm, beats.data, track.id);
    return track.id;
  });
}

const refresh = () => indexBatch(32, new AbortController().signal, () => 1);
const soundMixes = async (id = 1, now?: number) =>
  (await getUserMixes(id, now)).filter((m) => m.id.startsWith("sound-"));

test("completed analysis builds named, playable mixes without listening history or shuffle links", async () => {
  const metal = addSongs("A", 11, 102, "metal");
  const indie = addSongs("B", 10, 136, "indie rock");
  assert.deepEqual(await soundMixes(), []);
  await refresh();
  const mixes = await soundMixes();
  assert.equal(mixes.length, 2);
  const mix = mixes.find((m) => m.name === "Modern Metal");
  assert.ok(mix);
  assert.deepEqual(new Set(mix.trackIds), new Set(metal));
  assert.deepEqual(new Set(mixes.find((m) => m !== mix)?.trackIds), new Set(indie));
  const playlist = await getAurralPlaylist("mix", 1, mix.id);
  assert.deepEqual(
    playlist.tracks.map((t) => t.owned?.libraryTrackId),
    mix.trackIds,
  );
  const saved = await importAurralPlaylist("mix", 1, mix.id);
  assert.ok(saved.tracks.every((t) => "path" in t && t.path?.endsWith(".flac")));
  assert.equal(pendingGroups(false), undefined);
  addDiscoveryFeedback(1, { action: "block_artist", artistName: "A0" });
  assert.equal((await getUserMix(1, mix.id))?.trackIds.length, 10);
  blockTag(1, "Metal");
  assert.equal(await getUserMix(1, mix.id), null);
  assert.equal((await soundMixes()).length, 1);
  assert.deepEqual((await getUserMix(2, mix.id))?.trackIds, mix.trackIds);
});

test("a changed group keeps its ID and title, but an unrelated one cannot take over a saved mix", async () => {
  const ids = addSongs("A", 11, 105, "metal");
  await refresh();
  const [first] = await soundMixes();
  assert.ok(first);
  const remove = db.prepare("UPDATE library_media_files SET available=0 WHERE track_id=?");
  remove.run(ids[0]);
  assert.equal((await getUserMix(1, first.id))?.trackIds.length, 10);
  await refresh();
  const [next] = await soundMixes();
  assert.equal(next?.id, first.id);
  assert.equal(next?.name, first.name);
  for (const id of ids) remove.run(id);
  addSongs("B", 10, 160, "punk");
  await refresh();
  assert.equal(await getUserMix(1, first.id), null);
  assert.equal((await soundMixes()).length, 1);
});

test("small groups stay hidden even with enough files to fill a mix", async () => {
  addSongs("A", 9, 90, "rock");
  addSongs("B", 9, 130, "rock");
  await refresh();
  assert.deepEqual(await soundMixes(), []);
});

test("weekly picks rotate without changing what a saved mix points to", async () => {
  const songs = addSongs("A", 120, 130, "rock");
  await refresh();
  db.exec("DELETE FROM sound_groups");
  const insert = db.prepare("INSERT INTO sound_groups (id, members) VALUES (?, ?)");
  for (let i = 0; i < songs.length; i += 10)
    insert.run(`sound-${i}`, JSON.stringify(songs.slice(i, i + 10)));
  const week = 7 * 86400000;
  const first = await soundMixes(1, week);
  assert.equal(first.length, 6);
  assert.deepEqual(await soundMixes(1, week + 1000), first);
  const next = await soundMixes(1, 2 * week);
  assert.equal(new Set([...first, ...next].map((mix) => mix.id)).size, 12);
  const [saved] = first;
  assert.ok(saved);
  assert.deepEqual(await getUserMix(1, saved.id, 2 * week), saved);
});
