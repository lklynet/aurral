import { useEffect, useEffectEvent } from "react";
import { attachTouchDrag, isFlick } from "../utils/touchDrag.ts";

const SETTLE_MS = 260;
const LEAVE_MS = 200;

/** Swiping a row left removes it. Rows carry their id in `data-entry`. */
export function useSwipeToRemove(
  list: HTMLElement | null,
  { enabled, onRemove }: { enabled: boolean; onRemove: (id: string) => void },
) {
  const remove = useEffectEvent(onRemove);

  useEffect(() => {
    if (!list || !enabled) return undefined;
    let row: HTMLElement | null = null;

    const leave = async (node: HTMLElement, from: number) => {
      const duration = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : LEAVE_MS;
      const timing = { duration, easing: "ease-out", fill: "forwards" } as const;
      const height = `${node.offsetHeight}px`;
      const slide = node.animate({ translate: [`${from}px 0`, "-100% 0"] }, timing);
      await slide.finished;
      const close = node.animate(
        { height: [height, "0px"], minHeight: [height, "0px"], opacity: [1, 0] },
        timing,
      );
      await close.finished;
      remove(node.dataset.entry ?? "");
      // A song that another device keeps comes back.
      window.setTimeout(() => {
        slide.cancel();
        close.cancel();
        delete node.dataset.swiping;
      }, SETTLE_MS);
    };

    return attachTouchDrag(list, {
      axis: "x",
      direction: -1,
      accepts: (touch) => {
        const target = touch.target instanceof Element ? touch.target : null;
        row = target?.closest<HTMLElement>("[data-entry]") ?? null;
        return row !== null && row.dataset.swiping === undefined;
      },
      onStart: () => {
        if (row) row.dataset.swiping = "";
      },
      onMove: (distance) => {
        if (row) row.style.translate = `${Math.min(0, distance)}px 0`;
      },
      onEnd: (distance, velocity) => {
        const node = row;
        if (!node) return;
        const from = Math.min(0, distance);
        node.style.translate = "";
        if (from < 0 && isFlick(distance, velocity, node.offsetWidth * 0.4)) {
          void leave(node, from);
          return;
        }
        const back = node.animate(
          { translate: [`${from}px 0`, "0px 0"] },
          { duration: SETTLE_MS, easing: "ease-out" },
        );
        back.onfinish = () => delete node.dataset.swiping;
      },
    });
  }, [enabled, list]);
}
