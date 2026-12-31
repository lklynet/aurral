import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { attachTouchDrag } from "../utils/touchDrag.ts";

const STIFFNESS = 340;
const DAMPING = 34;
const FLING_SECONDS = 0.18;
const CORNER_PX = 40;
const PRIME_MS = 400;

type Box = { left: number; top: number; width: number; height: number };
type Geometry = { mini: Box; miniArt: Box | null; art: HTMLElement | null; artBox: Box | null };

const MINI_OPEN = ".global-player__mini-open";

const opensPlayer = ({ target }: Touch) =>
  target instanceof Element && target.closest(MINI_OPEN) !== null;

const mix = (from: number, to: number, amount: number) => from + (to - from) * amount;
const clamp = (value: number) => Math.min(1, Math.max(0, value));
const boxOf = (node: Element): Box => node.getBoundingClientRect();
const MORPH_PROPERTIES = [
  "--morph-y",
  "--morph-content-y",
  "--morph-content",
  "clip-path",
  "opacity",
];

function clearStyles(sheet: HTMLElement) {
  delete sheet.dataset.morph;
  sheet.parentElement?.style.removeProperty("--morph");
  sheet.parentElement?.style.removeProperty("pointer-events");
  for (const name of MORPH_PROPERTIES) sheet.style.removeProperty(name);
  const art = sheet.querySelector<HTMLElement>(".now-playing__art");
  art?.style.removeProperty("transform");
  art?.style.removeProperty("border-radius");
}

function measure(sheet: HTMLElement, bar: HTMLElement | null): Geometry | null {
  const mini = bar?.querySelector(".global-player__mini");
  if (!mini) return null;
  clearStyles(sheet);
  const miniArt = mini.querySelector(".global-player__art");
  const art = sheet.querySelector<HTMLElement>(".now-playing__art");
  const thumbnail = miniArt?.querySelector("img")?.currentSrc;
  // The large cover may still be loading, so the thumbnail stands in while it grows.
  if (art && thumbnail) art.style.backgroundImage = `url(${JSON.stringify(thumbnail)})`;
  return {
    mini: boxOf(mini),
    miniArt: miniArt ? boxOf(miniArt) : null,
    art,
    artBox: art ? boxOf(art) : null,
  };
}

function paint(sheet: HTMLElement, { mini, miniArt, art, artBox }: Geometry, amount: number) {
  const top = mix(mini.top, 0, amount);
  const side = mix(mini.left, 0, clamp(amount * 1.6));
  const bottom = mix(window.innerHeight - mini.top - mini.height, 0, clamp(amount * 1.6));
  const corner = mix(mini.height / 2, CORNER_PX, amount) * clamp((1 - amount) / 0.08);
  sheet.dataset.morph = "";
  sheet.style.clipPath = `inset(${top}px ${side}px ${bottom}px round ${corner}px)`;
  sheet.style.opacity = String(clamp(amount / 0.12));
  sheet.parentElement?.style.setProperty("--morph", String(amount));
  sheet.parentElement?.style.setProperty("pointer-events", amount ? "auto" : "none");
  sheet.style.setProperty("--morph-y", `${top}px`);
  sheet.style.setProperty("--morph-content", String(clamp((amount - 0.3) / 0.45)));
  sheet.style.setProperty("--morph-content-y", `${top}px`);
  if (!art || !artBox || !miniArt) return;
  const scale = mix(miniArt.width / artBox.width, 1, amount);
  const x = mix(miniArt.left, artBox.left, amount) - artBox.left;
  const y = mix(miniArt.top, artBox.top, amount) - artBox.top;
  // The cover rests smaller while paused, and that scale applies on top of this one.
  const rest = artBox.width / art.offsetWidth;
  art.style.transform = `translate3d(${x / rest}px, ${y / rest}px, 0) scale(${scale})`;
  // Everything below the cover stays attached to its bottom edge.
  sheet.style.setProperty("--morph-content-y", `${y + artBox.height * (scale - 1)}px`);
  art.style.borderRadius = `${12 / scale}px`;
}

/** Grows the mini player into the full player, following the finger or a spring. */
export function usePlayerMorph(
  sheetRef: RefObject<HTMLElement | null>,
  open: boolean,
  setOpen: (open: boolean) => void,
) {
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  const barRef = useRef<HTMLDivElement>(null);
  const geometry = useRef<Geometry | null>(null);
  const state = useRef({ amount: 0, velocity: 0, target: 0, frame: 0, held: false });
  const primed = useRef(0);

  const render = useCallback(() => {
    const sheet = sheetRef.current;
    if (sheet && geometry.current) paint(sheet, geometry.current, state.current.amount);
  }, [sheetRef]);

  const finish = useCallback(() => {
    const now = state.current;
    now.amount = now.target;
    now.velocity = 0;
    now.frame = 0;
    geometry.current = null;
    if (now.target === 0) setMounted(false);
    else if (sheetRef.current) clearStyles(sheetRef.current);
  }, [sheetRef]);

  const settle = useCallback(
    (target: number) => {
      const now = state.current;
      now.target = target;
      now.held = false;
      const sheet = sheetRef.current;
      if (now.frame || !sheet) return;
      if (now.amount === target) return finish();
      geometry.current ??= measure(sheet, barRef.current);
      if (!geometry.current || matchMedia("(prefers-reduced-motion: reduce)").matches) {
        finish();
        return;
      }
      render();
      let previous = performance.now();
      const step = (time: number) => {
        // Small fixed steps keep the spring stable when a frame is late.
        let left = Math.min(0.064, Math.max(0, time - previous) / 1000);
        previous = time;
        while (left > 0) {
          const slice = Math.min(left, 0.004);
          now.velocity += ((now.target - now.amount) * STIFFNESS - now.velocity * DAMPING) * slice;
          now.amount += now.velocity * slice;
          left -= slice;
        }
        const past = now.target === 1 ? now.amount >= 1 : now.amount <= 0;
        if (past || (Math.abs(now.target - now.amount) < 0.001 && Math.abs(now.velocity) < 0.01)) {
          finish();
          return;
        }
        render();
        now.frame = requestAnimationFrame(step);
      };
      now.frame = requestAnimationFrame(step);
    },
    [finish, render, sheetRef],
  );

  const hold = useCallback(() => {
    const now = state.current;
    cancelAnimationFrame(now.frame);
    now.frame = 0;
    now.held = true;
    now.velocity = 0;
    if (sheetRef.current) geometry.current ??= measure(sheetRef.current, barRef.current);
    else setMounted(true);
  }, [sheetRef]);

  const dragHandlers = useCallback(
    (direction: 1 | -1) => {
      let from = 0;
      const travel = () => geometry.current?.mini.top || window.innerHeight;
      return {
        axis: "y" as const,
        direction,
        onTouch: (touch: Touch) => {
          if (direction === -1 && opensPlayer(touch)) {
            // Building the player takes longer than a frame, so start before the finger moves.
            window.clearTimeout(primed.current);
            primed.current = -1;
            setMounted(true);
          }
          return state.current.frame !== 0;
        },
        // iOS sends no click when the page changes under the finger, as it does in onTouch.
        onTap: (touch: Touch) => {
          const opens = direction === -1 && opensPlayer(touch);
          if (opens) setOpen(true);
          return opens;
        },
        onRelease: () => {
          if (primed.current !== -1) return;
          primed.current = window.setTimeout(() => {
            primed.current = 0;
            const now = state.current;
            if (!now.held && !now.frame && now.target === 0) setMounted(false);
          }, PRIME_MS);
        },
        onStart: () => {
          hold();
          from = state.current.amount;
        },
        onMove: (distance: number) => {
          state.current.amount = clamp(from - distance / travel());
          render();
        },
        onEnd: (_distance: number, velocity: number) => {
          const now = state.current;
          now.velocity = (-velocity * 1000) / travel();
          const landing = now.amount + now.velocity * FLING_SECONDS;
          const next = landing > (direction === 1 ? 0.7 : 0.3);
          setOpen(next);
          settle(next ? 1 : 0);
        },
      };
    },
    [hold, render, setOpen, settle],
  );

  useLayoutEffect(() => {
    if (!mounted || !sheetRef.current) return;
    geometry.current = measure(sheetRef.current, barRef.current);
    render();
    const now = state.current;
    const detach = attachTouchDrag(sheetRef.current, dragHandlers(1));
    return () => {
      detach();
      cancelAnimationFrame(now.frame);
      now.frame = 0;
    };
  }, [dragHandlers, mounted, render, sheetRef]);

  useEffect(() => {
    const now = state.current;
    const waiting = !open && primed.current !== 0 && now.amount === 0;
    if (mounted && !now.held && !waiting) settle(open ? 1 : 0);
  }, [mounted, open, settle]);

  return { mounted, barRef, dragHandlers };
}

export function useMiniPlayerDrag(
  { barRef, dragHandlers }: Pick<ReturnType<typeof usePlayerMorph>, "barRef" | "dragHandlers">,
  mode: "mobile" | "floating" | "docked",
  track: object | null,
) {
  const enabled = mode === "mobile" && track !== null;
  useEffect(() => {
    if (!enabled || !barRef.current) return undefined;
    return attachTouchDrag(barRef.current, dragHandlers(-1));
  }, [barRef, dragHandlers, enabled]);
}
