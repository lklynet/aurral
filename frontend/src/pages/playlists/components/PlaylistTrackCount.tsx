import { Fragment, type ReactNode } from "react";
import type { playlistPlaybackCounts } from "../../../utils/trackAvailability.ts";
import { formatTrackTotal } from "../playlistPageUtils.ts";

export function PlaylistTrackCount({
  counts,
}: {
  counts: ReturnType<typeof playlistPlaybackCounts>;
}) {
  const { full, previews, unavailable } = counts;
  const total = full + previews + unavailable;
  if (total === 0) return formatTrackTotal(total);
  if (full === total) return `${formatTrackTotal(total)} in Library`;
  const previewLabel = `${previews} ${previews === 1 ? "preview" : "previews"}`;
  if (previews === total) return previewLabel;
  const labels = [
    formatTrackTotal(total),
    full > 0 && `${full} in Library`,
    previews > 0 && previewLabel,
    unavailable > 0 && `${unavailable} unavailable`,
  ];
  return joinMeta(
    labels.map(
      (label) =>
        label && (
          <span key={label} className="native-library-detail__meta-item">
            {label}
          </span>
        ),
    ),
  );
}

export function joinMeta(parts: ReactNode[]) {
  const present = parts.filter(Boolean);
  if (present.length === 0) return null;
  return present.map((part, index) => (
    <Fragment key={index}>
      {index ? " · " : null}
      {part}
    </Fragment>
  ));
}
