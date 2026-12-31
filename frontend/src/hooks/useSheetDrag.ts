import { useEffect, useEffectEvent, type RefObject } from "react";
import { useMediaQuery } from "./useMediaQuery.ts";
import { attachTouchDrag } from "../utils/touchDrag.ts";

const DISMISS_RATIO = 0.35;
const DISMISS_VELOCITY = 0.5;
const SETTLE_MS = 260;

/** Lets a bottom sheet follow the finger down and close. */
export function useSheetDrag(
  ref: RefObject<HTMLElement | null>,
  { enabled, onClose }: { enabled: boolean; onClose: () => void },
) {
  const close = useEffectEvent(onClose);
  const isPhone = useMediaQuery("(max-width: 767px)");

  useEffect(() => {
    const sheet = ref.current;
    if (!enabled || !isPhone || !sheet) return undefined;
    let timer: number | undefined;
    const settle = (translate: string) => {
      sheet.style.transition = `translate ${SETTLE_MS}ms var(--aurral-ease-emphasized)`;
      sheet.style.translate = translate;
    };
    const detach = attachTouchDrag(sheet, {
      axis: "y",
      direction: 1,
      onStart: () => {
        window.clearTimeout(timer);
        sheet.style.transition = "none";
        sheet.style.animation = "none";
      },
      onMove: (distance) => {
        sheet.style.translate = `0 ${Math.max(0, distance)}px`;
      },
      onEnd: (distance, velocity) => {
        const dismiss =
          distance > sheet.offsetHeight * DISMISS_RATIO || velocity > DISMISS_VELOCITY;
        settle(dismiss ? "0 100%" : "0 0");
        if (dismiss) timer = window.setTimeout(() => close(), SETTLE_MS);
      },
    });
    return () => {
      window.clearTimeout(timer);
      detach();
    };
  }, [enabled, isPhone, ref]);
}
