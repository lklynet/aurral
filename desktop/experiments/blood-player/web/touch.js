const { PointerEvent, WheelEvent, document } = globalThis;
const surface = document.querySelector("#surface");
surface.addEventListener("contextmenu", (e) => {
  if (e.target.tagName !== "INPUT") e.preventDefault();
});
let touch;
surface.addEventListener(
  "pointerdown",
  (e) => {
    if (e.pointerType === "touch" && e.isPrimary && e.target.tagName !== "INPUT")
      touch = { id: e.pointerId, x: e.clientX, y: e.clientY, scroll: false };
  },
  true,
);
surface.addEventListener(
  "pointermove",
  (e) => {
    if (e.pointerId !== touch?.id) return;
    const dy = touch.y - e.clientY;
    if (!touch.scroll) {
      if (Math.abs(dy) < 8 || Math.abs(dy) < Math.abs(e.clientX - touch.x)) return;
      touch.scroll = true;
      surface.dispatchEvent(new PointerEvent("pointercancel", { pointerId: e.pointerId }));
    }
    e.stopImmediatePropagation();
    touch.y = e.clientY;
    surface.dispatchEvent(
      new WheelEvent("wheel", { clientX: touch.x, clientY: e.clientY, deltaY: dy }),
    );
  },
  true,
);
function release(e) {
  if (e.isTrusted && e.pointerId === touch?.id) touch = undefined;
}
surface.addEventListener("pointerup", release);
surface.addEventListener("pointercancel", release);
