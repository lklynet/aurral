import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";

const MOVE_MS = 440;
const TITLE_DELAY_MS = 160;
const EASING = "cubic-bezier(0.2, 0.8, 0.2, 1)";
const COVER = ".now-playing__art";
const META = ".now-playing__meta";

/** Moves the cover and title from their old places when the player changes view. Call the result first. */
export function useCoverMorph(rootRef: RefObject<HTMLElement | null>, view: string) {
  const before = useRef<{ cover: DOMRect; meta: DOMRect } | null>(null);

  const box = useCallback(
    (selector: string) => {
      const node = rootRef.current?.querySelector<HTMLElement>(selector);
      return node ? { node, rect: node.getBoundingClientRect() } : null;
    },
    [rootRef],
  );

  const remember = useCallback(() => {
    const cover = box(COVER);
    const meta = box(META);
    before.current = cover && meta ? { cover: cover.rect, meta: meta.rect } : null;
  }, [box]);

  useLayoutEffect(() => {
    const from = before.current;
    before.current = null;
    if (!from || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const cover = box(COVER);
    const meta = box(META);
    // Lyrics and the queue share one header, so nothing moves between them.
    if (!cover || !meta || cover.rect.top === from.cover.top) return;
    // The paused cover is scaled by its button, and that applies on top of this.
    const outer = cover.rect.width / cover.node.offsetWidth;
    const x = (from.cover.left - cover.rect.left) / outer;
    const y = (from.cover.top - cover.rect.top) / outer;
    const scale = from.cover.width / cover.rect.width;
    const timing = { duration: MOVE_MS, easing: EASING };
    const radius = parseFloat(getComputedStyle(cover.node).borderRadius) || 0;
    cover.node.animate(
      [
        {
          transform: `translate(${x}px, ${y}px) scale(${scale})`,
          borderRadius: `${radius / scale}px`,
        },
        { transform: "none" },
      ],
      timing,
    );
    const lift = Math.sign(from.meta.top - meta.rect.top) * 24;
    // The title waits until the cover has cleared its place.
    meta.node.animate([{ opacity: 0, translate: `0 ${lift}px` }, { opacity: 1 }], {
      duration: MOVE_MS - TITLE_DELAY_MS,
      delay: TITLE_DELAY_MS,
      easing: "ease-out",
      fill: "backwards",
    });
  }, [box, view]);

  return remember;
}
