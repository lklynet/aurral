import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  useAudioQueue,
  useAudioVolume,
  useAudioOutput,
  useAudioConnect,
} from "../contexts/audioQueueContext";
import { useToast } from "../contexts/ToastContext";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core";
import { getArtistPreview } from "../utils/api/endpoints/artists";

type Sample = { id: string; name: string };

export function useDiscoverPreview() {
  const { isPlaying, isStarting, currentTrack, togglePlayPause } = useAudioQueue();
  const { volume, muted } = useAudioVolume();
  const { selectedSinkId } = useAudioOutput();
  const { isControllingRemote } = useAudioConnect();
  const { showInfo } = useToast();
  const [sample, setSample] = useState<Sample | null>(null);
  const [loading, setLoading] = useState(false);
  const audio = useRef<HTMLAudioElement | null>(null);
  const resume = useRef<string | null>(null);
  const playing = isPlaying || isStarting;
  const entryId = currentTrack?.entryId;

  const restore = useEffectEvent(() => {
    if (resume.current && entryId === resume.current && !playing && !isControllingRemote) {
      togglePlayPause();
    }
    resume.current = null;
  });

  const active = sample !== null;
  useEffect(() => {
    if (!active) return;
    return () => restore();
  }, [active]);

  if (sample && playing && !isControllingRemote) setSample(null);

  const setLevels = useEffectEvent((element: HTMLAudioElement) => {
    element.volume = volume;
    element.muted = muted;
  });
  useEffect(() => {
    if (audio.current) setLevels(audio.current);
  }, [muted, volume]);

  useEffect(() => {
    if (!sample) return;
    const controller = new AbortController();
    const { signal } = controller;
    const element = new Audio();
    audio.current = element;
    const finish = () => setSample(null);
    const unavailable = () => {
      if (signal.aborted) return;
      showInfo(`No preview available for ${sample.name}`);
      finish();
    };
    element.addEventListener("ended", finish, { signal });
    element.addEventListener("error", unavailable, { signal });
    const load = async () => {
      const { tracks } = await getArtistPreview(sample.id, sample.name, { signal });
      const url = tracks.find((track) => track.preview_url)?.preview_url;
      if (!url) return unavailable();
      signal.throwIfAborted();
      if (selectedSinkId) await element.setSinkId(selectedSinkId);
      signal.throwIfAborted();
      setLevels(element);
      element.src = resolveAuthenticatedApiAssetUrl(url);
      await element.play();
      signal.throwIfAborted();
      setLoading(false);
    };
    void load().catch(unavailable);
    return () => {
      controller.abort();
      element.pause();
      element.removeAttribute("src");
      element.load();
      audio.current = null;
    };
  }, [sample, selectedSinkId, showInfo]);

  function toggle(id: string, name: string) {
    if (sample?.id === id) {
      setSample(null);
      return;
    }
    if (playing && entryId && !isControllingRemote) {
      resume.current = entryId;
      togglePlayPause();
    }
    setLoading(true);
    setSample({ id, name });
  }

  return { id: sample?.id, loading, toggle };
}
