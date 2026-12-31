import { useEffect, useEffectEvent, type RefObject } from "react";
import { attachTouchDrag, isFlick } from "../utils/touchDrag.ts";

const OUT_MS = 130;
const IN_MS = 240;

/** Swiping sideways on `selector` changes the song: left for the next one, right for the previous. */
export function useTrackSwipe(
  rootRef: RefObject<HTMLElement | null>,
  {
    selector,
    enabled,
    onNext,
    onPrevious,
  }: { selector: string; enabled: boolean; onNext: () => void; onPrevious: () => void },
) {
  const change = useEffectEvent((next: boolean) => (next ? onNext() : onPrevious()));

  useEffect(() => {
    const root = rootRef.current;
    if (!enabled || !root) return undefined;
    let node: HTMLElement | null = null;
    let running: Animation | undefined;

    const slide = (from: number, to: number, duration: number, done?: () => void) => {
      if (!node) return;
      const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
      const frame = (x: number) => ({
        translate: `${x}px 0`,
        opacity: Math.max(0, 1 - Math.abs(x) / reach()),
      });
      running = node.animate([frame(from), frame(to)], {
        duration: reduced ? 0 : duration,
        easing: to ? "ease-in" : "cubic-bezier(0.2, 0.8, 0.2, 1)",
      });
      running.onfinish = done ?? null;
    };
    const reach = () => (node?.offsetWidth ?? 1) * 0.6;
    const place = (x: number) => {
      if (!node) return;
      node.style.translate = x ? `${x}px 0` : "";
      node.style.opacity = x ? String(Math.max(0, 1 - Math.abs(x) / reach())) : "";
    };

    const detach = attachTouchDrag(root, {
      axis: "x",
      direction: 0,
      accepts: (touch) => touch.target instanceof Element && !!touch.target.closest(selector),
      onStart: () => {
        running?.cancel();
        const target = root.querySelector<HTMLElement>(selector);
        node = target?.querySelector<HTMLElement>("[data-track-slide]") ?? target;
      },
      onMove: place,
      onEnd: (distance, velocity) => {
        place(0);
        if (!isFlick(distance, velocity, reach() * 0.45)) {
          slide(distance, 0, IN_MS);
          return;
        }
        const away = Math.sign(distance) * reach();
        slide(distance, away, OUT_MS, () => {
          change(distance < 0);
          slide(-away * 0.6, 0, IN_MS);
        });
      },
    });
    return () => {
      detach();
      running?.cancel();
    };
  }, [enabled, rootRef, selector]);
}
