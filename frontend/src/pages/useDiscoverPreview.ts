import { useEffect, useRef, useState } from "react";
import { useAudioQueue } from "../contexts/audioQueueContext";
import { useLounge } from "../contexts/LoungeContext";
import { useToast } from "../contexts/ToastContext";
import { getArtistPreview } from "../utils/api/endpoints/artists";
import { normalizePreviewTrack } from "../utils/audioQueue";

export function useDiscoverPreview() {
  const { preview, currentTrack } = useAudioQueue();
  const { showInfo } = useToast();
  const request = useRef<AbortController | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const active = preview?.active ? currentTrack?.artistMbid : null;

  const { lounge } = useLounge();
  const available = Boolean(preview) && !lounge;
  useEffect(() => () => request.current?.abort(), [currentTrack?.entryId, available]);

  async function toggle(id: string, name: string) {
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
      const { tracks } = await getArtistPreview(id, name, { signal: controller.signal });
      controller.signal.throwIfAborted();
      const track = tracks.find((item) => item.preview_url);
      if (track) preview.start(normalizePreviewTrack(track, name, { artistMbid: id }));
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
