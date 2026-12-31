import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  type RefObject,
} from "react";
import { showPageSnapshot } from "../navigation/pageSnapshots.ts";
import { attachTouchDrag, isFlick } from "../utils/touchDrag.ts";
import { useMediaQuery } from "./useMediaQuery.ts";

const EDGE_PX = 24;
const COMMIT_RATIO = 0.35;
const SETTLE_MS = 240;
const BENEATH_SHIFT = 0.24;

/** Swiping in from the left edge slides the page away and shows the previous one beneath it. */
export function useEdgeSwipeBack(
  pageRef: RefObject<HTMLElement | null>,
  {
    enabled,
    onBack,
    pageKey,
    previousKey,
  }: {
    enabled: boolean;
    onBack: () => void;
    pageKey: string;
    previousKey: () => string | undefined;
  },
) {
  const back = useEffectEvent(onBack);
  const keyBeneath = useEffectEvent(previousKey);
  const isPhone = useMediaQuery("(max-width: 767px)");
  const beneathRef = useRef<HTMLElement | null>(null);
  const timerRef = useRef<number | undefined>(undefined);

  const reset = useCallback(() => {
    window.clearTimeout(timerRef.current);
    beneathRef.current?.remove();
    beneathRef.current = null;
    const page = pageRef.current;
    if (!page) return;
    delete page.dataset.swiping;
    page.style.removeProperty("transition");
    page.style.removeProperty("translate");
  }, [pageRef]);

  useLayoutEffect(() => reset, [pageKey, reset]);

  useEffect(() => {
    const page = pageRef.current;
    if (!enabled || !isPhone || !page) return undefined;

    const place = (x: number, transition = "none") => {
      const progress = x / page.clientWidth;
      page.style.transition = transition;
      page.style.translate = `${x}px 0`;
      const beneath = beneathRef.current;
      if (!beneath) return;
      beneath.style.transition = transition;
      beneath.style.translate = `${(progress - 1) * BENEATH_SHIFT * 100}% 0`;
      beneath.style.opacity = String(0.55 + 0.45 * progress);
    };

    let dragging = false;
    const detach = attachTouchDrag(page, {
      axis: "x",
      direction: 1,
      accepts: (touch) => touch.clientX <= EDGE_PX,
      onTouch: () => {
        // Laying out the previous page takes longer than a frame, so start before the finger moves.
        reset();
        page.dataset.swiping = "";
        beneathRef.current = showPageSnapshot(keyBeneath(), page);
        place(0);
        dragging = false;
        return false;
      },
      onStart: () => {
        dragging = true;
      },
      onRelease: () => {
        if (!dragging) reset();
      },
      onMove: (distance) => place(Math.max(0, distance)),
      onEnd: (distance, velocity) => {
        const commit = distance > 0 && isFlick(distance, velocity, page.clientWidth * COMMIT_RATIO);
        const ease = `${SETTLE_MS}ms cubic-bezier(0.2, 0.8, 0.2, 1)`;
        place(commit ? page.clientWidth : 0, `translate ${ease}, opacity ${ease}`);
        timerRef.current = window.setTimeout(() => (commit ? back() : reset()), SETTLE_MS);
      },
    });
    return () => {
      detach();
      reset();
    };
  }, [enabled, isPhone, pageRef, reset]);
}
