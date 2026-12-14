import { requireFixture } from "../playlists/fixtures.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { testUser } from "../helpers/userFixtures.ts";
import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { db } from "../../backend/config/db-sqlite.ts";
import { api } from "../../backend/routes/api.ts";
import {
  linkLibraryAlbumTrack,
  upsertLibraryAlbum,
  upsertLibraryArtist,
  upsertLibraryMediaFile,
  upsertLibraryTrack,
} from "../../backend/services/libraryMediaStore.ts";
import { starMany, unstarMany } from "../../backend/services/subsonicLibraryService.ts";

test("library track reads remove nested filesystem paths", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-canonical-route-"));
  const filePath = path.join(root, "Route Artist", "Route Album", "01 Route Track.flac");
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, "fixture");

  try {
    const artistMbid = "71111111-1111-4111-8111-111111111111";
    const releaseGroupMbid = "72222222-2222-4222-8222-222222222222";
    const recordingMbid = "73333333-3333-4333-8333-333333333333";
    const seededArtist = upsertLibraryArtist({
      identityKey: `mbid:${artistMbid}`,
      mbid: artistMbid,
      name: "Route Artist",
    });
    const seededAlbum = upsertLibraryAlbum({
      identityKey: `release-group:${releaseGroupMbid}`,
      mbid: releaseGroupMbid,
      releaseGroupMbid,
      artistId: seededArtist.id,
      title: "Route Album",
      albumArtist: "Route Artist",
    });
    const seededTrack = upsertLibraryTrack({
      identityKey: `recording:${recordingMbid}`,
      mbid: recordingMbid,
      title: "Route Track",
      artistName: "Route Artist",
    });
    linkLibraryAlbumTrack({ albumId: seededAlbum.id, trackId: seededTrack.id, trackNumber: 1 });
    upsertLibraryMediaFile({
      trackId: seededTrack.id,
      albumId: seededAlbum.id,
      source: "lidarr",
      path: filePath,
      format: "flac",
      size: 7,
      quality: {
        audioFormat: "FLAC",
        rootFolderPath: root,
        nested: { filePath },
      },
    });

    const asUser = signedInAs(testUser(1)).route("/", api);
    const asAdmin = signedInAs(testUser(1, { role: "admin" })).route("/", api);

    const deleted = await asUser.request("/library/tracks/703", { method: "DELETE" });
    assert.equal(deleted.status, 403);
    assert.equal((await deleted.json()).message, "Permission required: deleteTrack or deleteAlbum");

    let body: {
      id: string;
      title: string;
      quality: unknown;
      streamPath: string;
      streamFormat: string;
    }[] = await (
      await asUser.request(
        `/library/tracks?${new URLSearchParams({ albumId: String(seededAlbum.id) })}`,
      )
    ).json();

    assert.equal(body.length, 1);
    assert.equal("path" in requireFixture(body[0]), false);
    assert.equal(JSON.stringify(body).includes(root), false);
    assert.equal(body[0]?.quality, "FLAC");
    assert.match(body[0].streamPath, /\/library\/file-stream\/\d+\/\d+$/);
    assert.equal(body[0]?.streamFormat, "flac");

    const filesPath = `/library/tracks/${body[0].id}/files`;
    const userFiles = await asUser.request(filesPath);
    assert.equal(userFiles.status, 403);
    assert.equal((await userFiles.text()).includes(filePath), false);
    const adminFiles = await asAdmin.request(filesPath);
    assert.equal(adminFiles.status, 200);
    assert.deepEqual(await adminFiles.json(), { paths: [filePath] });
    assert.equal((await asAdmin.request("/library/tracks/999999999/files")).status, 404);

    const artist = db
      .prepare<unknown[], { id: number; identityKey: string; mbid: string | null }>(
        "SELECT id, identity_key AS identityKey, mbid FROM library_artists WHERE mbid = ?",
      )
      .get("71111111-1111-4111-8111-111111111111");
    for (const artistId of [
      requireFixture(artist).id,
      requireFixture(artist).identityKey,
      requireFixture(artist).mbid,
    ]) {
      body = await (
        await asUser.request(
          `/library/albums?${new URLSearchParams({ artistId: String(artistId) })}`,
        )
      ).json();
      assert.ok(Array.isArray(body), JSON.stringify(body));
      assert.deepEqual(
        body.map((album) => album.title),
        ["Route Album"],
      );
    }
  } finally {
    const track = db
      .prepare<unknown[], { trackId: number }>(
        "SELECT track_id AS trackId FROM library_media_files WHERE source = ? AND path = ?",
      )
      .get("lidarr", filePath);
    db.prepare("DELETE FROM library_media_files WHERE source = ? AND path = ?").run(
      "lidarr",
      filePath,
    );
    if (track) {
      const link = db
        .prepare<unknown[], { albumId: number; artistId: number }>(
          `SELECT album_track.album_id AS albumId, album.artist_id AS artistId
         FROM library_album_tracks AS album_track
         JOIN library_albums AS album ON album.id = album_track.album_id
         WHERE album_track.track_id = ?`,
        )
        .get(track.trackId);
      db.prepare("DELETE FROM library_album_tracks WHERE track_id = ?").run(track.trackId);
      db.prepare("DELETE FROM library_tracks WHERE id = ?").run(track.trackId);
      if (link) {
        db.prepare("DELETE FROM library_albums WHERE id = ?").run(link.albumId);
        db.prepare("DELETE FROM library_artists WHERE id = ?").run(link.artistId);
      }
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("library track queue shuffles across the entire library, excludes seen tracks, and respects filters", async () => {
  const artistIds: number[] = [];
  const albumIds: number[] = [];
  const trackIds: number[] = [];
  const favoriteKeys: string[] = [];
  const prefix = `queue-test-${Date.now()}`;
  const insertedUser = db
    .prepare("INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)")
    .run(`${prefix}-user`, "hash", "user");
  const user = testUser(Number(insertedUser.lastInsertRowid), { username: `${prefix}-user` });

  try {
    const jazzArtist = upsertLibraryArtist({
      identityKey: `${prefix}:artist:jazz`,
      name: "Queue Jazz Artist",
      metadata: { genres: ["QueueJazz"] },
    });
    const rockArtist = upsertLibraryArtist({
      identityKey: `${prefix}:artist:rock`,
      name: "Queue Rock Artist",
      metadata: { genres: ["QueueRock"] },
    });
    artistIds.push(jazzArtist.id, rockArtist.id);

    const jazzAlbum = upsertLibraryAlbum({
      identityKey: `${prefix}:album:jazz`,
      artistId: jazzArtist.id,
      title: "Queue Jazz Album",
      albumArtist: jazzArtist.name,
      metadata: { genres: ["QueueJazz"] },
    });
    const rockAlbum = upsertLibraryAlbum({
      identityKey: `${prefix}:album:rock`,
      artistId: rockArtist.id,
      title: "Queue Rock Album",
      albumArtist: rockArtist.name,
      metadata: { genres: ["QueueRock"] },
    });
    albumIds.push(jazzAlbum.id, rockAlbum.id);

    const jazzTrackIds: number[] = [];
    const rockTrackIds: number[] = [];
    for (let index = 1; index <= 125; index += 1) {
      const isJazz = index <= 25;
      const artist = isJazz ? jazzArtist : rockArtist;
      const album = isJazz ? jazzAlbum : rockAlbum;
      const identityKey = `${prefix}:track:${String(index).padStart(3, "0")}`;
      const seededTrack = upsertLibraryTrack({
        identityKey,
        title: `Queue Song ${String(index).padStart(3, "0")}`,
        artistName: artist.name,
      });
      trackIds.push(seededTrack.id);
      if (isJazz) jazzTrackIds.push(seededTrack.id);
      else rockTrackIds.push(seededTrack.id);
      linkLibraryAlbumTrack({ albumId: album.id, trackId: seededTrack.id, trackNumber: index });
      upsertLibraryMediaFile({
        trackId: seededTrack.id,
        albumId: album.id,
        source: "local",
        path: `/music/${prefix}/${index}.flac`,
        format: "flac",
        size: 1000,
        available: true,
      });
      if (index <= 10) favoriteKeys.push(`song:${identityKey}`);
    }

    const unavailableTrack = upsertLibraryTrack({
      identityKey: `${prefix}:track:unavailable`,
      title: "Queue Unavailable Song",
      artistName: rockArtist.name,
    });
    trackIds.push(unavailableTrack.id);
    linkLibraryAlbumTrack({
      albumId: rockAlbum.id,
      trackId: unavailableTrack.id,
      trackNumber: 999,
    });
    upsertLibraryMediaFile({
      trackId: unavailableTrack.id,
      albumId: rockAlbum.id,
      source: "local",
      path: `/music/${prefix}/missing.flac`,
      format: "flac",
      size: 1000,
      available: false,
    });

    await starMany(user, favoriteKeys, { skipLibraryValidation: true });

    const unauth = await api.request("/library/tracks/queue", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ shuffle: true }),
    });
    assert.equal(unauth.status, 401);

    const asUser = signedInAs(user).route("/", api);
    const postQueue = async (payload: Record<string, unknown>) => {
      const response = await asUser.request("/library/tracks/queue", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      assert.equal(response.status, 200);
      return (await response.json()) as {
        tracks: { libraryTrackId: number; title: string; streamPath: string }[];
        hasMore: boolean;
      };
    };

    const seen = new Set<number>();
    let hasMore = true;
    let batches = 0;
    while (hasMore && batches < 10) {
      const result = await postQueue({
        query: "Queue Song",
        shuffle: true,
        limit: 40,
        exclude: [...seen],
      });
      batches += 1;
      for (const track of result.tracks) {
        assert.equal(seen.has(track.libraryTrackId), false);
        assert.notEqual(track.libraryTrackId, unavailableTrack.id);
        assert.match(track.streamPath, /^\/library\/stream\/\d+\/\d+$/);
        seen.add(track.libraryTrackId);
      }
      hasMore = result.hasMore;
    }
    assert.equal(seen.size, 125);
    assert.equal(hasMore, false);

    const unfiltered = await postQueue({ shuffle: true, limit: 50 });
    assert.equal(unfiltered.tracks.length, 50);
    assert.equal(
      unfiltered.tracks.every((track) => track.libraryTrackId !== unavailableTrack.id),
      true,
    );

    const albumSearch = await postQueue({ kind: "albums", query: "Queue Song", shuffle: true });
    assert.deepEqual(albumSearch.tracks, []);
    const albumMatches = await postQueue({
      kind: "albums",
      query: "Queue Jazz Album",
      shuffle: true,
      exclude: jazzTrackIds.slice(1),
    });
    assert.deepEqual(
      albumMatches.tracks.map((track) => track.libraryTrackId),
      [jazzTrackIds[0]],
    );
    const albumQueue = await postQueue({
      kind: "albums",
      sort: "name",
      direction: "desc",
      offset: 99,
      limit: 2,
    });
    assert.deepEqual(
      albumQueue.tracks.map((track) => track.libraryTrackId),
      [rockTrackIds.at(-1), jazzTrackIds[0]],
    );
    assert.equal(albumQueue.hasMore, true);

    const genreResult = await postQueue({ genre: "QueueJazz", shuffle: true, limit: 50 });
    assert.equal(genreResult.tracks.length, 25);
    assert.equal(genreResult.hasMore, false);
    assert.deepEqual(
      genreResult.tracks.map((track) => track.libraryTrackId).sort((a, b) => a - b),
      [...jazzTrackIds].sort((a, b) => a - b),
    );

    const favResult = await postQueue({ favorite: true, shuffle: true, limit: 50 });
    assert.equal(favResult.tracks.length, 10);
    assert.equal(favResult.hasMore, false);

    const playedUnplayed = await postQueue({ sort: "plays", shuffle: true, limit: 50 });
    assert.equal(playedUnplayed.tracks.length, 0);
    assert.equal(playedUnplayed.hasMore, false);

    const sequential = await postQueue({
      query: "Queue Song",
      sort: "name",
      direction: "asc",
      shuffle: false,
      offset: 100,
      limit: 50,
    });
    assert.equal(sequential.tracks.length, 25);
    assert.equal(sequential.hasMore, false);
    assert.equal(sequential.tracks[0]?.title, "Queue Song 101");
    assert.equal(sequential.tracks.at(-1)?.title, "Queue Song 125");
  } finally {
    if (favoriteKeys.length > 0) unstarMany(user, favoriteKeys);
    if (trackIds.length > 0) {
      const placeholders = trackIds.map(() => "?").join(",");
      db.prepare(`DELETE FROM library_media_files WHERE track_id IN (${placeholders})`).run(
        ...trackIds,
      );
      db.prepare(`DELETE FROM library_album_tracks WHERE track_id IN (${placeholders})`).run(
        ...trackIds,
      );
      db.prepare(`DELETE FROM library_tracks WHERE id IN (${placeholders})`).run(...trackIds);
    }
    if (albumIds.length > 0) {
      db.prepare(
        `DELETE FROM library_albums WHERE id IN (${albumIds.map(() => "?").join(",")})`,
      ).run(...albumIds);
    }
    if (artistIds.length > 0) {
      db.prepare(
        `DELETE FROM library_artists WHERE id IN (${artistIds.map(() => "?").join(",")})`,
      ).run(...artistIds);
    }
    db.prepare("DELETE FROM users WHERE id = ?").run(user.id);
  }
});

test("GET /api/library/home returns ordered rails, deduplicated albums, recent tracks, and strips paths", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aurral-library-home-route-"));
  const user = { id: 98_201, username: "home-route-user", role: "user" as const };
  const artistIds: number[] = [];
  const albumIds: number[] = [];
  const trackIds: number[] = [];

  try {
    db.prepare(
      "INSERT OR REPLACE INTO users (id, username, password_hash, role, permissions) VALUES (?, ?, 'hash', 'user', '{}')",
    ).run(user.id, user.username);

    const artist = upsertLibraryArtist({
      identityKey: "home-route:artist",
      mbid: "81111111-1111-4111-8111-111111111111",
      name: "Home Route Artist",
    });
    artistIds.push(artist.id);

    const specs = [
      {
        slug: "older",
        title: "Older Release",
        releaseDate: "2020-01-10",
        createdAt: "2025-01-01T00:00:00.000Z",
        plays: 3,
        playedAt: Date.parse("2026-01-01T00:00:00.000Z"),
      },
      {
        slug: "newer",
        title: "Newer Release",
        releaseDate: "2024-06-15",
        createdAt: "2026-06-01T00:00:00.000Z",
        plays: 1,
        playedAt: Date.parse("2026-06-02T00:00:00.000Z"),
      },
      {
        slug: "undated",
        title: "Undated Release",
        releaseDate: null,
        createdAt: "2025-06-01T00:00:00.000Z",
        plays: 0,
        playedAt: null,
      },
    ];

    const bySlug = new Map<string, number>();
    for (const [index, spec] of specs.entries()) {
      const album = upsertLibraryAlbum({
        identityKey: `home-route:album:${spec.slug}`,
        artistId: artist.id,
        title: spec.title,
        albumArtist: artist.name,
        releaseDate: spec.releaseDate,
        metadata: { genres: ["HomeJazz"] },
      });
      albumIds.push(album.id);
      bySlug.set(spec.slug, album.id);

      const track = upsertLibraryTrack({
        identityKey: `home-route:track:${spec.slug}`,
        title: `Home Track ${spec.slug}`,
        artistName: artist.name,
      });
      trackIds.push(track.id);
      linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: index + 1 });

      const filePath = path.join(root, `${spec.slug}.flac`);
      await writeFile(filePath, "fixture");
      const media = upsertLibraryMediaFile({
        trackId: track.id,
        albumId: album.id,
        source: "aurral",
        path: filePath,
        format: "flac",
        size: 7,
      });
      db.prepare("UPDATE library_media_files SET created_at = ? WHERE id = ?").run(
        spec.createdAt,
        requireFixture(media).id,
      );

      if (spec.plays > 0 && spec.playedAt !== null) {
        db.prepare(
          "INSERT OR REPLACE INTO play_album_stats (user_id, album_key, play_count, last_played_at) VALUES (?, ?, ?, ?)",
        ).run(user.id, `home-route:album:${spec.slug}`, spec.plays, spec.playedAt);
      }
    }

    const asUser = signedInAs(testUser(user.id, { username: user.username })).route("/", api);
    const res = await asUser.request("/library/home?source=local");
    assert.equal(res.status, 200);
    const payload = (await res.json()) as {
      hasItems: boolean;
      total: number;
      trackTotal: number;
      rails: Record<"plays" | "random" | "newest" | "played" | "released", number[]>;
      albums: { id: number; title: string; availableTracks?: number }[];
      artists: { id: number; name: string }[];
      genres: { name: string; albums: number }[];
    };

    assert.equal(payload.hasItems, true);
    assert.equal(JSON.stringify(payload).includes(root), false);

    const albumIdSet = new Set(payload.albums.map((album) => album.id));
    assert.equal(albumIdSet.size, payload.albums.length);
    for (const ids of Object.values(payload.rails)) {
      for (const id of ids) assert.equal(albumIdSet.has(id), true);
    }

    const olderId = requireFixture(bySlug.get("older"));
    const newerId = requireFixture(bySlug.get("newer"));
    const undatedId = requireFixture(bySlug.get("undated"));

    assert.deepEqual(
      payload.rails.plays.filter((id) => albumIds.includes(id)),
      [olderId, newerId],
    );
    assert.deepEqual(
      payload.rails.played.filter((id) => albumIds.includes(id)),
      [newerId, olderId],
    );
    assert.deepEqual(
      payload.rails.released.filter((id) => albumIds.includes(id)),
      [newerId, olderId, undatedId],
    );
    assert.deepEqual(
      payload.rails.newest.filter((id) => albumIds.includes(id)),
      [newerId, undatedId, olderId],
    );
    assert.equal(
      payload.genres.some((genre) => genre.name === "HomeJazz"),
      true,
    );
    assert.equal(
      payload.artists.some((entry) => entry.name === "Home Route Artist"),
      true,
    );
    assert.ok(payload.albums.length >= 3);
    assert.ok(payload.total >= 6);
    assert.ok(payload.trackTotal >= 3);
    const overview = await asUser.request("/library/home?source=local&compact=true");
    const compact = (await overview.json()) as typeof payload;
    assert.ok(compact.rails.random.length > 0);
    for (const sort of ["played", "newest", "plays", "released"] as const) {
      assert.deepEqual(compact.rails[sort], payload.rails[sort]);
    }
    assert.deepEqual(compact.genres, []);
    assert.equal(compact.trackTotal, payload.trackTotal);
    assert.deepEqual(
      new Set(compact.albums.map((album) => album.id)),
      new Set(Object.values(compact.rails).flat()),
    );
  } finally {
    db.prepare("DELETE FROM play_album_stats WHERE user_id = ?").run(user.id);
    if (trackIds.length > 0) {
      const placeholders = trackIds.map(() => "?").join(",");
      db.prepare(`DELETE FROM library_media_files WHERE track_id IN (${placeholders})`).run(
        ...trackIds,
      );
      db.prepare(`DELETE FROM library_album_tracks WHERE track_id IN (${placeholders})`).run(
        ...trackIds,
      );
      db.prepare(`DELETE FROM library_tracks WHERE id IN (${placeholders})`).run(...trackIds);
    }
    if (albumIds.length > 0) {
      db.prepare(
        `DELETE FROM library_albums WHERE id IN (${albumIds.map(() => "?").join(",")})`,
      ).run(...albumIds);
    }
    if (artistIds.length > 0) {
      db.prepare(
        `DELETE FROM library_artists WHERE id IN (${artistIds.map(() => "?").join(",")})`,
      ).run(...artistIds);
    }
    db.prepare("DELETE FROM users WHERE id = ?").run(user.id);
    await rm(root, { recursive: true, force: true });
  }
});
