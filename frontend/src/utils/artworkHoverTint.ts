import type { FocusEvent, PointerEvent } from "react";

const triggerTint = (card: HTMLElement) => {
  void import("./imageColors.ts").then(({ tintCardElement }) => tintCardElement(card));
};

export const artworkHoverTint = {
  onPointerEnter: (event: PointerEvent<HTMLElement>) => {
    if (event.pointerType !== "touch") triggerTint(event.currentTarget);
  },
  onFocus: (event: FocusEvent<HTMLElement>) => triggerTint(event.currentTarget),
};
