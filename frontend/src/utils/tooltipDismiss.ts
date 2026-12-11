type DismissListener = () => void;

const listeners = new Set<DismissListener>();

export function subscribeToTooltipDismiss(listener: DismissListener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function dismissTooltips() {
  for (const listener of listeners) listener();
}
