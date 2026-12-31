const FOLD_AFTER_PX = 56;
const UNFOLD_AFTER_PX = 24;
const TOP_PX = 8;
const SHORT_PAGE_PX = 160;
// Restoring a scroll position moves further in one step than a finger does.
const JUMP_PX = 100;

/** `turn` is the furthest point reached against the way that would change the bar. */
export interface DockFold {
  folded: boolean;
  top: number;
  turn: number;
}

export const OPEN_DOCK: DockFold = { folded: false, top: 0, turn: 0 };

/** Folds the bottom bar on the way down a page and opens it on the way back up. */
export function nextDockFold(dock: DockFold, scrollTop: number, scrollRange: number): DockFold {
  // iOS scrolls past both ends and springs back, which is not a change of direction.
  const top = Math.min(Math.max(scrollTop, 0), scrollRange);
  if (scrollRange < SHORT_PAGE_PX || top < TOP_PX) return { folded: false, top, turn: top };
  if (Math.abs(top - dock.top) > JUMP_PX) return { ...dock, top, turn: top };
  const turn = dock.folded ? Math.max(dock.turn, top) : Math.min(dock.turn, top);
  const changes = dock.folded ? turn - top > UNFOLD_AFTER_PX : top - turn > FOLD_AFTER_PX;
  return changes ? { folded: !dock.folded, top, turn: top } : { ...dock, top, turn };
}
