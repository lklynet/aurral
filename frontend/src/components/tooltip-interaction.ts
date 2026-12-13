type TooltipSource = "focus" | "pointer";

const dismissListeners = new Set<() => void>();

export function subscribeToTooltipDismiss(listener: () => void) {
  dismissListeners.add(listener);
  return () => {
    dismissListeners.delete(listener);
  };
}

export function dismissTooltips() {
  for (const listener of dismissListeners) listener();
}

export function isHoverPointer(pointerType: string) {
  return pointerType !== "touch";
}

export function createTooltipInteractionState() {
  const activeSources = new Set<TooltipSource>();
  let dismissed = false;

  const isVisible = () => !dismissed && activeSources.size > 0;

  return {
    enter(source: TooltipSource) {
      activeSources.add(source);
      dismissed = false;
      return isVisible();
    },
    leave(source: TooltipSource) {
      activeSources.delete(source);
      return isVisible();
    },
    dismiss() {
      dismissed = true;
      return false;
    },
    isVisible,
  };
}
