import { useCallback, useEffect, useRef, type RefObject } from "react";

/** Shows the page title in the header once the large one has scrolled under it. */
export function useCollapsingTitle(scrollRef: RefObject<HTMLElement | null>, pageKey: string) {
  const titleRef = useRef<HTMLSpanElement>(null);

  const updateTitle = useCallback(() => {
    const title = titleRef.current;
    const header = title?.closest(".app-topbar");
    const large = scrollRef.current?.querySelector<HTMLElement>(".app-section-header__title, h1");
    // Desktop hides the compact title.
    if (!title?.offsetParent || !header) return;
    const covered = large
      ? large.getBoundingClientRect().bottom < header.getBoundingClientRect().bottom - 20
      : false;
    if (covered && large) title.textContent = large.textContent;
    title.toggleAttribute("data-shown", covered);
  }, [scrollRef]);

  useEffect(updateTitle, [pageKey, updateTitle]);

  return { titleRef, updateTitle };
}
