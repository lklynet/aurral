import { useCallback, useState } from "react";
import { useMediaQuery } from "./useMediaQuery.ts";

export function useCatalogColumns() {
  const [columns, setColumns] = useState(6);
  const measureGrid = useCallback((grid: HTMLDivElement | null) => {
    if (!grid) return;
    const observer = new ResizeObserver(() => {
      setColumns(getComputedStyle(grid).gridTemplateColumns.split(" ").length);
    });
    observer.observe(grid);
    return () => observer.disconnect();
  }, []);
  return { columns, measureGrid };
}

export function useArtistReleaseShelf() {
  const { columns, measureGrid } = useCatalogColumns();
  const phone = useMediaQuery("(max-width: 767px)");
  return [measureGrid, phone ? 12 : columns] as const;
}
