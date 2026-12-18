export const AUTOCOMPLETE_DEBOUNCE_MS = 250;
export const SUGGEST_LIMIT = 5;
export const TAG_SUGGESTIONS_LIMIT = 8;

const OUTSIDE_DISMISS_IGNORE_SELECTOR =
  '[role="menu"], [role="dialog"], .app-toast-container, .popup-backdrop';

interface OutsideElement {
  closest: (selector: string) => unknown;
  matches?: (selector: string) => boolean;
}

const isOutsideElement = (value: unknown): value is OutsideElement =>
  value !== null &&
  typeof value === "object" &&
  "closest" in value &&
  typeof value.closest === "function";

interface MatchableElement {
  matches: (selector: string) => boolean;
}

const isMatchableElement = (value: unknown): value is MatchableElement =>
  value !== null &&
  typeof value === "object" &&
  "matches" in value &&
  typeof value.matches === "function";

const matchesIgnoreSelector = (value: unknown) =>
  isMatchableElement(value) && Boolean(value.matches(OUTSIDE_DISMISS_IGNORE_SELECTOR));

export function isOutsideSearchEvent(
  event: { target: EventTarget | null; composedPath?: () => EventTarget[] },
  container: EventTarget | null,
) {
  if (!container || !isOutsideElement(event.target)) return false;
  const path = typeof event.composedPath === "function" ? event.composedPath() : [];
  if (path.includes(container)) return false;
  if (path.some(matchesIgnoreSelector)) return false;
  return !event.target.closest(OUTSIDE_DISMISS_IGNORE_SELECTOR);
}

export function isEditableTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tagName = target.tagName.toLowerCase();
  return ["input", "textarea", "select"].includes(tagName);
}
