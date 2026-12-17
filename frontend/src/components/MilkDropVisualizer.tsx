import { useEffect, useRef, useState } from "react";
import { useAudioQueue } from "../contexts/audioQueueContext.ts";
import { useMediaQuery } from "../hooks/useMediaQuery.ts";
import { useTrackPulse } from "../hooks/useTrackPulse.ts";
import type { QueueEntry } from "../utils/audioQueue.ts";
import type { MilkDrop } from "../utils/milkdrop.ts";
import { ChevronLeft, ChevronRight } from "./icons.tsx";
import Tooltip from "./Tooltip.tsx";
import TooltipButton from "./TooltipButton.tsx";

function presetLabel(name: string) {
  const title = name.split(" - ").at(-1)?.split(" [")[0]?.trim() || name;
  return title.charAt(0).toUpperCase() + title.slice(1);
}

export function useMilkDrop(output: AudioNode | "playback" | null) {
  const [active, setActive] = useState<{ renderer: MilkDrop; name: string } | null>(null);
  useEffect(() => {
    if (!output) return;
    let cancelled = false;
    let renderer: MilkDrop | undefined;
    let context: AudioContext | undefined;
    function stop() {
      if (cancelled) return;
      cancelled = true;
      renderer?.dispose();
      void context?.close().catch(() => {});
      setActive(null);
    }
    void import("../utils/milkdrop.ts")
      .then(({ createMilkDrop }) => {
        if (cancelled) return;
        const input = output === "playback" ? new AudioContext() : output;
        if (input instanceof AudioContext) context = input;
        renderer = createMilkDrop(
          input,
          (name) => {
            if (renderer && !cancelled) setActive({ renderer, name });
          },
          stop,
        );
        void renderer.select(0);
      })
      .catch(stop);
    return stop;
  }, [output]);
  return active;
}

export function PresetControls({
  active,
}: {
  active: NonNullable<ReturnType<typeof useMilkDrop>>;
}) {
  return (
    <div className="fullscreen-player__presets fullscreen-player__chrome">
      <TooltipButton
        label="Previous preset"
        className="btn btn-ghost btn-icon"
        onClick={() => void active.renderer.select(-1)}
      >
        <ChevronLeft aria-hidden="true" />
      </TooltipButton>
      <Tooltip content={active.name} placement="top">
        <span aria-live="polite">{presetLabel(active.name)}</span>
      </Tooltip>
      <TooltipButton
        label="Next preset"
        className="btn btn-ghost btn-icon"
        onClick={() => void active.renderer.select(1)}
      >
        <ChevronRight aria-hidden="true" />
      </TooltipButton>
    </div>
  );
}

export function MilkDropVisualizer({ track }: { track: QueueEntry }) {
  const stage = useRef<HTMLDivElement>(null);
  const { isPlaying, getPosition, capturePlayback } = useAudioQueue();
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const active = useMilkDrop(reduced ? null : "playback");
  const renderer = active?.renderer;
  const [useBass, setUseBass] = useState(false);
  const pulse = useTrackPulse(track, !!renderer && isPlaying && useBass);

  useEffect(() => {
    const element = stage.current;
    if (!renderer || !element) return;
    element.append(renderer.canvas);
    const observer = new ResizeObserver(() =>
      renderer.resize(element.clientWidth, element.clientHeight),
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
      renderer.canvas.remove();
    };
  }, [renderer]);

  useEffect(() => {
    if (!renderer) return;
    const controller = new AbortController();
    const { signal } = controller;
    void renderer.listen(capturePlayback?.() ?? null, signal).then((connected) => {
      if (!signal.aborted) setUseBass(!connected);
    });
    return () => controller.abort();
  }, [renderer, capturePlayback]);

  useEffect(() => {
    if (!renderer || !isPlaying) return;
    let frame = 0;
    let last = 0;
    const tick = (now: number) => {
      if (now - last >= 1000 / 30) {
        const bass = pulse?.levels[Math.floor(getPosition() * pulse.fps)] ?? 0;
        renderer.render(useBass ? bass : undefined);
        last = now;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [renderer, getPosition, isPlaying, pulse, useBass]);

  return (
    <>
      <div
        ref={stage}
        className="fullscreen-player__visualizer fullscreen-player__milkdrop"
        aria-hidden="true"
      />
      {active && <PresetControls active={active} />}
    </>
  );
}
