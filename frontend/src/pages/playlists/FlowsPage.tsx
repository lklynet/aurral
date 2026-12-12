import "./Flows.css";
import { usePlaylistArtwork } from "../../hooks/usePlaylistArtwork.ts";
import { useState } from "react";
import { FlowPlaylistCard } from "../../components/PlaylistCard";
import { useCatalogPlayback } from "../../hooks/useCatalogPlayback";
import { Clock, Download, Plus, RefreshCw } from "../../components/icons";
import { SkeletonMusicCard, SkeletonStatus } from "../../components/Skeletons";
import { useAuth } from "../../contexts/AuthContext";
import { useDocumentTitle } from "../../hooks/useDocumentTitle";
import { describeFlowRecipe, formatFlowSchedule } from "./flowPageUtils";
import { getFlowActivity } from "./playlistPageUtils";
import { usePlaylistStatus } from "./usePlaylistStatus";
import type { Flow } from "../../utils/playlistStats.ts";
import { FlowStarters, NewFlowModal } from "./FlowStarters.tsx";

function getFlowActivityIcon(phase: string) {
  if (phase === "downloading") return Download;
  if (phase === "queued") return Clock;
  return RefreshCw;
}

export default function FlowsPage() {
  useDocumentTitle("Flows");
  const { user } = useAuth();
  const { status, loading, error, fetchStatus, getPlaylistStats, flows } = usePlaylistStatus();
  const { artworkUrlFor } = usePlaylistArtwork();
  const playbackFor = useCatalogPlayback();
  const [newFlowOpen, setNewFlowOpen] = useState(false);

  const renderStatus = (flow: Flow) => {
    const stats = getPlaylistStats(flow.id);
    const activity = getFlowActivity({ flow, status, stats });
    if (activity) {
      const Icon = getFlowActivityIcon(activity.phase);
      return (
        <>
          <Icon aria-hidden="true" />
          {activity.message}
        </>
      );
    }
    if (flow.enabled !== true) return "Off";
    const missing = Number(stats.failed || 0);
    if (missing > 0) return <span className="flows-list__warning">{missing} missing</span>;
    return formatFlowSchedule(flow.scheduleDays, flow.scheduleTime);
  };

  const renderContent = () => {
    if (loading && !status) {
      return (
        <SkeletonStatus label="Loading flows">
          <ul className="flows-list">
            {[0, 1, 2].map((index) => (
              <li key={index}>
                <SkeletonMusicCard kind="playlist" row index={index} />
              </li>
            ))}
          </ul>
        </SkeletonStatus>
      );
    }
    if (error && !status) {
      return (
        <div className="native-library-state" role="alert">
          <strong>Couldn&apos;t load flows</strong>
          <span>Aurral didn&apos;t answer. Check that the server is running.</span>
          <button type="button" className="native-library-state__action" onClick={fetchStatus}>
            Try again
          </button>
        </div>
      );
    }
    if (flows.length === 0) {
      return (
        <>
          <p className="flows-page__intro">
            Playlists that refresh themselves on a schedule. Pick one to start. You can change
            anything later.
          </p>
          <FlowStarters />
        </>
      );
    }
    return (
      <ul className="flows-list" aria-label="Flows">
        {flows.map((flow) => (
          <li key={flow.id} className={flow.enabled ? undefined : "is-off"}>
            <FlowPlaylistCard
              flow={flow}
              stats={status?.flowStats[flow.id]}
              playbackFor={playbackFor}
              artworkUrl={artworkUrlFor(flow.id)}
              context={{
                recipe: [
                  flow.ownerUsername && flow.ownerUsername !== user?.username
                    ? flow.ownerUsername
                    : null,
                  describeFlowRecipe(flow),
                ]
                  .filter(Boolean)
                  .join(" · "),
                status: renderStatus(flow),
              }}
            />
          </li>
        ))}
      </ul>
    );
  };

  return (
    <div className="library-page native-library-page playlist-page">
      <header className="native-library-header">
        <div className="native-library-title-row">
          <div className="native-library-title">
            <h1 className="page-title">Flows</h1>
          </div>
          {flows.length > 0 ? (
            <div className="native-library-header-actions">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setNewFlowOpen(true)}
              >
                <Plus aria-hidden="true" />
                New flow
              </button>
            </div>
          ) : null}
        </div>
      </header>
      <div className="native-library-content">{renderContent()}</div>
      <NewFlowModal open={newFlowOpen} onClose={() => setNewFlowOpen(false)} />
    </div>
  );
}
