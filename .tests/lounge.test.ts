import assert from "node:assert/strict";
import { afterAll, beforeEach, describe, it } from "vite-plus/test";
import {
  computeExpectedPositionMs,
  computeSyncCorrection,
  getListenerSyncStep,
  loungeSilenceReason,
  LOUNGE_MAX_GUEST_QUEUED_PER_USER,
  type LoungeEndReason,
  type LoungeSnapshot,
  type LoungeSummary,
} from "../lib/lounge.ts";
import { cleanupIsolatedState, setupIsolatedBackend } from "./helpers/backendTestHarness.ts";

const [paths] = await setupIsolatedBackend("lounge-test");

const {
  linkLibraryAlbumTrack,
  upsertLibraryAlbum,
  upsertLibraryArtist,
  upsertLibraryMediaFile,
  upsertLibraryTrack,
} = await import("../backend/services/libraryMediaStore.ts");
const { createLoungeManager, LoungeError, loungeService } =
  await import("../backend/services/loungeService.ts");
const { createShareApp } = await import("../backend/services/shareLinks/shareListener.ts");
const { bindLoungeTransport, loungeTransport } =
  await import("../backend/services/loungeTransport.ts");

bindLoungeTransport({
  onShareListenerChanged: () => {},
  isClientConnected: (clientId) => clientId === "test_ws_host",
});

function seedLibraryTrack(opts: {
  artistName: string;
  albumTitle: string;
  trackTitle: string;
  source?: "aurral" | "readonly" | "friend";
  filePath: string;
  albumId?: number;
  artistId?: number;
  trackNumber?: number;
}) {
  const source = opts.source ?? "aurral";
  const suffix = Math.random().toString(36).slice(2);
  const artistId =
    opts.artistId ??
    upsertLibraryArtist({
      identityKey: `artist:${opts.artistName.toLowerCase()}:${suffix}`,
      name: opts.artistName,
      sortName: opts.artistName,
    }).id;
  const albumId =
    opts.albumId ??
    upsertLibraryAlbum({
      identityKey: `album:${opts.albumTitle.toLowerCase()}:${suffix}`,
      artistId,
      title: opts.albumTitle,
    }).id;
  const track = upsertLibraryTrack({
    identityKey: `track:${opts.trackTitle.toLowerCase()}:${suffix}`,
    title: opts.trackTitle,
    artistName: opts.artistName,
  });
  linkLibraryAlbumTrack({
    albumId,
    trackId: track.id,
    discNumber: 1,
    trackNumber: opts.trackNumber ?? 1,
  });
  upsertLibraryMediaFile({
    path: opts.filePath,
    source,
    available: true,
    trackId: track.id,
    albumId,
    format: "mp3",
    size: 1024,
    durationMs: 210_000,
  });
  return { artistId, albumId, trackId: track.id };
}

beforeEach(() => {
  loungeService.clear();
});

afterAll(async () => {
  loungeService.clear();
  await cleanupIsolatedState(paths);
});

describe("lounge sync math", () => {
  it("computes expected position when playing, paused, and clamped to duration", () => {
    const base = {
      currentTrack: {
        entryId: "q1",
        title: "Track",
        artist: "Artist",
        album: "Album",
        durationMs: 180_000,
        libraryTrackId: 1,
        libraryAlbumId: 1,
        libraryArtistId: 1,
        trackMbid: null,
        albumMbid: null,
        artistMbid: null,
        artworkUrl: null,
        guestStreamable: true,
        addedBy: { participantId: "u_1", name: "Host", colorSlot: 1 as const, isHost: true },
      },
      isPlaying: true,
      positionMs: 10_000,
      updatedAtMs: 1_000_000,
    };
    assert.equal(computeExpectedPositionMs(base, 1_005_000), 15_000);
    assert.equal(computeExpectedPositionMs({ ...base, isPlaying: false }, 1_005_000), 10_000);
    assert.equal(computeExpectedPositionMs(base, 1_500_000), 180_000);
  });

  it("says why listeners hear nothing when the host plays something it can't share", () => {
    const manager = createLoungeManager({ resolvePlaylistJobFile: () => null });
    const hosted = manager.createLounge({
      hostUserId: 1,
      hostName: "Lee",
      playback: { currentTrack: null, isPlaying: true, positionMs: 0 },
      queue: [],
    });
    assert.match(String(loungeSilenceReason(hosted, "listener")), /^Lee is playing a preview/u);
    assert.match(String(loungeSilenceReason(hosted, "host")), /can't hear previews/u);

    const play = (isPlaying: boolean, playlistJobId?: string) =>
      manager.updateHostState(hosted.id, 1, {
        playback: {
          currentTrack: {
            entryId: "1",
            title: "Fire It Up",
            artist: "Modest Mouse",
            album: "",
            playlistJobId,
          },
          isPlaying,
          positionMs: 0,
        },
        queue: [],
      });
    assert.match(String(loungeSilenceReason(play(true), "listener")), /"Fire It Up"/u);
    assert.equal(loungeSilenceReason(play(false), "listener"), null);
  });

  it("picks none, gentle rate nudge, or seek based on drift thresholds", () => {
    assert.equal(computeSyncCorrection(10_000, 10_040).action, "none");
    const nudgeAhead = computeSyncCorrection(10_000, 10_200);
    assert.equal(nudgeAhead.action, "nudge");
    assert.ok(nudgeAhead.playbackRate > 1 && nudgeAhead.playbackRate <= 1.03);

    const nudgeBehind = computeSyncCorrection(10_250, 10_000);
    assert.equal(nudgeBehind.action, "nudge");
    assert.ok(nudgeBehind.playbackRate < 1 && nudgeBehind.playbackRate >= 0.97);

    const seek = computeSyncCorrection(10_000, 10_700);
    assert.equal(seek.action, "seek");
    if (seek.action === "seek") assert.equal(seek.targetMs, 10_700);
  });

  it("keeps a listener who joins while playing their own music", () => {
    const own = { entryId: "q0", inLounge: false };
    assert.equal(getListenerSyncStep("q0", null, own), "load");

    const load = { entryId: "q0", replacedEntryId: "q0", arrived: false };
    assert.equal(getListenerSyncStep("q0", load, own), "wait");
    const shared = { entryId: "q0", inLounge: true };
    assert.equal(getListenerSyncStep("q0", load, shared), "arrive");
    const arrived = { ...load, arrived: true };
    assert.equal(getListenerSyncStep("q0", arrived, shared), "sync");

    const next = { entryId: "q1", replacedEntryId: "q0", arrived: false };
    assert.equal(getListenerSyncStep("q1", arrived, shared), "load");
    assert.equal(getListenerSyncStep("q1", next, shared), "wait");
  });

  it("lets a listener leave by playing their own music", () => {
    const load = { entryId: "q0", replacedEntryId: "q3", arrived: false };
    const chosen = { entryId: "q4", inLounge: false };
    assert.equal(getListenerSyncStep("q0", load, chosen), "leave");
    assert.equal(getListenerSyncStep("q0", { ...load, arrived: true }, chosen), "leave");
    const restored = { entryId: "q3", inLounge: false };
    assert.equal(getListenerSyncStep("q0", { ...load, arrived: true }, restored), "leave");
  });
});

describe("lounge service", () => {
  it("gates public guests behind the rotating 4-digit code with per-IP rate limiting", () => {
    let clock = 100_000;
    const endedEvents: Array<{ userId: number; loungeId: string; reason: LoungeEndReason }> = [];
    const manager = createLoungeManager({
      now: () => clock,
      buildInviteUrl: (token) => `https://aurral.org/l/inst123456789012/${token}`,
      isLocalTrackPlayable: () => true,
      onNotifyUserEnded: (userId, loungeId, reason) =>
        endedEvents.push({ userId, loungeId, reason }),
    });

    const created = manager.createLounge({
      hostUserId: 1,
      hostName: "Lee",
      playback: {
        currentTrack: {
          entryId: "q1",
          title: "Weird Fishes",
          artist: "Radiohead",
          album: "In Rainbows",
          durationMs: 318_000,
          libraryTrackId: 10,
          libraryAlbumId: 20,
        },
        isPlaying: true,
        positionMs: 12_000,
      },
      queue: [],
    });

    assert.match(created.accessCode ?? "", /^\d{4}$/);
    const shareToken = created.inviteUrl!.split("/").at(-1)!;

    const publicInfo = manager.getPublicInfoByToken(shareToken);
    assert.deepEqual(publicInfo, {
      active: true,
      hostName: "Lee",
      listenerCount: 1,
      isPlaying: true,
      guestQueueEnabled: true,
      guestManageQueueEnabled: false,
      browse: true,
    });
    assert.equal("playback" in (publicInfo as Record<string, unknown>), false);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      assert.throws(
        () =>
          manager.joinAsGuest(shareToken, {
            code: created.accessCode === "0000" ? "9999" : "0000",
            displayName: "Attacker",
            clientIp: "203.0.113.10",
          }),
        (error: unknown) => error instanceof LoungeError && error.status === 401,
      );
    }

    assert.throws(
      () =>
        manager.joinAsGuest(shareToken, {
          code: created.accessCode!,
          displayName: "Blocked",
          clientIp: "203.0.113.10",
        }),
      (error: unknown) => error instanceof LoungeError && error.status === 429,
    );

    const joined = manager.joinAsGuest(shareToken, {
      code: created.accessCode!,
      displayName: "Maya",
      clientIp: "203.0.113.20",
    });
    assert.equal(joined.participant.name, "Maya");
    assert.equal(joined.lounge.accessCode, undefined);
    assert.equal(joined.lounge.participants.length, 2);

    const oldCode = created.accessCode!;
    const rotated = manager.updateSettings(created.id, 1, { regenerateCode: true });
    assert.match(rotated.accessCode ?? "", /^\d{4}$/);
    if (rotated.accessCode !== oldCode) {
      assert.throws(
        () =>
          manager.joinAsGuest(shareToken, {
            code: oldCode,
            displayName: "Late",
            clientIp: "203.0.113.30",
          }),
        (error: unknown) => error instanceof LoungeError && error.status === 401,
      );
    }

    clock += 1000;
    const sameServer = manager.joinAsUser(created.id, { userId: 2, name: "Sam" });
    assert.equal(sameServer.accessCode, undefined);
    assert.equal(sameServer.participants.length, 3);

    manager.kickParticipant(created.id, 1, "u_2");
    assert.deepEqual(endedEvents, [{ userId: 2, loungeId: created.id, reason: "kicked" }]);

    manager.endLounge(created.id, 1);
    assert.equal(manager.hasLiveLounges(), false);
  });

  it("enforces guest queue locking, per-guest limits, attribution, and local-only tracks", () => {
    const local = seedLibraryTrack({
      artistName: "Daft Punk",
      albumTitle: "Discovery",
      trackTitle: "Digital Love",
      source: "aurral",
      filePath: "/music/daft-punk/discovery/digital-love.mp3",
    });
    const friend = seedLibraryTrack({
      artistName: "Daft Punk",
      albumTitle: "Friend Album",
      trackTitle: "Friend Only Track",
      source: "friend",
      filePath: "friend://grant1/99/100",
    });

    const snapshots: LoungeSnapshot[] = [];
    const lists: LoungeSummary[][] = [];
    const manager = createLoungeManager({
      buildInviteUrl: (token) => `https://aurral.org/l/inst123456789012/${token}`,
      onBroadcastUserState: (_userId, snap) => snapshots.push(snap),
      onBroadcastListChanged: (list) => lists.push(list),
    });

    const hosted = manager.createLounge({
      hostUserId: 1,
      hostName: "Lee",
      playback: {
        currentTrack: {
          entryId: "q1",
          title: "Digital Love",
          artist: "Daft Punk",
          album: "Discovery",
          libraryTrackId: local.trackId,
          libraryAlbumId: local.albumId,
        },
        isPlaying: true,
        positionMs: 0,
      },
      queue: [],
    });
    assert.equal(hosted.playback.currentTrack?.guestStreamable, true);
    assert.equal(lists.at(-1)?.length, 1);

    const shareToken = hosted.inviteUrl!.split("/").at(-1)!;
    const guest = manager.joinAsGuest(shareToken, {
      code: hosted.accessCode!,
      displayName: "Maya",
      clientIp: "198.51.100.5",
    });

    const searchResults = manager.searchAsGuest(shareToken, guest.guestToken, "Digital");
    assert.equal(
      searchResults.some((item) => item.trackId === local.trackId),
      true,
    );
    assert.equal(
      searchResults.some((item) => item.trackId === friend.trackId),
      false,
    );

    const exact = seedLibraryTrack({
      artistName: "Pink Floyd",
      albumTitle: "The Dark Side of the Moon",
      trackTitle: "Time",
      source: "aurral",
      filePath: "/music/pink-floyd/dsotm/time.mp3",
    });
    for (let i = 0; i < 6; i += 1) {
      seedLibraryTrack({
        artistName: "Various",
        albumTitle: "Alpha Comp",
        trackTitle: `A${i} Another Time`,
        source: "aurral",
        filePath: `/music/various/alpha/time-${i}.mp3`,
      });
    }
    const trigramFalsePositive = seedLibraryTrack({
      artistName: "Secret",
      albumTitle: "Green",
      trackTitle: "Deep",
      source: "aurral",
      filePath: "/music/secret/green/deep.mp3",
    });

    const ranked = manager.searchAsGuest(shareToken, guest.guestToken, "Time", 3);
    assert.equal(ranked[0]?.trackId, exact.trackId);

    const creepResults = manager.searchAsGuest(shareToken, guest.guestToken, "creep", 10);
    assert.equal(
      creepResults.some((item) => item.trackId === trigramFalsePositive.trackId),
      false,
    );

    assert.throws(
      () =>
        manager.enqueueAsGuest(shareToken, guest.guestToken, {
          albumId: friend.albumId,
          trackId: friend.trackId,
        }),
      (error: unknown) => error instanceof LoungeError && error.status === 404,
    );

    const queued = manager.enqueueAsGuest(shareToken, guest.guestToken, {
      albumId: local.albumId,
      trackId: local.trackId,
    });
    assert.equal(queued.track.addedBy.name, "Maya");
    assert.equal(queued.track.addedBy.isHost, false);

    const afterHostSync = manager.updateHostState(hosted.id, 1, {
      playback: {
        currentTrack: {
          entryId: "q1",
          title: "Digital Love",
          artist: "Daft Punk",
          album: "Discovery",
          libraryTrackId: local.trackId,
          libraryAlbumId: local.albumId,
        },
        isPlaying: true,
        positionMs: 5_000,
      },
      queue: [
        {
          entryId: queued.track.entryId,
          title: queued.track.title,
          artist: queued.track.artist,
          album: queued.track.album,
          libraryTrackId: local.trackId,
          libraryAlbumId: local.albumId,
        },
      ],
    });
    assert.equal(afterHostSync.queue[0]?.addedBy.name, "Maya");

    assert.ok(manager.resolveGuestStreamEntry(shareToken, guest.guestToken, queued.track.entryId));
    assert.equal(
      manager.resolveGuestStreamEntry(shareToken, guest.guestToken, "arbitrary_id"),
      null,
    );

    for (let i = 1; i < LOUNGE_MAX_GUEST_QUEUED_PER_USER; i += 1) {
      manager.enqueueAsGuest(shareToken, guest.guestToken, {
        albumId: local.albumId,
        trackId: local.trackId,
      });
    }
    assert.throws(
      () =>
        manager.enqueueAsGuest(shareToken, guest.guestToken, {
          albumId: local.albumId,
          trackId: local.trackId,
        }),
      (error: unknown) => error instanceof LoungeError && error.status === 429,
    );

    manager.updateSettings(hosted.id, 1, { guestQueueEnabled: false });
    assert.throws(
      () => manager.searchAsGuest(shareToken, guest.guestToken, "Digital"),
      (error: unknown) => error instanceof LoungeError && error.status === 403,
    );

    const sseEvents: string[] = [];
    let closed = false;
    manager.attachGuestStream(shareToken, guest.guestToken, {
      send: (event) => sseEvents.push(event),
      comment: () => {},
      close: () => {
        closed = true;
      },
    });
    assert.deepEqual(sseEvents, ["state"]);

    manager.kickParticipant(hosted.id, 1, guest.participant.id);
    assert.equal(closed, true);
    assert.deepEqual(sseEvents, ["state", "ended"]);
    assert.throws(
      () => manager.resolveGuestTime(shareToken, guest.guestToken),
      (error: unknown) => error instanceof LoungeError && error.status === 401,
    );
    assert.ok(snapshots.length > 0);
  });

  it("lets guests and listeners manage the whole queue only when the host allows it", () => {
    const first = seedLibraryTrack({
      artistName: "Manage Band",
      albumTitle: "Manage Album",
      trackTitle: "One",
      source: "aurral",
      filePath: "/music/manage-band/manage-album/01-one.mp3",
    });
    const second = seedLibraryTrack({
      artistName: "Manage Band",
      albumTitle: "Manage Album",
      trackTitle: "Two",
      source: "aurral",
      filePath: "/music/manage-band/manage-album/02-two.mp3",
      artistId: first.artistId,
      albumId: first.albumId,
      trackNumber: 2,
    });
    const third = seedLibraryTrack({
      artistName: "Manage Band",
      albumTitle: "Manage Album",
      trackTitle: "Three",
      source: "aurral",
      filePath: "/music/manage-band/manage-album/03-three.mp3",
      artistId: first.artistId,
      albumId: first.albumId,
      trackNumber: 3,
    });
    const tracks = [first, second, third];

    const manager = createLoungeManager({
      buildInviteUrl: (token) => `https://aurral.org/l/inst123456789012/${token}`,
    });
    const hosted = manager.createLounge({
      hostUserId: 1,
      hostName: "Lee",
      playback: { currentTrack: null, isPlaying: false, positionMs: 0 },
      queue: tracks.map((track, index) => ({
        entryId: `host-${index}`,
        title:
          track.trackId === first.trackId
            ? "One"
            : track.trackId === second.trackId
              ? "Two"
              : "Three",
        artist: "Manage Band",
        album: "Manage Album",
        libraryTrackId: track.trackId,
        libraryAlbumId: track.albumId,
      })),
    });
    assert.equal(hosted.guestManageQueueEnabled, false);
    const shareToken = hosted.inviteUrl!.split("/").at(-1)!;
    const guest = manager.joinAsGuest(shareToken, {
      code: hosted.accessCode!,
      displayName: "Maya",
      clientIp: "198.51.100.77",
    });

    const initialOrder = hosted.queue.map((item) => item.entryId);
    const firstEntryId = initialOrder[0];
    assert.ok(firstEntryId);
    assert.throws(
      () => manager.removeQueuedTrackAsGuest(shareToken, guest.guestToken, firstEntryId),
      (error: unknown) =>
        error instanceof LoungeError &&
        error.status === 403 &&
        error.code === "queue_manage_locked",
    );
    assert.throws(
      () => manager.reorderQueueAsGuest(shareToken, guest.guestToken, [...initialOrder].reverse()),
      (error: unknown) => error instanceof LoungeError && error.status === 403,
    );

    const allowed = manager.updateSettings(hosted.id, 1, { guestManageQueueEnabled: true });
    assert.equal(allowed.guestManageQueueEnabled, true);

    const reversed = [...initialOrder].reverse();
    assert.throws(
      () => manager.reorderQueueAsGuest(shareToken, guest.guestToken, reversed.slice(1)),
      (error: unknown) => error instanceof LoungeError && error.status === 400,
    );
    const reversedFirst = reversed[0];
    const reversedLast = reversed[2];
    assert.ok(reversedFirst);
    assert.ok(reversedLast);
    assert.throws(
      () =>
        manager.reorderQueueAsGuest(shareToken, guest.guestToken, [
          reversedFirst,
          reversedFirst,
          reversedLast,
        ]),
      (error: unknown) => error instanceof LoungeError && error.status === 400,
    );

    const reordered = manager.reorderQueueAsGuest(shareToken, guest.guestToken, reversed);
    assert.equal(reordered.lounge.guestManageQueueEnabled, true);
    assert.deepEqual(
      reordered.lounge.queue.map((item) => item.entryId),
      reversed,
    );

    // Guests may remove tracks added by the host, not just their own.
    const removed = manager.removeQueuedTrackAsGuest(shareToken, guest.guestToken, "host-0");
    assert.deepEqual(
      removed.lounge.queue.map((item) => item.entryId),
      reversed.filter((entryId) => entryId !== "host-0"),
    );

    manager.joinAsUser(hosted.id, { userId: 2, name: "Sam" });
    const remaining = removed.lounge.queue.map((item) => item.entryId);
    const userReordered = manager.reorderQueueAsUser(hosted.id, 2, [...remaining].reverse());
    assert.deepEqual(
      userReordered.queue.map((item) => item.entryId),
      [...remaining].reverse(),
    );
    const remainingFirst = remaining[0];
    assert.ok(remainingFirst);
    const userRemoved = manager.removeQueuedTrackAsUser(hosted.id, 2, remainingFirst);
    assert.equal(userRemoved.queue.length, remaining.length - 1);

    manager.updateSettings(hosted.id, 1, { guestManageQueueEnabled: false });
    const lastEntryId = manager.getLoungeForUser(1)!.queue[0]!.entryId;
    assert.throws(
      () => manager.removeQueuedTrackAsGuest(shareToken, guest.guestToken, lastEntryId),
      (error: unknown) => error instanceof LoungeError && error.status === 403,
    );
    assert.throws(
      () => manager.reorderQueueAsUser(hosted.id, 2, [lastEntryId]),
      (error: unknown) => error instanceof LoungeError && error.status === 403,
    );

    // The host can always remove tracks.
    const hostRemoved = manager.removeQueuedTrack(hosted.id, 1, lastEntryId);
    assert.equal(
      hostRemoved.queue.some((item) => item.entryId === lastEntryId),
      false,
    );
  });

  it("exposes guest queue management over HTTP only for lounge shares", async () => {
    const local = seedLibraryTrack({
      artistName: "HTTP Manage",
      albumTitle: "HTTP Album",
      trackTitle: "HTTP Track",
      source: "aurral",
      filePath: "/music/http-manage/http-album/http-track.mp3",
    });
    const hosted = loungeService.createLounge({
      hostUserId: 1,
      hostName: "Lee",
      hostClientId: "test_ws_host",
      playback: { currentTrack: null, isPlaying: false, positionMs: 0 },
      queue: [],
    });
    const token = hosted.inviteUrl!.split("/").at(-1)!;
    const shareApp = createShareApp();

    const joinRes = await shareApp.request(`/share/lounge/${token}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: hosted.accessCode, displayName: "Jules" }),
    });
    assert.equal(joinRes.status, 200);
    const { guestToken } = (await joinRes.json()) as { guestToken: string };
    const auth = { Authorization: `Bearer ${guestToken}` };

    const entryIds: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const queueRes = await shareApp.request(`/share/lounge/${token}/queue`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...auth },
        body: JSON.stringify({ albumId: local.albumId, trackId: local.trackId }),
      });
      assert.equal(queueRes.status, 201);
      entryIds.push(((await queueRes.json()) as { track: { entryId: string } }).track.entryId);
    }
    const firstEnqueued = entryIds[0];
    const secondEnqueued = entryIds[1];
    assert.ok(firstEnqueued);
    assert.ok(secondEnqueued);

    const lockedDelete = await shareApp.request(
      `/share/lounge/${token}/queue/${encodeURIComponent(firstEnqueued)}`,
      { method: "DELETE", headers: auth },
    );
    assert.equal(lockedDelete.status, 403);

    loungeService.updateSettings(hosted.id, 1, { guestManageQueueEnabled: true });

    const preflight = await shareApp.request(
      `/share/lounge/${token}/queue/${encodeURIComponent(firstEnqueued)}`,
      { method: "OPTIONS" },
    );
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get("access-control-allow-methods") || "", /DELETE/);
    assert.match(preflight.headers.get("access-control-allow-methods") || "", /PUT/);

    const bogusReorder = await shareApp.request(`/share/lounge/${token}/queue/reorder`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", ...auth },
      body: JSON.stringify({ entryIds: [firstEnqueued, "nope"] }),
    });
    assert.equal(bogusReorder.status, 400);

    const reorderRes = await shareApp.request(`/share/lounge/${token}/queue/reorder`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", ...auth },
      body: JSON.stringify({ entryIds: [...entryIds].reverse() }),
    });
    assert.equal(reorderRes.status, 200);
    const reorderBody = (await reorderRes.json()) as {
      lounge: { queue: Array<{ entryId: string }> };
    };
    assert.deepEqual(
      reorderBody.lounge.queue.map((item) => item.entryId),
      [...entryIds].reverse(),
    );

    const removeRes = await shareApp.request(
      `/share/lounge/${token}/queue/${encodeURIComponent(firstEnqueued)}`,
      { method: "DELETE", headers: auth },
    );
    assert.equal(removeRes.status, 200);
    const removeBody = (await removeRes.json()) as {
      lounge: { queue: Array<{ entryId: string }> };
    };
    assert.deepEqual(
      removeBody.lounge.queue.map((item) => item.entryId),
      [secondEnqueued],
    );
  });

  it("exposes guest lounge endpoints on shareListener without opening POST to regular shares", async () => {
    const local = seedLibraryTrack({
      artistName: "Tame Impala",
      albumTitle: "Currents",
      trackTitle: "Let It Happen",
      source: "aurral",
      filePath: "/music/tame-impala/currents/let-it-happen.mp3",
    });

    const hosted = loungeService.createLounge({
      hostUserId: 1,
      hostName: "Lee",
      hostClientId: "test_ws_host",
      playback: {
        currentTrack: {
          entryId: "q1",
          title: "Let It Happen",
          artist: "Tame Impala",
          album: "Currents",
          libraryTrackId: local.trackId,
          libraryAlbumId: local.albumId,
        },
        isPlaying: true,
        positionMs: 0,
      },
      queue: [],
    });
    const token = hosted.inviteUrl!.split("/").at(-1)!;
    const shareApp = createShareApp();

    const disallowed = await shareApp.request("/share/some-regular-link", { method: "POST" });
    assert.equal(disallowed.status, 405);

    const cors = await shareApp.request(`/share/lounge/${token}/join`, { method: "OPTIONS" });
    assert.equal(cors.status, 204);
    assert.match(cors.headers.get("access-control-allow-methods") || "", /POST/);
    assert.equal(cors.headers.get("access-control-max-age"), "86400");

    const infoRes = await shareApp.request(`/share/lounge/${token}`);
    assert.equal(infoRes.status, 200);
    const infoBody = (await infoRes.json()) as { hostName: string; active: boolean };
    assert.equal(infoBody.active, true);
    assert.equal(infoBody.hostName, "Lee");

    const joinRes = await shareApp.request(`/share/lounge/${token}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: hosted.accessCode, displayName: "Jules" }),
    });
    assert.equal(joinRes.status, 200);
    const joinBody = (await joinRes.json()) as { guestToken: string };
    assert.ok(joinBody.guestToken);

    const searchRes = await shareApp.request(
      `/share/lounge/${token}/search?q=Let+It+Happen&guest=${encodeURIComponent(joinBody.guestToken)}`,
    );
    assert.equal(searchRes.status, 200);
    const searchBody = (await searchRes.json()) as { results: Array<{ trackId: number }> };
    assert.equal(
      searchBody.results.some((item) => item.trackId === local.trackId),
      true,
    );

    const queueRes = await shareApp.request(`/share/lounge/${token}/queue`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${joinBody.guestToken}`,
      },
      body: JSON.stringify({ albumId: local.albumId, trackId: local.trackId }),
    });
    assert.equal(queueRes.status, 201);

    const hostSync = loungeTransport.getInitialStateForUser?.(1);
    assert.equal(hostSync?.lounges.length, 1);
    assert.equal(hostSync?.current?.id, hosted.id);
    assert.equal(loungeTransport.getInitialStateForUser?.(999)?.current, null);
  });

  it("enforces atomic server-side host connection ownership and rejects superseded updates", () => {
    const connected = new Set<string>(["ws_tab_a", "ws_tab_b", "ws_tab_c"]);
    const manager = createLoungeManager({
      isClientConnected: (clientId, userId) => userId === 1 && connected.has(clientId),
    });

    const hosted = manager.createLounge({
      hostUserId: 1,
      hostName: "Lee",
      hostClientId: "ws_tab_a",
      playback: { currentTrack: null, isPlaying: false, positionMs: 0 },
      queue: [],
    });
    assert.equal(hosted.hostClientId, "ws_tab_a");

    assert.throws(
      () =>
        manager.updateHostState(hosted.id, 1, {
          hostClientId: "ws_tab_b",
          playback: { currentTrack: null, isPlaying: true, positionMs: 1000 },
          queue: [],
        }),
      (error: unknown) => error instanceof LoungeError && error.status === 409,
    );

    assert.throws(
      () => manager.claimHostConnection(hosted.id, 1, "ws_tab_b"),
      (error: unknown) => error instanceof LoungeError && error.status === 409,
    );

    connected.delete("ws_tab_a");
    const claimed = manager.claimHostConnection(hosted.id, 1, "ws_tab_b");
    assert.equal(claimed.hostClientId, "ws_tab_b");

    assert.throws(
      () => manager.claimHostConnection(hosted.id, 1, "ws_tab_c"),
      (error: unknown) => error instanceof LoungeError && error.status === 409,
    );

    assert.throws(
      () =>
        manager.createLounge({
          hostUserId: 1,
          hostName: "Lee",
          hostClientId: "ws_stale_socket",
          playback: { currentTrack: null, isPlaying: false, positionMs: 0 },
          queue: [],
        }),
      (error: unknown) => error instanceof LoungeError && error.status === 409,
    );
    assert.equal(manager.getLoungeForUser(1)?.id, hosted.id);

    assert.throws(
      () =>
        manager.updateHostState(hosted.id, 1, {
          playback: { currentTrack: null, isPlaying: true, positionMs: 1000 },
          queue: [],
        }),
      (error: unknown) => error instanceof LoungeError && error.status === 409,
    );

    assert.throws(
      () =>
        manager.updateHostState(hosted.id, 1, {
          hostClientId: "ws_tab_a",
          playback: { currentTrack: null, isPlaying: false, positionMs: 0 },
          queue: [],
        }),
      (error: unknown) => error instanceof LoungeError && error.status === 409,
    );

    connected.delete("ws_tab_b");
    assert.throws(
      () =>
        manager.updateHostState(hosted.id, 1, {
          hostClientId: "ws_tab_b",
          playback: { currentTrack: null, isPlaying: false, positionMs: 0 },
          queue: [],
        }),
      (error: unknown) => error instanceof LoungeError && error.status === 409,
    );
  });

  it("browses only local library items, enforces queue lock, and supports batch listener enqueue", async () => {
    const localA = seedLibraryTrack({
      artistName: "Radiohead",
      albumTitle: "In Rainbows",
      trackTitle: "15 Step",
      source: "aurral",
      filePath: "/music/radiohead/in-rainbows/01-15-step.mp3",
    });
    const localB = seedLibraryTrack({
      artistName: "Radiohead",
      albumTitle: "In Rainbows",
      trackTitle: "Bodysnatchers",
      source: "readonly",
      filePath: "/music/radiohead/in-rainbows/02-bodysnatchers.mp3",
      artistId: localA.artistId,
      albumId: localA.albumId,
      trackNumber: 2,
    });
    const friendOnSameAlbum = seedLibraryTrack({
      artistName: "Radiohead",
      albumTitle: "In Rainbows",
      trackTitle: "Friend Bonus Track",
      source: "friend",
      filePath: "friend://peer1/99/1",
      artistId: localA.artistId,
      albumId: localA.albumId,
      trackNumber: 3,
    });
    const friendOnly = seedLibraryTrack({
      artistName: "Secret Friend Band",
      albumTitle: "Friend Exclusive",
      trackTitle: "Private Cut",
      source: "friend",
      filePath: "friend://peer1/88/1",
    });

    const hosted = loungeService.createLounge({
      hostUserId: 1,
      hostName: "Lee",
      hostClientId: "test_ws_host",
      playback: { currentTrack: null, isPlaying: false, positionMs: 0 },
      queue: [],
    });
    const token = hosted.inviteUrl!.split("/").at(-1)!;
    const shareApp = createShareApp();

    const infoRes = await shareApp.request(`/share/lounge/${token}`);
    assert.equal(infoRes.status, 200);
    const infoBody = (await infoRes.json()) as { browse?: boolean };
    assert.equal(infoBody.browse, true);

    const joinRes = await shareApp.request(`/share/lounge/${token}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: hosted.accessCode, displayName: "Alex" }),
    });
    assert.equal(joinRes.status, 200);
    const { guestToken } = (await joinRes.json()) as { guestToken: string };
    const authQuery = `guest=${encodeURIComponent(guestToken)}`;

    const recentRes = await shareApp.request(`/share/lounge/${token}/albums?limit=12&${authQuery}`);
    assert.equal(recentRes.status, 200);
    const recentBody = (await recentRes.json()) as {
      albums: Array<{ albumId: number; title: string }>;
      nextOffset: number | null;
    };
    assert.equal(
      recentBody.albums.some((a) => a.albumId === localA.albumId),
      true,
    );
    assert.equal(
      recentBody.albums.some((a) => a.albumId === friendOnly.albumId),
      false,
    );

    const artistsRes = await shareApp.request(
      `/share/lounge/${token}/artists?limit=24&${authQuery}`,
    );
    assert.equal(artistsRes.status, 200);
    const artistsBody = (await artistsRes.json()) as {
      artists: Array<{ artistId: number; name: string }>;
    };
    assert.equal(
      artistsBody.artists.some((a) => a.artistId === localA.artistId),
      true,
    );
    assert.equal(
      artistsBody.artists.some((a) => a.artistId === friendOnly.artistId),
      false,
    );

    const artistAlbumsRes = await shareApp.request(
      `/share/lounge/${token}/artists/${localA.artistId}/albums?${authQuery}`,
    );
    assert.equal(artistAlbumsRes.status, 200);
    const friendArtistRes = await shareApp.request(
      `/share/lounge/${token}/artists/${friendOnly.artistId}/albums?${authQuery}`,
    );
    assert.equal(friendArtistRes.status, 404);

    const albumRes = await shareApp.request(
      `/share/lounge/${token}/albums/${localA.albumId}?${authQuery}`,
    );
    assert.equal(albumRes.status, 200);
    const albumBody = (await albumRes.json()) as {
      tracks: Array<{ trackId: number }>;
    };
    assert.deepEqual(
      albumBody.tracks.map((t) => t.trackId).sort((a, b) => a - b),
      [localA.trackId, localB.trackId].sort((a, b) => a - b),
    );
    assert.equal(
      albumBody.tracks.some((t) => t.trackId === friendOnSameAlbum.trackId),
      false,
    );

    const friendAlbumRes = await shareApp.request(
      `/share/lounge/${token}/albums/${friendOnly.albumId}?${authQuery}`,
    );
    assert.equal(friendAlbumRes.status, 404);

    const searchRes = await shareApp.request(
      `/share/lounge/${token}/search?q=Radiohead&${authQuery}`,
    );
    assert.equal(searchRes.status, 200);
    const searchBody = (await searchRes.json()) as {
      results: Array<{ trackId: number }>;
      artists: Array<{ artistId: number }>;
      albums: Array<{ albumId: number }>;
    };
    assert.equal(
      searchBody.artists.some((a) => a.artistId === localA.artistId),
      true,
    );
    assert.equal(
      searchBody.albums.some((a) => a.albumId === localA.albumId),
      true,
    );

    loungeService.joinAsUser(hosted.id, { userId: 2, name: "Sam" });
    const batch = loungeService.enqueueBatchAsUser(hosted.id, 2, [
      { albumId: localA.albumId, trackId: localA.trackId },
      { albumId: friendOnly.albumId, trackId: friendOnly.trackId },
      { albumId: localB.albumId, trackId: localB.trackId },
    ]);
    assert.equal(batch.added.length, 2);
    assert.equal(batch.skipped, 1);
    assert.equal(batch.lounge.queue.length, 2);

    loungeService.updateSettings(hosted.id, 1, { guestQueueEnabled: false });
    for (const path of [
      `/share/lounge/${token}/albums?${authQuery}`,
      `/share/lounge/${token}/artists?${authQuery}`,
      `/share/lounge/${token}/artists/${localA.artistId}/albums?${authQuery}`,
      `/share/lounge/${token}/albums/${localA.albumId}?${authQuery}`,
      `/share/lounge/${token}/search?q=Radiohead&${authQuery}`,
    ]) {
      const lockedRes = await shareApp.request(path);
      assert.equal(lockedRes.status, 403);
    }
  });

  it("streams host-accessible playlist job tracks to guests and signed-in listeners without leaking job IDs", () => {
    let hostCanAccessPlaylists = true;
    const manager = createLoungeManager({
      buildInviteUrl: (token) => `https://aurral.org/l/inst123456789012/${token}`,
      resolvePlaylistJobFile: (hostUserId, jobId) =>
        hostUserId === 1 && hostCanAccessPlaylists && jobId === "flow-job-1"
          ? { path: "/flows/daily/fire-it-up.flac", format: "flac" }
          : null,
    });

    const hosted = manager.createLounge({
      hostUserId: 1,
      hostName: "Lee",
      playback: {
        currentTrack: {
          entryId: "flow-1",
          title: "Fire It Up",
          artist: "Modest Mouse",
          album: "We Were Dead Before the Ship Even Sank",
          playlistJobId: "flow-job-1",
        },
        isPlaying: true,
        positionMs: 12_000,
      },
      queue: [
        {
          entryId: "flow-denied",
          title: "Private Track",
          artist: "Other",
          album: "Other",
          playlistJobId: "other-user-job",
        },
      ],
    });

    assert.equal(hosted.playback.currentTrack?.guestStreamable, true);
    assert.equal("playlistJobId" in (hosted.playback.currentTrack ?? {}), false);
    assert.equal(hosted.queue[0]?.guestStreamable, false);

    const shareToken = hosted.inviteUrl!.split("/").at(-1)!;
    const guest = manager.joinAsGuest(shareToken, {
      code: hosted.accessCode!,
      displayName: "Maya",
      clientIp: "198.51.100.9",
    });

    assert.equal(guest.lounge.playback.currentTrack?.guestStreamable, true);
    assert.equal("playlistJobId" in (guest.lounge.playback.currentTrack ?? {}), false);

    const stream = manager.resolveGuestStreamEntry(shareToken, guest.guestToken, "flow-1");
    assert.deepEqual(stream?.file, { path: "/flows/daily/fire-it-up.flac", format: "flac" });
    assert.equal(
      manager.resolveGuestStreamEntry(shareToken, guest.guestToken, "flow-denied"),
      null,
    );

    assert.throws(
      () => manager.resolveUserStreamEntry(hosted.id, 2, "flow-1"),
      (error: unknown) => error instanceof LoungeError && error.status === 403,
    );
    manager.joinAsUser(hosted.id, { userId: 2, name: "Sam" });
    const listenerStream = manager.resolveUserStreamEntry(hosted.id, 2, "flow-1");
    assert.deepEqual(listenerStream?.file, {
      path: "/flows/daily/fire-it-up.flac",
      format: "flac",
    });

    hostCanAccessPlaylists = false;
    assert.equal(manager.resolveGuestStreamEntry(shareToken, guest.guestToken, "flow-1"), null);
    assert.equal(manager.resolveUserStreamEntry(hosted.id, 2, "flow-1"), null);
  });
});
