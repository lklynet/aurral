import { Check, ChevronRight, ExternalLink, X } from "../../components/icons";
import TooltipButton from "../../components/TooltipButton";
import StatePanel from "../../components/StatePanel";
import ActivityLink from "../../navigation/ActivityLink";
import { useActivitySnapshot, type Snapshot } from "./activityData";
import { Cover, Label, BackgroundActivity, activityResult } from "./ActivitySummary";
import { describeRequestCause } from "./activityListUtils";
import "./ActivityPanel.css";

function InProgress({ data }: { data: Snapshot }) {
  const { queue, groups } = data;
  return (
    <>
      <div className="activity-section">
        <h3>In progress</h3>
        {!!queue?.total && (
          <ActivityLink replace>
            {queue.total.toLocaleString()} in queue <ChevronRight />
          </ActivityLink>
        )}
      </div>
      {queue?.items.map((item) => (
        <ActivityLink replace key={item.id} className="activity-item">
          <Cover item={item} />
          <Label
            title={item.trackName || item.title}
            subtitle={[item.artistName, describeRequestCause(item)].filter(Boolean).join(" · ")}
          />
          <span className="activity-result">{activityResult(item)}</span>
        </ActivityLink>
      ))}
      {groups?.items.map((group) => (
        <ActivityLink replace key={group.key} className="activity-item">
          <Cover item={group} />
          <Label title={group.title} subtitle={group.subtitle} />
          <span className="activity-result">{group.remaining.toLocaleString()} left</span>
        </ActivityLink>
      ))}
    </>
  );
}

function Overview({ data }: { data: Snapshot }) {
  const { review, queue, groups, added, paused } = data;
  const active = queue?.total || groups?.total || data.analysis || data.imports;
  if (![paused, review.total, active, added.length].some(Boolean))
    return <StatePanel title="No recent activity" />;
  return (
    <>
      {paused && (
        <ActivityLink replace className="activity-item">
          Downloads paused
          <ChevronRight />
        </ActivityLink>
      )}
      {!!review.total && (
        <ActivityLink replace className="activity-item activity-review" view="review">
          <span className="activity-pile">
            {review.items.map((item) => (
              <Cover key={item.id} item={item} />
            ))}
          </span>
          <Label
            title={
              review.total.toLocaleString() +
              (review.total === 1 ? " track to review" : " tracks to review")
            }
          />
          <span className="btn btn-primary">Review</span>
        </ActivityLink>
      )}
      {!!active && (
        <>
          <InProgress data={data} />
          <BackgroundActivity data={data} />
        </>
      )}
      {!!added.length && (
        <>
          <div className="activity-section">
            <h3>Recently added</h3>
          </div>
          {added.map((item) => (
            <ActivityLink replace view="history" key={item.id} className="activity-item">
              <Cover item={item} />
              <Label title={item.trackName || item.title} subtitle={item.artistName} />
              <span className="activity-added">
                <Check aria-label="Added" />
              </span>
            </ActivityLink>
          ))}
        </>
      )}
    </>
  );
}

export default function ActivityPanel({ close }: { close: () => void }) {
  const { snapshot } = useActivitySnapshot("panel");
  return (
    <div className="activity-panel">
      <div className="activity-heading">
        <h2>Activity</h2>
        <TooltipButton
          className="btn btn-ghost btn-icon-square"
          label="Close Activity"
          onClick={close}
        >
          <X />
        </TooltipButton>
      </div>
      <div className="activity-feed">
        {snapshot.data && <Overview data={snapshot.data} />}
        {snapshot.isLoading && (
          <p role="status" className="activity-empty">
            Loading activity…
          </p>
        )}
        {!snapshot.data && snapshot.isError && (
          <StatePanel role="alert" title="Couldn’t load activity" onRetry={snapshot.refetch} />
        )}
      </div>
      <ActivityLink replace className="activity-manage">
        Open Activity
        <ExternalLink />
      </ActivityLink>
    </div>
  );
}
