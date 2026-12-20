import { parseResponse } from "hono/client";
import type { LoungeSnapshot } from "../../../lib/lounge.ts";
import { loungeClient } from "./api/clients/lounge.ts";
import { isAutoplayEntry, type QueueEntry } from "./audioQueue.ts";
import { waitForWebSocketClientId } from "./webSocketConnection.ts";

function toPositiveInt(value: string | number | null | undefined): number | null {
  const num = Number(value);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function playlistJobIdFromSrc(src: string | null | undefined): string | null {
  if (!src) return null;
  try {
    const pathname = new URL(src, "http://localhost").pathname;
    const match = /^\/(?:api\/)?playlists\/stream\/([^/]+)$/.exec(pathname);
    return match?.[1] ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

export function queueEntryToLoungeInput(track: QueueEntry) {
  return {
    entryId: track.entryId,
    title: track.title || "Untitled track",
    artist: track.artist || "Unknown artist",
    album: track.album || "",
    durationMs:
      typeof track.durationMs === "number" && Number.isFinite(track.durationMs)
        ? Math.max(0, Math.round(track.durationMs))
        : null,
    libraryTrackId: toPositiveInt(track.libraryTrackId),
    libraryAlbumId: toPositiveInt(track.libraryAlbumId),
    libraryArtistId: toPositiveInt(track.libraryArtistId),
    playlistJobId: playlistJobIdFromSrc(track.src),
    trackMbid: track.trackMbid ?? null,
    albumMbid: track.albumMbid ?? null,
    artistMbid: track.artistMbid ?? null,
    artworkUrl: track.artwork ?? null,
  };
}

export async function createLoungeSession(audio: {
  currentTrack: QueueEntry | null;
  upcoming: ReadonlyArray<{ track: QueueEntry }>;
  isPlaying: boolean;
  getPosition: () => number;
}): Promise<LoungeSnapshot> {
  const hostClientId = await waitForWebSocketClientId();
  if (!hostClientId) {
    throw new Error("Waiting for server connection. Try again in a moment.");
  }
  const queuedTracks = audio.upcoming
    .filter(({ track }) => !track.isPreview && !isAutoplayEntry(track))
    .slice(0, 100)
    .map(({ track }) => queueEntryToLoungeInput(track));
  const currentTrack =
    audio.currentTrack && !audio.currentTrack.isPreview
      ? queueEntryToLoungeInput(audio.currentTrack)
      : null;
  const { lounge } = await parseResponse(
    loungeClient.$post({
      json: {
        playback: {
          currentTrack,
          isPlaying: audio.isPlaying,
          positionMs: Math.max(0, Math.round(audio.getPosition() * 1000)),
        },
        queue: queuedTracks,
        guestQueueEnabled: true,
        guestManageQueueEnabled: false,
        hostClientId,
      },
    }),
  );
  return lounge;
}

export async function claimLoungeHost(id: string, hostClientId: string): Promise<LoungeSnapshot> {
  const { lounge } = await parseResponse(
    loungeClient[":id"].claim.$post({ param: { id }, json: { hostClientId } }),
  );
  return lounge;
}

export async function endLoungeSession(id: string) {
  await parseResponse(loungeClient[":id"].$delete({ param: { id } }));
}

export async function joinLoungeSession(id: string) {
  let clockOffsetMs = 0;
  try {
    const start = Date.now();
    const time = await parseResponse(loungeClient.time.$get());
    clockOffsetMs = time.serverTimeMs + (Date.now() - start) / 2 - Date.now();
  } catch {}
  const { lounge } = await parseResponse(loungeClient[":id"].join.$post({ param: { id } }));
  return { lounge, clockOffsetMs };
}

export async function leaveLoungeSession(id: string) {
  await parseResponse(loungeClient[":id"].leave.$post({ param: { id } }));
}

export async function patchLoungeSettings(
  id: string,
  body: {
    guestQueueEnabled?: boolean;
    guestManageQueueEnabled?: boolean;
    regenerateCode?: boolean;
  },
) {
  const { lounge } = await parseResponse(
    loungeClient[":id"].settings.$patch({ param: { id }, json: body }),
  );
  return lounge;
}

export async function kickLoungeParticipant(id: string, participantId: string) {
  const { lounge } = await parseResponse(
    loungeClient[":id"].participants[":participantId"].$delete({
      param: { id, participantId },
    }),
  );
  return lounge;
}

export async function searchLoungeLibrary(id: string, query: string, signal?: AbortSignal) {
  const data = await parseResponse(
    loungeClient[":id"].search.$get(
      {
        param: { id },
        query: { q: query, limit: "12" },
      },
      { init: signal ? { signal } : undefined },
    ),
  );
  return data.results;
}

export async function enqueueLoungeTrack(id: string, albumId: number, trackId: number) {
  const { lounge } = await parseResponse(
    loungeClient[":id"].queue.$post({
      param: { id },
      json: { albumId, trackId },
    }),
  );
  return lounge;
}

export async function removeLoungeQueueTrack(id: string, entryId: string) {
  const { lounge } = await parseResponse(
    loungeClient[":id"].queue[":entryId"].$delete({
      param: { id, entryId },
    }),
  );
  return lounge;
}

export async function reorderLoungeQueue(id: string, entryIds: string[]) {
  const { lounge } = await parseResponse(
    loungeClient[":id"].queue.reorder.$post({
      param: { id },
      json: { entryIds },
    }),
  );
  return lounge;
}

export async function enqueueLoungeTracks(
  id: string,
  tracks: { albumId: number; trackId: number }[],
) {
  return parseResponse(
    loungeClient[":id"].queue.batch.$post({
      param: { id },
      json: { tracks },
    }),
  );
}
