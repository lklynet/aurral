import "./tv.css";

/** Back closes whatever Escape would. When nothing takes it, the app steps aside. */
function handleBack(event: Event) {
  const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  if (!(document.activeElement ?? document.body).dispatchEvent(escape)) event.preventDefault();
}

const isStop = (element: HTMLElement) =>
  element.checkVisibility() && !element.matches(":disabled, [inert] *");

/** WebView moves the remote between buttons itself, but it can't leave a field with text in it. */
function leaveField(event: KeyboardEvent) {
  const field = event.target;
  if (!(field instanceof HTMLInputElement) || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
  const stops = [...document.querySelectorAll<HTMLElement>("input, button, a[href]")].filter(
    isStop,
  );
  event.preventDefault();
  stops[stops.indexOf(field) + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
}

export function startTv() {
  document.documentElement.dataset.tv = "";
  window.addEventListener("aurral:back", handleBack);
  window.addEventListener("keydown", leaveField);
}
