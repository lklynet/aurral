import type { ReactNode, Ref } from "react";

export function CatalogShelf({
  children,
  ref,
}: {
  children: ReactNode;
  ref?: Ref<HTMLDivElement>;
}) {
  return (
    <div ref={ref} className="artist-discover-rail__content">
      <div className="artist-discover-rail__items">{children}</div>
    </div>
  );
}
