import type { ReactNode } from "react";

export function collectionSectionView(
  owned: boolean,
  catalog: string | undefined,
  library: string | undefined,
) {
  return {
    catalog,
    library,
    owned: Boolean(library && (owned || !catalog)),
    empty: !catalog && !library,
  };
}

export function CollectionSectionHeading({
  catalog,
  library,
  owned,
  onChange,
  children,
}: {
  catalog?: string;
  library?: string;
  owned: boolean;
  onChange: (owned: boolean) => void;
  children?: ReactNode;
}) {
  return (
    <div className="collection-section-head">
      <h2 className="collection-section-title">
        {catalog && library ? (
          <>
            <button
              className="collection-section-choice"
              type="button"
              aria-pressed={!owned}
              onClick={() => onChange(false)}
            >
              {catalog}
            </button>
            <button
              className="collection-section-choice"
              type="button"
              aria-pressed={owned}
              onClick={() => onChange(true)}
            >
              {library}
            </button>
          </>
        ) : (
          catalog || library
        )}
      </h2>
      {children}
    </div>
  );
}
