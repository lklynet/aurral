import { useEffect, useRef, useState } from "react";
import { useAudioQueue } from "../contexts/audioQueueContext";
import { useLounge } from "../contexts/LoungeContext";
import { useToast } from "../contexts/ToastContext";
import { getArtistPreview, getReleaseGroupTracks } from "../utils/api/endpoints/artists";
import { normalizePreviewTrack } from "../utils/audioQueue";
import type { CatalogFavorite } from "../hooks/useCatalogFavorites";
import { queryClient } from "../queryClient";
import { browsePlaylistQueryOptions } from "../queryOptions";
import { useAuth } from "../contexts/AuthContext";
import { catalogIdentity } from "../../../lib/catalogFavorite.ts";

export const previewId = (item: CatalogFavorite) =>
  item.kind === "artist" ? item.id : "preview:" + catalogIdentity(item);

async function loadPreview(item: CatalogFavorite, signal: AbortSignal, userId: number | undefined) {
  const id = previewId(item);
  if (item.kind === "artist") {
    const { tracks } = await getArtistPreview(item.id, item.name, { signal });
    const track = tracks.find((t) => t.preview_url);
    return track && normalizePreviewTrack(track, item.name, { artistMbid: item.id });
  }
  if (item.kind === "album") {
    const tracks = await getReleaseGroupTracks(item.id, { signal });
    const track = tracks.find((t) => t.preview_url);
    return (
      track &&
      normalizePreviewTrack(
        { id, title: track.title || track.trackName, preview_url: track.preview_url },
        item.artistName,
        {
          artistMbid: item.artistId,
          albumMbid: item.id,
          album: item.name,
          trackMbid: track.mbid,
          durationMs: track.length,
        },
      )
    );
  }
  const playlist = await queryClient.fetchQuery(
    browsePlaylistQueryOptions(userId, item.provider, item.id),
  );
  const track = playlist.tracks.find((t) => t.preview_url);
  return track && normalizePreviewTrack({ ...track, id, title: track.trackName }, track.artistName);
}

export function useDiscoverPreview() {
  const { user } = useAuth();
  const { preview, currentTrack } = useAudioQueue();
  const { showInfo } = useToast();
  const request = useRef<AbortController | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const source =
    typeof currentTrack?.id === "string" && currentTrack.id.startsWith("preview:")
      ? currentTrack.id
      : currentTrack?.artistMbid;
  const active = preview?.active ? source : null;

  const { lounge } = useLounge();
  const available = Boolean(preview) && !lounge;
  useEffect(() => () => request.current?.abort(), [currentTrack?.entryId, available]);

  async function toggle(item: CatalogFavorite) {
    const id = previewId(item);
    const name = item.name;
    request.current?.abort();
    if (!preview) return;
    if (pending === id) return;
    if (active === id) {
      preview.end();
      return;
    }

    const controller = new AbortController();
    request.current = controller;
    setPending(id);
    try {
      const track = await loadPreview(item, controller.signal, user?.id);
      controller.signal.throwIfAborted();
      if (track) preview.start(track);
      else showInfo(`No preview available for ${name}`);
    } catch {
      if (!controller.signal.aborted) showInfo(`Couldn’t load a preview for ${name}`);
    } finally {
      if (request.current === controller) {
        request.current = null;
        setPending(null);
      }
    }
  }

  return { available, id: pending ?? active, loading: pending !== null, toggle };
}
