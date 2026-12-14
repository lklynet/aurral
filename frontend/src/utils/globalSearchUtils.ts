export const AUTOCOMPLETE_DEBOUNCE_MS = 250;
export const SUGGEST_LIMIT = 5;
export const TAG_SUGGESTIONS_LIMIT = 8;

export function isEditableTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tagName = target.tagName.toLowerCase();
  return ["input", "textarea", "select"].includes(tagName);
}
