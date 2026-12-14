import { ArrowLeft, ArrowRight } from "./icons";
import TooltipButton from "./TooltipButton";
import { Select } from "./Select";
import { paginationPages, paginationRange } from "../utils/pagination.ts";

type NumberedPaginationOptions = {
  total: number | null;
  pageSize: number;
  pageSizes: readonly number[];
  onPageSize: (size: number) => void;
};

function PaginationSizeControl({
  numbered,
  page,
}: {
  numbered: NumberedPaginationOptions;
  page: number;
}) {
  return (
    <div className="native-library-pagination__group">
      {numbered.pageSizes.length > 1 && (
        <div className="native-library-pagination__size">
          Items per page
          <Select
            className=""
            aria-label="Items per page"
            value={numbered.pageSize}
            options={numbered.pageSizes.map((size) => ({ value: size, label: String(size) }))}
            onChange={numbered.onPageSize}
          />
        </div>
      )}
      {numbered.total !== null && (
        <span>{paginationRange(page, numbered.pageSize, numbered.total)}</span>
      )}
    </div>
  );
}

export default function Pagination({
  page,
  pageCount,
  hasMore = false,
  label,
  onChange,
  numbered,
}: {
  page: number;
  pageCount: number;
  hasMore?: boolean;
  label: string;
  onChange: (page: number) => void;
  numbered?: NumberedPaginationOptions;
}) {
  if (!numbered && pageCount <= 1 && !hasMore) return null;
  return (
    <nav
      className={
        numbered
          ? "native-library-pagination native-library-pagination--numbered"
          : "native-library-pagination"
      }
      aria-label={label}
    >
      {numbered && <PaginationSizeControl numbered={numbered} page={page} />}
      <div className="native-library-pagination__group">
        <TooltipButton
          className="native-library-icon-button"
          onClick={() => onChange(page - 1)}
          disabled={page <= 1}
          label="Previous page"
          aria-label="Previous page"
        >
          <ArrowLeft aria-hidden="true" />
        </TooltipButton>
        {numbered ? (
          <div className="native-library-pagination__pages">
            {paginationPages(page, pageCount).map((entry, index) =>
              entry === "gap" ? (
                <span key={`gap-${index}`} aria-hidden="true">
                  …
                </span>
              ) : (
                <button
                  key={entry}
                  type="button"
                  className={`native-library-icon-button${entry === page ? " is-active" : ""}`}
                  aria-current={entry === page ? "page" : undefined}
                  aria-label={`Page ${entry}`}
                  onClick={() => onChange(entry)}
                >
                  {entry}
                </button>
              ),
            )}
          </div>
        ) : (
          <span>{hasMore ? `Page ${page}` : `Page ${page} of ${pageCount}`}</span>
        )}
        <TooltipButton
          className="native-library-icon-button"
          onClick={() => onChange(page + 1)}
          disabled={page >= pageCount && !hasMore}
          label="Next page"
          aria-label="Next page"
        >
          <ArrowRight aria-hidden="true" />
        </TooltipButton>
      </div>
    </nav>
  );
}
