import { Link } from "react-router";
import type { SearchItem } from "../utils/searchNavigation";

export type LabelResultItem = Pick<
  SearchItem,
  "id" | "name" | "country" | "labelType" | "disambiguation" | "releaseCount"
>;

export default function SearchLabelResults({ labels }: { labels: LabelResultItem[] }) {
  return (
    <div className="search-label-list">
      {labels.map((label) => {
        if (!label.id) return null;
        const meta = [label.country, label.labelType, label.disambiguation]
          .filter(Boolean)
          .join(" · ");
        const releaseCount = label.releaseCount ?? 0;
        return (
          <Link key={label.id} to={`/label/${label.id}`} className="search-label-row">
            <div className="search-label-row__main">
              <span className="search-label-row__name">{label.name}</span>
              {meta ? <span className="search-label-row__meta">{meta}</span> : null}
            </div>
            {releaseCount > 0 ? (
              <span className="search-label-row__count">
                {releaseCount.toLocaleString()} {releaseCount === 1 ? "release" : "releases"}
              </span>
            ) : null}
          </Link>
        );
      })}
    </div>
  );
}
