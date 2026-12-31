const KEPT_PAGES = 6;

const snapshots = new Map<string, { page: HTMLElement; scrollTop: number }>();

/** Keeps a still copy of a page, to show beneath the next one when it is swiped away. */
export function keepPageSnapshot(key: string, wrap: HTMLElement) {
  const page = wrap.cloneNode(true);
  if (!(page instanceof HTMLElement)) return;
  page.inert = true;
  page.classList.add("app-main-wrap--beneath");
  page.removeAttribute("data-scrolled");
  page.removeAttribute("style");
  for (const node of page.querySelectorAll<HTMLElement>("[id]")) node.removeAttribute("id");
  for (const image of page.querySelectorAll("img")) {
    // Lazy images start again in a copy. Those already loaded come straight from memory.
    if (image.complete) image.loading = "eager";
  }
  snapshots.delete(key);
  snapshots.set(key, { page, scrollTop: wrap.querySelector(".app-main")?.scrollTop ?? 0 });
  const oldest = snapshots.keys().next();
  if (snapshots.size > KEPT_PAGES && !oldest.done) snapshots.delete(oldest.value);
}

export function showPageSnapshot(key: string | undefined, wrap: HTMLElement) {
  const snapshot = key ? snapshots.get(key) : undefined;
  if (!snapshot) return null;
  wrap.before(snapshot.page);
  const main = snapshot.page.querySelector(".app-main");
  if (main) main.scrollTop = snapshot.scrollTop;
  return snapshot.page;
}
