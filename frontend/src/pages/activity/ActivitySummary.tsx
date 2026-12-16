import { useState } from "react";
import type { ActivityRequest } from "../../../../lib/activity.ts";
import { Check, Music, SoundWave } from "../../components/icons";
import { buildAuthenticatedApiUrl } from "../../utils/api/core.ts";
import type { Snapshot } from "./activityData";

export function Cover({
  item,
}: {
  item: { albumMbid?: string | null; libraryAlbumId?: string | null; artworkUrl?: string | null };
}) {
  const [failed, setFailed] = useState<string>();
  let src = item.artworkUrl;
  if (!src && item.albumMbid)
    src = buildAuthenticatedApiUrl(
      `/artists/release-group/${encodeURIComponent(item.albumMbid)}/cover/image`,
    );
  if (!src && item.libraryAlbumId)
    src = buildAuthenticatedApiUrl(`/library/albums/${item.libraryAlbumId}/cover`, { w: 96 });
  return (
    <span className="activity-cover">
      {src && failed !== src ? (
        <img loading="lazy" alt="" src={src} onError={() => setFailed(src)} />
      ) : (
        <Music aria-hidden="true" />
      )}
    </span>
  );
}

export function Label({
  title,
  subtitle,
  reason,
}: {
  title: string;
  subtitle?: string | null;
  reason?: string | null;
}) {
  return (
    <span className="activity-label">
      <strong>{title}</strong>
      {subtitle && <small>{subtitle}</small>}
      {reason && <span className="activity-reason">{reason}</span>}
    </span>
  );
}

export function Line({ percent }: { percent: number }) {
  return (
    <span className="activity-line">
      <span style={{ width: percent + "%" }} />
    </span>
  );
}

export function activityResult(item: ActivityRequest) {
  if (item.status === "completed" && item.kind === "track_download")
    return (
      <span className="activity-added">
        <Check />
        {item.upgrade ? "Upgraded" : "Added"}
      </span>
    );
  if (item.status === "blocked") return "Review";
  if (item.status === "processing" && item.progress != null)
    return (
      <>
        {item.progress}%
        <Line percent={item.progress} />
      </>
    );
  if (item.status === "failed") return item.statusLabel === "Not found" ? "Not found" : "Failed";
  return item.statusLabel || item.status;
}

function AudioAnalysisRow({
  completed,
  total,
  paused,
  waitingForResources,
}: NonNullable<Snapshot["analysis"]>) {
  const percent = (completed / total) * 100;
  const count = `${completed.toLocaleString()} of ${total.toLocaleString()} files`;
  return (
    <div className="activity-item">
      <span className="activity-cover activity-analysis">
        <SoundWave aria-hidden="true" />
      </span>
      <span className="activity-label">
        <strong>Audio analysis</strong>
        <small>{count}</small>
        {paused && <small>Paused during playback</small>}
        {waitingForResources && <small>Waiting for system resources</small>}
      </span>
      <span
        className="activity-result"
        role="progressbar"
        aria-label="Audio analysis"
        aria-valuenow={completed}
        aria-valuemax={total}
        aria-valuetext={count}
      >
        {percent > 0 && percent < 1 ? "<1" : Math.floor(percent)}%
        <Line percent={percent} />
      </span>
    </div>
  );
}

export function BackgroundActivity({
  data,
  showImports = true,
}: {
  data: Snapshot;
  showImports?: boolean;
}) {
  const { imports, analysis } = data;
  return (
    <>
      {showImports && imports && (
        <div className="activity-item">
          <Label
            title={imports.name}
            subtitle={
              imports.total === 1 ? "Preparing playlist" : `Preparing ${imports.total} playlists`
            }
          />
        </div>
      )}
      {analysis && <AudioAnalysisRow {...analysis} />}
    </>
  );
}
