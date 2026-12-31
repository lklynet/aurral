import assert from "node:assert/strict";
import dns from "node:dns/promises";
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, it, vi } from "vite-plus/test";
import {
  generateEd25519KeyPair,
  signConnectToken,
  type FriendLibraryTokenPayload,
} from "../../lib/connectTokens.ts";
import {
  applyIsolatedBackendEnv,
  cleanupIsolatedState,
  createIsolatedStateDir,
} from "../helpers/backendTestHarness.ts";

let statePaths: Awaited<ReturnType<typeof createIsolatedStateDir>>;

beforeAll(async () => {
  statePaths = await createIsolatedStateDir("aurral-friend-libraries-");
  applyIsolatedBackendEnv(statePaths);
});

afterAll(async () => {
  await cleanupIsolatedState(statePaths);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("friend libraries", () => {
  beforeEach(async () => {
    const { db } = await import("../../backend/config/db-sqlite.ts");
    db.exec(`
      DELETE FROM friend_library_downloads;
      DELETE FROM friend_library_grants;
      DELETE FROM connected_friend_libraries;
      DELETE FROM library_media_files;
      DELETE FROM library_album_tracks;
      DELETE FROM library_tracks;
      DELETE FROM library_albums;
      DELETE FROM library_artists;
      DELETE FROM hub_links;
    `);
    const { clearPeerTokenCache } =
      await import("../../backend/services/friendLibraries/peerClient.ts");
    const { resetConnectAuthCache } = await import("../../backend/services/connect/connectAuth.ts");
    clearPeerTokenCache();
    resetConnectAuthCache();
  });

  it("exports only local aurral and readonly files and never re-exports friend tracks", async () => {
    const {
      linkLibraryAlbumTrack,
      upsertLibraryAlbum,
      upsertLibraryArtist,
      upsertLibraryMediaFile,
      upsertLibraryTrack,
    } = await import("../../backend/services/libraryMediaStore.ts");
    const { upsertConnectedFriendLibrary, buildFriendMediaPath } =
      await import("../../backend/services/friendLibraries/friendLibraryStore.ts");
    const { buildPeerLibraryManifest, resolvePeerStreamFile } =
      await import("../../backend/services/friendLibraries/peerExport.ts");

    const artist = upsertLibraryArtist({
      identityKey: "mbid:artist-1",
      mbid: "artist-1",
      name: "Radiohead",
    });
    const album = upsertLibraryAlbum({
      identityKey: "mbid:album-1",
      mbid: "album-1",
      artistId: artist.id,
      title: "In Rainbows",
    });
    const localTrack = upsertLibraryTrack({
      identityKey: "mbid:track-local",
      mbid: "track-local",
      title: "15 Step",
      artistName: "Radiohead",
    });
    const friendTrack = upsertLibraryTrack({
      identityKey: "mbid:track-friend",
      mbid: "track-friend",
      title: "Bodysnatchers",
      artistName: "Radiohead",
    });
    linkLibraryAlbumTrack({
      albumId: album.id,
      trackId: localTrack.id,
      discNumber: 1,
      trackNumber: 1,
    });
    linkLibraryAlbumTrack({
      albumId: album.id,
      trackId: friendTrack.id,
      discNumber: 1,
      trackNumber: 2,
    });

    const localPath = path.join(statePaths.dataDir, "15 Step.flac");
    fs.writeFileSync(localPath, "fake-audio");
    upsertLibraryMediaFile({
      trackId: localTrack.id,
      albumId: album.id,
      source: "aurral",
      path: localPath,
      format: "flac",
      size: 1024,
      durationMs: 237_000,
    });

    upsertConnectedFriendLibrary({
      id: "grant-other",
      handle: "maya",
      instanceId: "inst-maya",
    });
    upsertLibraryMediaFile({
      trackId: friendTrack.id,
      albumId: album.id,
      source: "friend",
      path: buildFriendMediaPath("grant-other", 10, 20),
      format: "flac",
      size: 2048,
      durationMs: 242_000,
      friendLibraryId: "grant-other",
    });

    const manifest = buildPeerLibraryManifest();
    assert.equal(manifest.tracks.length, 1);
    assert.equal(manifest.tracks[0]?.title, "15 Step");
    assert.ok(resolvePeerStreamFile(album.id, localTrack.id));
    assert.equal(resolvePeerStreamFile(album.id, friendTrack.id), null);
  });

  it("verifies Hub Ed25519 peer tokens against local grants and rejects revoked grants immediately", async () => {
    const keyPair = await generateEd25519KeyPair();
    const { getShareInstance, SHARE_ORIGIN } =
      await import("../../backend/services/shareLinks/store.ts");
    const { deleteLocalFriendGrant, upsertLocalFriendGrant } =
      await import("../../backend/services/friendLibraries/friendLibraryStore.ts");
    const { verifyPeerLibraryRequest } =
      await import("../../backend/services/friendLibraries/peerAuth.ts");

    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/connect/keys")) {
        return Response.json({ keys: [keyPair.publicJwk] });
      }
      return new Response(null, { status: 404 });
    });

    upsertLocalFriendGrant({
      grantId: "grant-1",
      accountId: "acct-devon",
      handle: "devon",
      accepted: false,
    });

    const now = Math.floor(Date.now() / 1000);
    const payload: FriendLibraryTokenPayload = {
      typ: "aurral-friend-library",
      iss: SHARE_ORIGIN.replace(/\/+$/, ""),
      aud: getShareInstance().id,
      sub: "acct-devon",
      grantId: "grant-1",
      iat: now,
      exp: now + 600,
    };
    const token = await signConnectToken(keyPair.privateJwk, payload);

    const verified = await verifyPeerLibraryRequest(`Bearer ${token}`);
    assert.deepEqual(verified, {
      grantId: "grant-1",
      accountId: "acct-devon",
      handle: "devon",
    });

    deleteLocalFriendGrant("grant-1");
    assert.equal(await verifyPeerLibraryRequest(`Bearer ${token}`), null);
  });

  it("syncs friend manifest, ranks local files above friend, filters by source, hides when offline, and excludes friend tracks from M3U and sizeOnDisk", async () => {
    const { db } = await import("../../backend/config/db-sqlite.ts");
    const { userOps } = await import("../../backend/db/helpers/index.ts");
    const { SHARE_ORIGIN } = await import("../../backend/services/shareLinks/store.ts");
    const {
      getFriendLibraryDownload,
      listLocalFriendGrants,
      upsertConnectedFriendLibrary,
      upsertLocalFriendGrant,
    } = await import("../../backend/services/friendLibraries/friendLibraryStore.ts");
    const { syncConnectedFriendLibrary } =
      await import("../../backend/services/friendLibraries/friendLibraryService.ts");
    const { buildPeerLibraryManifest } =
      await import("../../backend/services/friendLibraries/peerExport.ts");
    const { queueFriendCopy } =
      await import("../../backend/services/friendLibraries/friendCopy.ts");
    const { resolveFriendHubLink } =
      await import("../../backend/services/friendLibraries/peerClient.ts");
    const { forgetHubLink } = await import("../../backend/services/hubLink.ts");
    const { getLibraryPage } = await import("../../backend/services/libraryQueryService.ts");
    const { selectCanonicalFile } = await import("../../backend/services/canonicalFileSelector.ts");
    const { buildPlaylistFile } = await import("../../backend/services/playlists/playlistFiles.ts");
    const {
      buildFallbackIdentityKey,
      buildIdentityKey,
      linkLibraryAlbumTrack,
      upsertLibraryAlbum,
      upsertLibraryArtist,
      upsertLibraryMediaFile,
      upsertLibraryTrack,
    } = await import("../../backend/services/libraryMediaStore.ts");

    const admin = userOps.createUser("admin-friend-test", "password123", "admin");
    const secondAdmin = userOps.createUser("admin-friend-two", "password123", "admin");
    assert.ok(admin);
    assert.ok(secondAdmin);
    const linkedAt = Date.now() - 10_000;
    db.prepare(
      "INSERT INTO hub_links (user_id, origin, token, handle, account_id, linked_at, broken) VALUES (?, ?, ?, ?, ?, ?, 0)",
    ).run(admin.id, SHARE_ORIGIN, "a".repeat(43), "lee", "acct-lee", linkedAt);
    db.prepare(
      "INSERT INTO hub_links (user_id, origin, token, handle, account_id, linked_at, broken) VALUES (?, ?, ?, ?, ?, ?, 0)",
    ).run(secondAdmin.id, SHARE_ORIGIN, "b".repeat(43), "other", "acct-other", linkedAt + 5_000);
    assert.equal(resolveFriendHubLink()?.user_id, admin.id);

    const localArtist = upsertLibraryArtist({
      identityKey: buildIdentityKey("mbid", "artist-local"),
      mbid: "artist-local",
      name: "Radiohead",
    });
    const localAlbum = upsertLibraryAlbum({
      identityKey: buildIdentityKey("release-group", "rg-local"),
      mbid: "album-local",
      releaseGroupMbid: "rg-local",
      artistId: localArtist.id,
      title: "OK Computer",
    });
    const sharedTrack = upsertLibraryTrack({
      identityKey: buildIdentityKey("recording", "track-shared"),
      mbid: "track-shared",
      title: "Airbag",
      artistName: "Radiohead",
    });
    linkLibraryAlbumTrack({
      albumId: localAlbum.id,
      trackId: sharedTrack.id,
      discNumber: 1,
      trackNumber: 1,
    });
    upsertLibraryMediaFile({
      trackId: sharedTrack.id,
      albumId: localAlbum.id,
      source: "aurral",
      path: path.join(statePaths.dataDir, "Airbag.flac"),
      format: "flac",
      size: 5000,
      durationMs: 284_000,
    });
    const untaggedAlbum = upsertLibraryAlbum({
      identityKey: buildFallbackIdentityKey("album", localArtist.identity_key, "In Rainbows"),
      artistId: localArtist.id,
      title: "In Rainbows",
    });
    const untaggedTrack = upsertLibraryTrack({
      identityKey: buildFallbackIdentityKey("track", untaggedAlbum.identity_key, 1, 1, "15 Step"),
      title: "15 Step",
      artistName: "Radiohead",
    });
    linkLibraryAlbumTrack({
      albumId: untaggedAlbum.id,
      trackId: untaggedTrack.id,
      discNumber: 1,
      trackNumber: 1,
    });
    upsertLibraryMediaFile({
      trackId: untaggedTrack.id,
      albumId: untaggedAlbum.id,
      source: "aurral",
      path: path.join(statePaths.dataDir, "15 Step.flac"),
      format: "flac",
      size: 4000,
      durationMs: 237_000,
    });

    const manifestBeforeFriendSync = buildPeerLibraryManifest();
    assert.equal(buildPeerLibraryManifest(), manifestBeforeFriendSync);
    db.prepare(
      "INSERT INTO play_events (user_id, track_id, title, artist, album, duration_ms, played_at, source, created_at) VALUES (?, ?, 'Airbag', 'Radiohead', 'OK Computer', 284000, ?, 'aurral', ?)",
    ).run(admin.id, String(sharedTrack.id), Date.now(), Date.now());
    assert.equal(buildPeerLibraryManifest(), manifestBeforeFriendSync);
    const revisionBeforeFriendSync = manifestBeforeFriendSync.revision;

    upsertLocalFriendGrant({
      grantId: "outgoing-grant-1",
      accountId: "acct-maya",
      handle: "maya",
      accepted: true,
    });
    upsertConnectedFriendLibrary({
      id: "grant-maya",
      handle: "maya",
      instanceId: "inst-maya",
      tunnelUrl: "https://maya.trycloudflare.com",
    });

    let peerOnline = true;
    let remoteRevision = 42;
    let remoteNikesTitle = "Nikes";
    let unlinkDuringManifestFetch = false;
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/friend-libraries/grant-maya/token")) {
        return Response.json({
          grantId: "grant-maya",
          instanceId: "inst-maya",
          handle: "maya",
          tunnelUrl: "https://maya.trycloudflare.com",
          token: "peer-token",
          expiresAt: Date.now() + 600_000,
        });
      }
      if (url.startsWith("https://maya.trycloudflare.com/share/library/manifest")) {
        if (unlinkDuringManifestFetch) {
          unlinkDuringManifestFetch = false;
          forgetHubLink(admin.id);
        }
        if (!peerOnline) throw new Error("network down");
        if (url.includes(`since=${remoteRevision}`)) return new Response(null, { status: 304 });
        return Response.json({
          revision: remoteRevision,
          artists: [
            { id: 1, mbid: "artist-local", name: "Radiohead", sortName: "Radiohead" },
            { id: 2, mbid: "artist-frank", name: "Frank Ocean", sortName: "Ocean, Frank" },
          ],
          albums: [
            {
              id: 10,
              artistId: 1,
              mbid: "album-local",
              releaseGroupMbid: "rg-local",
              title: "OK Computer",
              albumArtist: "Radiohead",
              releaseDate: "1997-05-21",
            },
            {
              id: 11,
              artistId: 1,
              mbid: null,
              releaseGroupMbid: null,
              title: "In Rainbows",
              albumArtist: "Radiohead",
              releaseDate: "2007-10-10",
            },
            {
              id: 20,
              artistId: 2,
              mbid: "album-blonde",
              releaseGroupMbid: "rg-blonde",
              title: "Blonde",
              albumArtist: "Frank Ocean",
              releaseDate: "2016-08-20",
            },
          ],
          tracks: [
            {
              id: 100,
              albumId: 10,
              mbid: "track-shared",
              title: "Airbag",
              artistName: "Radiohead",
              artistTag: null,
              discNumber: 1,
              trackNumber: 1,
              format: "flac",
              size: 99999,
              durationMs: 284_000,
              mtimeMs: 1000,
            },
            {
              id: 101,
              albumId: 11,
              mbid: null,
              title: "15 Step",
              artistName: "Radiohead",
              artistTag: null,
              discNumber: 1,
              trackNumber: 1,
              format: "flac",
              size: 77777,
              durationMs: 237_000,
              mtimeMs: 1000,
            },
            {
              id: 200,
              albumId: 20,
              mbid: "track-nikes",
              title: remoteNikesTitle,
              artistName: "Frank Ocean",
              artistTag: null,
              discNumber: 1,
              trackNumber: 1,
              format: "flac",
              size: 88888,
              durationMs: 314_000,
              mtimeMs: 1000,
            },
          ],
        });
      }
      return new Response(null, { status: 404 });
    });

    const synced = await syncConnectedFriendLibrary("grant-maya", admin.id);
    assert.equal(synced.status, "online");
    assert.equal(buildPeerLibraryManifest().revision, revisionBeforeFriendSync);

    remoteRevision = 43;
    remoteNikesTitle = "Nikes (Remastered)";
    const renamed = await syncConnectedFriendLibrary("grant-maya", admin.id);
    assert.equal(renamed.status, "online");
    const updatedTracks = getLibraryPage({
      kind: "tracks",
      page: 1,
      pageSize: 20,
      availableOnly: true,
    });
    assert.ok(updatedTracks.tracks.some((track) => track.title === "Nikes (Remastered)"));

    const allAlbums = getLibraryPage({ kind: "albums", page: 1, pageSize: 20 });
    assert.equal(allAlbums.total, 3);

    const localOnly = getLibraryPage({ kind: "albums", page: 1, pageSize: 20, source: "local" });
    assert.equal(localOnly.total, 2);

    const mayaOnly = getLibraryPage({
      kind: "albums",
      page: 1,
      pageSize: 20,
      source: "friend:grant-maya",
    });
    assert.equal(mayaOnly.total, 3);

    const allTracks = getLibraryPage({
      kind: "tracks",
      page: 1,
      pageSize: 20,
      availableOnly: true,
    });
    assert.equal(allTracks.total, 3);
    const airbag = allTracks.tracks.find((track) => track.title === "Airbag");
    assert.ok(airbag);
    assert.equal(airbag.files.length, 2);
    const canonical = selectCanonicalFile(airbag.files, localAlbum.id, false);
    assert.equal(canonical?.source, "aurral");
    const fifteenStep = allTracks.tracks.find((track) => track.title === "15 Step");
    assert.ok(fifteenStep);
    assert.equal(fifteenStep.files.length, 2);
    assert.equal(selectCanonicalFile(fifteenStep.files, untaggedAlbum.id, false)?.source, "aurral");

    const blonde = allAlbums.albums.find((album) => album.title === "Blonde");
    const nikes = allTracks.tracks.find((track) => track.title === "Nikes (Remastered)");
    assert.ok(blonde && nikes);
    upsertConnectedFriendLibrary({
      id: "grant-devon",
      handle: "devon",
      instanceId: "inst-devon",
      tunnelUrl: "https://devon.trycloudflare.com",
    });
    upsertLibraryMediaFile({
      trackId: nikes.id,
      albumId: blonde.id,
      source: "friend",
      path: "friend://grant-devon/99/999",
      format: "flac",
      size: 66666,
      durationMs: 314_000,
      friendLibraryId: "grant-devon",
    });
    const copyResult = queueFriendCopy({
      albumId: blonde.id,
      friendLibraryId: "grant-devon",
    });
    assert.equal(copyResult.queued, 1);
    assert.equal(copyResult.friendHandle, "devon");
    const queuedRow = db
      .prepare<[], { id: string }>("SELECT id FROM download_jobs ORDER BY created_at DESC LIMIT 1")
      .get();
    assert.ok(queuedRow);
    assert.equal(getFriendLibraryDownload(queuedRow.id)?.grant_id, "grant-devon");

    const m3u = buildPlaylistFile([
      { path: "/music/Airbag.flac", title: "Airbag", artist: "Radiohead" },
      { path: "friend://grant-maya/20/200", title: "Nikes", artist: "Frank Ocean" },
    ]);
    assert.ok(m3u.includes("/music/Airbag.flac"));
    assert.ok(!m3u.includes("friend://"));

    peerOnline = false;
    const offline = await syncConnectedFriendLibrary("grant-maya", admin.id);
    assert.equal(offline.status, "offline");
    const albumsWhileOffline = getLibraryPage({
      kind: "albums",
      page: 1,
      pageSize: 20,
      source: "friend:grant-maya",
      availableOnly: "library",
    });
    assert.equal(albumsWhileOffline.total, 0);

    peerOnline = true;
    const restored = await syncConnectedFriendLibrary("grant-maya", admin.id);
    assert.equal(restored.status, "online");
    const albumsRestored = getLibraryPage({
      kind: "albums",
      page: 1,
      pageSize: 20,
      source: "friend:grant-maya",
      availableOnly: "library",
    });
    assert.equal(albumsRestored.total, 3);

    unlinkDuringManifestFetch = true;
    const raced = await syncConnectedFriendLibrary("grant-maya", admin.id);
    assert.equal(raced.status, "missing");
    assert.equal(listLocalFriendGrants().length, 0);
    const albumsAfterUnlink = getLibraryPage({
      kind: "albums",
      page: 1,
      pageSize: 20,
      availableOnly: "library",
    });
    assert.equal(albumsAfterUnlink.total, 2);
  });

  it("never contacts a friend whose domain points inside this network", async () => {
    const { db } = await import("../../backend/config/db-sqlite.ts");
    const { SHARE_ORIGIN } = await import("../../backend/services/shareLinks/store.ts");
    const { userOps } = await import("../../backend/db/helpers/index.ts");
    const { fetchPeer } = await import("../../backend/services/friendLibraries/peerClient.ts");
    const admin = userOps.createUser("admin-private-friend", "password123", "admin");
    assert.ok(admin);
    db.prepare(
      "INSERT INTO hub_links (user_id, origin, token, handle, account_id, linked_at, broken) VALUES (?, ?, ?, ?, ?, ?, 0)",
    ).run(admin.id, SHARE_ORIGIN, "p".repeat(43), "lee-p", "acct-lee-p", Date.now());
    const contacted: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const url = String(input);
      if (!url.endsWith("/v1/friend-libraries/grant-private/token")) {
        contacted.push(url);
        return Response.json({});
      }
      return Response.json({
        grantId: "grant-private",
        instanceId: "inst-private",
        handle: "private",
        tunnelUrl: "https://music.example.com",
        token: "peer-token",
        expiresAt: Date.now() + 600_000,
      });
    });
    const lookup = vi.spyOn(dns, "lookup");
    try {
      lookup.mockResolvedValue([{ address: "192.168.1.4", family: 4 }] as never);
      assert.equal(await fetchPeer("grant-private", "/share/library/manifest"), null);
      assert.deepEqual(contacted, []);
      lookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }] as never);
      assert.equal((await fetchPeer("grant-private", "/share/library/manifest"))?.status, 200);
      assert.deepEqual(contacted, ["https://music.example.com/share/library/manifest"]);
    } finally {
      lookup.mockRestore();
      db.prepare("DELETE FROM hub_links WHERE user_id = ?").run(admin.id);
    }
  });

  it("persists scoped friend genre stats, queries friend home rails, and deduplicates peer token fetches", async () => {
    const { db } = await import("../../backend/config/db-sqlite.ts");
    const { SHARE_ORIGIN } = await import("../../backend/services/shareLinks/store.ts");
    const { userOps } = await import("../../backend/db/helpers/index.ts");
    const { rebuildLibrarySearchIndex } =
      await import("../../backend/services/librarySearchIndex.ts");
    const {
      getLibraryHome,
      getLibraryPage,
      invalidateLibraryQueryCache,
      rebuildLibraryGenreStats,
    } = await import("../../backend/services/libraryQueryService.ts");
    const { upsertConnectedFriendLibrary } =
      await import("../../backend/services/friendLibraries/friendLibraryStore.ts");
    const { clearPeerTokenCache, getPeerAccess } =
      await import("../../backend/services/friendLibraries/peerClient.ts");
    const {
      buildIdentityKey,
      linkLibraryAlbumTrack,
      upsertLibraryAlbum,
      upsertLibraryArtist,
      upsertLibraryMediaFile,
      upsertLibraryTrack,
    } = await import("../../backend/services/libraryMediaStore.ts");

    const admin = userOps.createUser("admin-perf-friend", "password123", "admin");
    assert.ok(admin);
    db.prepare(
      "INSERT INTO hub_links (user_id, origin, token, handle, account_id, linked_at, broken) VALUES (?, ?, ?, ?, ?, ?, 0)",
    ).run(admin.id, SHARE_ORIGIN, "c".repeat(43), "lee", "acct-lee", Date.now() - 10_000);

    upsertConnectedFriendLibrary({
      id: "grant-alpha",
      handle: "alpha",
      instanceId: "inst-alpha",
      tunnelUrl: "https://alpha.trycloudflare.com",
    });
    upsertConnectedFriendLibrary({
      id: "grant-beta",
      handle: "beta",
      instanceId: "inst-beta",
      tunnelUrl: "https://beta.trycloudflare.com",
    });

    const localArtist = upsertLibraryArtist({
      identityKey: buildIdentityKey("mbid", "perf-artist-local"),
      mbid: "perf-artist-local",
      name: "Local Artist",
      metadata: { genres: ["Post-Rock"] },
    });
    const localAlbum = upsertLibraryAlbum({
      identityKey: buildIdentityKey("release-group", "perf-rg-local"),
      artistId: localArtist.id,
      title: "Local Album",
      releaseDate: "2024-01-01",
      metadata: { genres: ["Post-Rock"] },
    });
    const localTrack = upsertLibraryTrack({
      identityKey: buildIdentityKey("recording", "perf-track-local"),
      title: "Local Track",
      artistName: "Local Artist",
    });
    linkLibraryAlbumTrack({
      albumId: localAlbum.id,
      trackId: localTrack.id,
      discNumber: 1,
      trackNumber: 1,
    });
    upsertLibraryMediaFile({
      trackId: localTrack.id,
      albumId: localAlbum.id,
      source: "aurral",
      path: path.join(statePaths.dataDir, "local.flac"),
      format: "flac",
      size: 1000,
    });

    const alphaArtist = upsertLibraryArtist({
      identityKey: buildIdentityKey("mbid", "perf-artist-alpha"),
      mbid: "perf-artist-alpha",
      name: "Alpha Artist",
      metadata: { genres: ["Ambient"] },
    });
    const alphaAlbum = upsertLibraryAlbum({
      identityKey: buildIdentityKey("release-group", "perf-rg-alpha"),
      artistId: alphaArtist.id,
      title: "Alpha Album",
      releaseDate: "2025-05-01",
      metadata: { genres: ["Ambient"] },
    });
    const alphaTrack = upsertLibraryTrack({
      identityKey: buildIdentityKey("recording", "perf-track-alpha"),
      title: "Alpha Track",
      artistName: "Alpha Artist",
    });
    linkLibraryAlbumTrack({
      albumId: alphaAlbum.id,
      trackId: alphaTrack.id,
      discNumber: 1,
      trackNumber: 1,
    });
    upsertLibraryMediaFile({
      trackId: alphaTrack.id,
      albumId: alphaAlbum.id,
      source: "friend",
      path: "friend://grant-alpha/10/100",
      format: "flac",
      size: 1000,
      friendLibraryId: "grant-alpha",
    });

    const betaArtist = upsertLibraryArtist({
      identityKey: buildIdentityKey("mbid", "perf-artist-beta"),
      mbid: "perf-artist-beta",
      name: "Beta Artist",
      metadata: { genres: ["Jazz"] },
    });
    const betaAlbum = upsertLibraryAlbum({
      identityKey: buildIdentityKey("release-group", "perf-rg-beta"),
      artistId: betaArtist.id,
      title: "Beta Album",
      releaseDate: "2023-03-03",
      metadata: { genres: ["Jazz"] },
    });
    const betaTrack = upsertLibraryTrack({
      identityKey: buildIdentityKey("recording", "perf-track-beta"),
      title: "Beta Track",
      artistName: "Beta Artist",
    });
    linkLibraryAlbumTrack({
      albumId: betaAlbum.id,
      trackId: betaTrack.id,
      discNumber: 1,
      trackNumber: 1,
    });
    upsertLibraryMediaFile({
      trackId: betaTrack.id,
      albumId: betaAlbum.id,
      source: "friend",
      path: "friend://grant-beta/20/200",
      format: "flac",
      size: 1000,
      friendLibraryId: "grant-beta",
    });

    rebuildLibrarySearchIndex();
    rebuildLibraryGenreStats();

    const alphaHome = getLibraryHome({
      source: "friend:grant-alpha",
      userId: admin.id,
      limit: 10,
    });
    assert.deepEqual(alphaHome.rails.newest, [alphaAlbum.id]);
    assert.deepEqual(alphaHome.rails.released, [alphaAlbum.id]);
    assert.deepEqual(
      alphaHome.genres.map((genre) => genre.name),
      ["Ambient"],
    );

    const alphaArtists = getLibraryPage({
      kind: "artists",
      page: 1,
      pageSize: 10,
      source: "friend:grant-alpha",
      sort: "newest",
      availableOnly: "library",
    });
    assert.deepEqual(
      alphaArtists.artists.map((artist) => artist.name),
      ["Alpha Artist"],
    );

    const storedSetting = db
      .prepare<[string], { value: string }>("SELECT value FROM settings WHERE key = ?")
      .get("libraryGenreStats:friend:grant-alpha:available");
    assert.ok(storedSetting?.value);

    invalidateLibraryQueryCache({ persistedGenres: false });
    const storedAfterSoftInvalidate = db
      .prepare<[string], { value: string }>("SELECT value FROM settings WHERE key = ?")
      .get("libraryGenreStats:friend:grant-alpha:available");
    assert.ok(storedAfterSoftInvalidate?.value);

    clearPeerTokenCache();
    let tokenRequests = 0;
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/friend-libraries/grant-alpha/token")) {
        tokenRequests += 1;
        await Promise.resolve();
        return Response.json({
          grantId: "grant-alpha",
          instanceId: "inst-alpha",
          handle: "alpha",
          tunnelUrl: "https://alpha.trycloudflare.com",
          token: "dedup-token",
          expiresAt: Date.now() + 600_000,
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const [a, b, c] = await Promise.all([
      getPeerAccess("grant-alpha"),
      getPeerAccess("grant-alpha"),
      getPeerAccess("grant-alpha"),
    ]);
    assert.equal(tokenRequests, 1);
    assert.equal(a?.token, "dedup-token");
    assert.equal(b?.token, "dedup-token");
    assert.equal(c?.token, "dedup-token");
  });
});
