import { searchLocalPlaylists } from "../../../../lib/playlistSearch.ts";
import { parseSearchQuery } from "../../../../lib/searchText.ts";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { InferRequestType } from "hono/client";
import type { GuestTrack, GuestPlaylist } from "../../../../lib/guestCollection.ts";
import { playlistCoverColorFor } from "../../../../lib/playlistCoverTemplates.ts";
import { album, artistPhoto, cachedAlbum, trackArtwork } from "./catalog.ts";
import { renderGuestCover } from "./playlistCover.ts";
import type { staticPlaylistsClient } from "../../utils/api/clients/staticPlaylists.ts";
import { EMPTY_PLAYLIST_STATS, type PlaylistStatus } from "../../utils/playlistStats.ts";
import { normalizePlaylistTrackEntry } from "../../utils/staticPlaylists.ts";
import { editGuest, readGuest } from "./storage.ts";

type State = ReturnType<typeof readGuest>;
type Routes = (typeof staticPlaylistsClient)["static-playlists"];
type Create = InferRequestType<Routes["$post"]>["json"];
type Update = InferRequestType<Routes[":playlistId"]["$put"]>["json"];
type Move = InferRequestType<Routes[":playlistId"]["track-moves"]["$post"]>["json"];

function status(): PlaylistStatus {
  const { playlists } = readGuest();
  const stats = EMPTY_PLAYLIST_STATS;
  const operationWorker = { running: false, currentLabel: null };
  const staticPlaylists = playlists.map(({ tracks, ...p }) => ({
    ...p,
    trackCount: tracks.length,
    ownerUserId: 0,
    ownerUsername: null,
    sourceName: null,
    sourceFlowId: null,
    importSource: null,
    recordHistory: true,
    artworkRevision: p.updatedAt,
  }));
  return {
    staticPlaylists,
    flows: [],
    flowStats: {},
    staticPlaylistStats: Object.fromEntries(
      staticPlaylists.map((p) => [p.id, { ...stats, total: p.trackCount }]),
    ),
    stats,
    staticStats: stats,
    reviewCount: 0,
    reviewableCount: 0,
    retryCyclePausedByPlaylist: {},
    worker: {
      running: false,
      processing: false,
      activeCount: 0,
      currentJob: null,
      lastJobMetrics: null,
      downloadMetrics: { completedTracks: 0, avgAttemptsPerTrack: 0, avgSuccessLatencyMs: 0 },
      settings: { concurrency: 0, retryPausedPlaylistIds: [], paused: false },
      stats,
      operationWorker,
    },
    slskd: { configured: false, connected: false, downloadPath: null, serverState: null },
    operationWorker,
    operationQueue: { processing: false, pending: 0, currentLabel: null },
    hint: { phase: "idle", message: "Idle" },
  };
}

function find(state: State, playlistId: string) {
  const playlist = state.playlists.find((p) => p.id === playlistId);
  if (!playlist) throw new HTTPException(404);
  return playlist;
}

type PlaylistEntry = NonNullable<Create["tracks"]>[number] & { artworkUrl?: string | null };

function toTracks(tracks: PlaylistEntry[] | null | undefined): GuestTrack[] {
  return (tracks ?? []).map((input) => {
    const track = normalizePlaylistTrackEntry(input);
    if (!track) throw new HTTPException(400);
    const cover =
      input.artworkUrl ?? (track.albumMbid ? cachedAlbum(track.albumMbid)?.cover : null);
    return {
      ...track,
      id: crypto.randomUUID(),
      addedAt: Date.now(),
      artworkUrl: cover?.startsWith("https://") && cover.length <= 2048 ? cover : null,
    };
  });
}

function create(state: State, body: Create) {
  const name = body.name?.trim();
  if (!name) throw new HTTPException(400);
  const now = Date.now();
  const playlist = {
    id: crypto.randomUUID(),
    name,
    description: body.description ?? null,
    createdAt: now,
    updatedAt: now,
    tracks: toTracks(body.tracks),
  };
  state.playlists.unshift(playlist);
  return playlist;
}

function change(id: string, edit: (playlist: GuestPlaylist, state: State) => void) {
  return editGuest((state) => {
    const playlist = find(state, id);
    edit(playlist, state);
    playlist.updatedAt = Date.now();
    return { success: true, queued: false, playlistId: id, rejected: [] };
  });
}

function remove(playlist: GuestPlaylist, jobIds: string[]) {
  const ids = new Set(jobIds);
  const tracks = playlist.tracks.filter((t) => ids.has(t.id));
  if (tracks.length !== ids.size) throw new HTTPException(409);
  playlist.tracks = playlist.tracks.filter((t) => !ids.has(t.id));
  return tracks;
}

function containing(query: Record<string, string | undefined>) {
  const matches = (track: GuestTrack) =>
    query.trackMbid && track.trackMbid
      ? track.trackMbid === query.trackMbid
      : track.trackName.toLowerCase() === query.trackName?.toLowerCase() &&
        track.artistName.toLowerCase() === query.artistName?.toLowerCase();
  return readGuest().playlists.flatMap((p) => {
    const track = p.tracks.find(matches);
    return track ? [{ id: p.id, jobId: track.id }] : [];
  });
}

async function playlistPhoto(tracks: GuestTrack[]) {
  const artistId = tracks.find((track) => track.artistMbid)?.artistMbid;
  const photo = artistId ? await artistPhoto(artistId).catch(() => null) : null;
  if (photo) return photo;
  const track = tracks.find((t) => t.artworkUrl || t.albumMbid);
  return (
    track?.artworkUrl ||
    (track?.albumMbid ? (await album(track.albumMbid).catch(() => null))?.cover : null)
  );
}

const root = "/playlists/static-playlists";
const item = `${root}/:id` as const;
export const playlistRoutes = new Hono()
  .get("/playlists/artwork/:id", async (c) => {
    const list = find(readGuest(), c.req.param("id"));
    return c.text(
      await renderGuestCover(
        { title: list.name, layout: "cover", color: playlistCoverColorFor(list.id) },
        await playlistPhoto(list.tracks),
      ),
    );
  })
  .get("/search/library", (c) => {
    const { q = "", limit = "5" } = c.req.query();
    const query = parseSearchQuery(q);
    const playlists = query
      ? searchLocalPlaylists(query, Number(limit), readGuest().playlists)
      : [];
    return c.json({ query: q, artists: [], albums: [], tracks: [], playlists });
  })
  .get("/users/me/playlist-order", (c) => c.json({ ids: readGuest().order }))
  .put("/users/me/playlist-order", async (c) => {
    const { ids } = await c.req.json<{ ids: string[] }>();
    editGuest((state) => {
      state.order = ids;
    });
    return c.json({ ids });
  })
  .get("/playlists/status", (c) => c.json(status()))
  .get("/playlists/containing", (c) => c.json({ playlists: containing(c.req.query()) }))
  .get("/playlists/jobs/:id", (c) => {
    const playlist = find(readGuest(), c.req.param("id"));
    return c.json(
      playlist.tracks.map((t, i) => ({
        ...t,
        artworkUrl: trackArtwork(t.albumMbid, t.artistMbid, t.artworkUrl),
        playlistId: playlist.id,
        trackIndex: i,
        status: "saved",
        membershipId: t.id,
        libraryOwned: false,
        qualityOwned: false,
      })),
    );
  })
  .post(root, async (c) => {
    const body = await c.req.json<Create>();
    const playlistId = editGuest((state) => create(state, body).id);
    return c.json({ success: true, playlistId, queued: false });
  })
  .put(item, async (c) => {
    const body = await c.req.json<Update>();
    return c.json(
      change(c.req.param("id"), (p) => {
        if (body.name?.trim()) p.name = body.name.trim();
        if (body.description !== undefined) p.description = body.description;
      }),
    );
  })
  .delete(item, (c) =>
    c.json(
      change(c.req.param("id"), (p, state) => {
        state.playlists = state.playlists.filter((entry) => entry.id !== p.id);
        state.order = state.order.filter((id) => id !== p.id);
      }),
    ),
  )
  .post(`${item}/tracks`, async (c) => {
    const { tracks } = await c.req.json<Create>();
    return c.json(
      change(c.req.param("id"), (p) => {
        p.tracks.push(...toTracks(tracks));
      }),
    );
  })
  .delete(`${item}/tracks/:job`, (c) =>
    c.json(
      change(c.req.param("id"), (p) => {
        remove(p, [c.req.param("job")]);
      }),
    ),
  )
  .put(`${item}/track-order`, async (c) => {
    const { jobIds } = await c.req.json<{ jobIds: string[] }>();
    return c.json(
      change(c.req.param("id"), (p) => {
        const byId = new Map(p.tracks.map((t) => [t.id, t]));
        if (jobIds.length !== byId.size || new Set(jobIds).size !== byId.size)
          throw new HTTPException(409);
        p.tracks = jobIds.map((id) => {
          const track = byId.get(id);
          if (!track) throw new HTTPException(409);
          return track;
        });
      }),
    );
  })
  .post(`${item}/track-removals`, async (c) => {
    const { jobIds } = await c.req.json<Move>();
    return c.json(
      change(c.req.param("id"), (p) => {
        remove(p, jobIds);
      }),
    );
  })
  .post(`${item}/track-moves`, async (c) => {
    const { jobIds, target } = await c.req.json<Move>();
    return c.json(
      change(c.req.param("id"), (p, state) => {
        const other = target?.playlistId
          ? find(state, target.playlistId)
          : create(state, { name: target?.name });
        if (p.id === other.id) throw new HTTPException(409);
        other.tracks.push(...remove(p, jobIds));
        other.updatedAt = Date.now();
      }),
    );
  });
