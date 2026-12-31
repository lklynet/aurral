import { useCallback, useRef, useState } from "react";
import { nextDockFold, OPEN_DOCK } from "../utils/dockFold.ts";

export function useDockFold(pageKey: string) {
  const dock = useRef(OPEN_DOCK);
  const [foldedPage, setFoldedPage] = useState<string | null>(null);

  const updateDock = useCallback(
    (page: HTMLElement) => {
      dock.current = nextDockFold(
        dock.current,
        page.scrollTop,
        page.scrollHeight - page.clientHeight,
      );
      setFoldedPage(dock.current.folded ? pageKey : null);
    },
    [pageKey],
  );

  const unfoldDock = useCallback(() => {
    dock.current = { ...dock.current, folded: false, turn: dock.current.top };
    setFoldedPage(null);
  }, []);

  return { dockFolded: foldedPage === pageKey, updateDock, unfoldDock };
}
