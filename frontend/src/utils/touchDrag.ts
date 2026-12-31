const LOCK_PX = 6;
const VELOCITY_MAX_AGE_MS = 100;
const FLICK_PX_PER_MS = 0.4;

interface TouchDragHandlers {
  axis: "x" | "y";
  /** Which way a drag may begin: 1 is right or down, -1 is left or up, 0 is either. */
  direction: 1 | -1 | 0;
  accepts?: (touch: Touch) => boolean;
  /** Return true to take hold at once, for example to catch a moving sheet. */
  onTouch?: (touch: Touch) => boolean;
  onStart: () => void;
  onMove: (distance: number, touch: Touch) => void;
  /** Velocity is in px per ms. Both are 0 when the system took the touch away. */
  onEnd: (distance: number, velocity: number, cancelled: boolean) => void;
  /** Return true if a touch that never moved was handled, so that no click follows it. */
  onTap?: (touch: Touch) => boolean;
  /** Every touch ends here, whether or not it became a drag. */
  onRelease?: () => void;
}

export const isFlick = (distance: number, velocity: number, threshold: number) =>
  Math.abs(distance) > threshold ||
  (Math.abs(velocity) > FLICK_PX_PER_MS && Math.sign(velocity) === Math.sign(distance));

const ownsTouch = (target: Element) =>
  target.closest("input, textarea, [data-drag-handle], .global-player__volume") !== null;

function hasScrolledAncestor(target: EventTarget, root: Element) {
  for (let node = target instanceof Element ? target : null; node; node = node.parentElement) {
    if (node.scrollTop > 0) return true;
    if (node === root) return false;
  }
  return false;
}

type Intent = "wait" | "lead" | "drag" | "other";

/** What a finger means so far. `lead` is too short to be sure, but heading the right way. */
function readIntent(axis: "x" | "y", direction: number, dx: number, dy: number): Intent {
  const [along, across] = axis === "x" ? [dx, Math.abs(dy)] : [dy, Math.abs(dx)];
  const toward = direction ? along * direction : Math.abs(along);
  const leads = toward > across;
  if (Math.max(Math.abs(along), across) < LOCK_PX) return leads ? "lead" : "wait";
  return leads ? "drag" : "other";
}

const touchOf = (event: TouchEvent, id: number | undefined) =>
  [...event.changedTouches].find((touch) => touch.identifier === id);

export function attachTouchDrag(node: HTMLElement, handlers: TouchDragHandlers) {
  const { axis, direction } = handlers;
  let drag: { id: number; x: number; y: number; locked: boolean } | null = null;
  let last = { distance: 0, time: 0, velocity: 0 };

  const canStart = (touch: Touch) =>
    touch.target instanceof Element &&
    !ownsTouch(touch.target) &&
    handlers.accepts?.(touch) !== false;

  const start = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (event.touches.length !== 1 || !touch || !canStart(touch)) return;
    const caught = handlers.onTouch?.(touch) ?? false;
    const pullsDown = axis === "y" && direction === 1;
    if (!caught && pullsDown && hasScrolledAncestor(touch.target, node)) return;
    drag = { id: touch.identifier, x: touch.clientX, y: touch.clientY, locked: caught };
    last = { distance: 0, time: event.timeStamp, velocity: 0 };
    if (caught) handlers.onStart();
  };

  const lock = (event: TouchEvent, touch: Touch, from: { id: number; x: number; y: number }) => {
    const read = readIntent(axis, direction, touch.clientX - from.x, touch.clientY - from.y);
    const intent = event.cancelable ? read : "other";
    // iOS starts scrolling unless the first move is cancelled.
    if (intent === "lead") event.preventDefault();
    if (intent === "other") {
      drag = null;
      handlers.onRelease?.();
    }
    if (intent !== "drag") return null;
    handlers.onStart();
    // Leaves out the few px it took to be sure, so that the page does not jump under the finger.
    const slack = (moved: number) => Math.sign(moved) * Math.min(Math.abs(moved), LOCK_PX);
    const x = from.x + slack(touch.clientX - from.x);
    const y = from.y + slack(touch.clientY - from.y);
    return { id: from.id, x, y, locked: true };
  };

  const move = (event: TouchEvent) => {
    const touch = touchOf(event, drag?.id);
    if (!drag || !touch) return;
    const held = drag.locked ? drag : lock(event, touch, drag);
    if (!held) return;
    drag = held;
    event.preventDefault();
    const distance = axis === "x" ? touch.clientX - held.x : touch.clientY - held.y;
    const elapsed = event.timeStamp - last.time;
    if (elapsed > 0) {
      const velocity = (distance - last.distance) / elapsed;
      last = { distance, time: event.timeStamp, velocity };
    }
    handlers.onMove(distance, touch);
  };

  const end = (event: TouchEvent) => {
    const touch = touchOf(event, drag?.id);
    if (!drag || !touch) return;
    const { locked } = drag;
    const done = event.type === "touchend";
    drag = null;
    if (locked) {
      const fresh = done && event.timeStamp - last.time <= VELOCITY_MAX_AGE_MS;
      handlers.onEnd(done ? last.distance : 0, fresh ? last.velocity : 0, !done);
    } else if (done && handlers.onTap?.(touch)) {
      event.preventDefault();
    }
    handlers.onRelease?.();
  };

  node.addEventListener("touchstart", start, { passive: true });
  node.addEventListener("touchmove", move, { passive: false });
  node.addEventListener("touchend", end);
  node.addEventListener("touchcancel", end);
  return () => {
    node.removeEventListener("touchstart", start);
    node.removeEventListener("touchmove", move);
    node.removeEventListener("touchend", end);
    node.removeEventListener("touchcancel", end);
  };
}
