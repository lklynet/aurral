import { useEffect, type RefObject } from "react";
import { vibrateDevice } from "../utils/browserCapabilities.ts";
import { attachTouchDrag } from "../utils/touchDrag.ts";

const MAX_PULL_PX = 28;

const pullOf = (px: number) => Math.sign(px) * MAX_PULL_PX * (1 - 1 / (Math.abs(px) / 90 + 1));

/** Lets a finger slide the selected tab along the bar, and opens the tab it is left on. */
export function useTabLens(
  gridRef: RefObject<HTMLElement | null>,
  { selected, enabled }: { selected: number; enabled: boolean },
) {
  useEffect(() => {
    gridRef.current?.style.removeProperty("--lens-at");
  }, [gridRef, selected]);

  useEffect(() => {
    const grid = gridRef.current;
    if (!grid || !enabled) return undefined;
    const tabs = [...grid.querySelectorAll<HTMLElement>(".app-mobile-nav__item")];
    let left = 0;
    let width = 1;
    let over = selected;

    const light = (index: number) => {
      tabs.forEach((tab, at) => tab.toggleAttribute("data-lit", at === index));
    };
    const release = () => {
      delete grid.dataset.held;
      grid.style.removeProperty("transform");
      light(-1);
    };

    const detach = attachTouchDrag(grid, {
      axis: "x",
      direction: 0,
      onTouch: () => {
        grid.dataset.held = "";
        return false;
      },
      onStart: () => {
        const first = tabs[0]?.getBoundingClientRect();
        left = first?.left ?? 0;
        width = first?.width || 1;
        over = selected;
        light(selected);
      },
      onMove: (_distance, touch) => {
        const wanted = (touch.clientX - left) / width - 0.5;
        const at = Math.min(Math.max(wanted, 0), tabs.length - 1);
        const pull = pullOf((wanted - at) * width);
        grid.style.setProperty("--lens-at", String(at));
        grid.style.transform = `translateX(${pull * 0.5}px) scaleX(${1 + Math.abs(pull) / grid.offsetWidth})`;
        if (Math.round(at) === over) return;
        over = Math.round(at);
        light(over);
        vibrateDevice(5);
      },
      onEnd: (_distance, _velocity, cancelled) => {
        if (cancelled || over === selected) grid.style.removeProperty("--lens-at");
        else tabs[over]?.click();
      },
      onRelease: release,
    });
    return () => {
      detach();
      release();
    };
  }, [enabled, gridRef, selected]);
}
