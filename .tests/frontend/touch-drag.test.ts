import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vite-plus/test";
import { attachTouchDrag } from "../../frontend/src/utils/touchDrag.ts";

class FakeElement extends EventTarget {
  scrollTop = 0;
  parentElement = null;
  closest() {
    return null;
  }
}

beforeEach(() => void vi.stubGlobal("Element", FakeElement));
afterEach(() => void vi.unstubAllGlobals());

function touchEvent(target: EventTarget, type: string, y: number) {
  const touch = { identifier: 1, target, clientX: 0, clientY: y };
  return Object.assign(new Event(type, { cancelable: true }), {
    touches: type === "touchend" ? [] : [touch],
    changedTouches: [touch],
  });
}

function follow(path: number[], lift: "touchend" | "touchcancel" = "touchend") {
  const node = new FakeElement();
  const calls: string[] = [];
  attachTouchDrag(node as unknown as HTMLElement, {
    axis: "y",
    direction: -1,
    onStart: () => calls.push("start"),
    onMove: () => calls.push("move"),
    onEnd: () => calls.push("end"),
    onTap: () => calls.push("tap") > 0,
    onRelease: () => calls.push("release"),
  });
  const [from = 0, ...rest] = path;
  node.dispatchEvent(touchEvent(node, "touchstart", from));
  for (const y of rest) node.dispatchEvent(touchEvent(node, "touchmove", y));
  const end = touchEvent(node, lift, path.at(-1) ?? 0);
  node.dispatchEvent(end);
  return { calls, clickFollows: !end.defaultPrevented };
}

test("a touch that stays put is one tap, with no click after it", () => {
  assert.deepEqual(follow([100, 98]), { calls: ["tap", "release"], clickFollows: false });
});

test("a quick swipe counts even when the browser reports it as one move", () => {
  const ends: [number, number, boolean][] = [];
  const swipe = (lift: "touchend" | "touchcancel") => {
    const node = new FakeElement();
    attachTouchDrag(node as unknown as HTMLElement, {
      axis: "y",
      direction: -1,
      onStart: () => {},
      onMove: () => {},
      onEnd: (distance, velocity, cancelled) => ends.push([distance, velocity, cancelled]),
    });
    const at = (type: string, y: number, timeStamp: number) =>
      node.dispatchEvent(
        Object.defineProperty(touchEvent(node, type, y), "timeStamp", { value: timeStamp }),
      );
    at("touchstart", 100, 0);
    at("touchmove", 34, 20);
    at(lift, 34, 25);
  };
  swipe("touchend");
  swipe("touchcancel");
  assert.deepEqual(ends, [
    [-60, -3, false],
    [0, 0, true],
  ]);
});

test("a drag, a scroll the other way and a cancelled touch are not taps", () => {
  assert.deepEqual(follow([100, 80, 40]).calls, ["start", "move", "move", "end", "release"]);
  assert.deepEqual(follow([100, 140]).calls, ["release"]);
  assert.deepEqual(follow([100], "touchcancel").calls, ["release"]);
});
