import { imageSizes } from "../../../lib/imageSizes.ts";
import { GUEST } from "../utils/server.ts";
import { Navigate, useParams } from "react-router";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { Music, AlertCircle, Ticket } from "../components/icons";
import { SkeletonFeedPage } from "../components/Skeletons";
import NearbyLocationControl from "../components/NearbyLocationControl";
import RouteLink from "../components/RouteLink";
import { DiscoverRail } from "../components/DiscoverRail";
import { ShowFeedTile, ShowLead } from "../components/DiscoverFeed";
import { useNearbyShows } from "../hooks/useNearbyShows";
import { useCollectionTint } from "../hooks/useCollectionTint.ts";
import {
  DEFAULT_SHOWS_FILTER,
  normalizeShowsFilter,
  SHOWS_FILTERS,
  type ShowsFilterId,
} from "../navigation/showsNavConfig";
import StatePanel from "../components/StatePanel";
import { splitFeed } from "../utils/feedSections.ts";
import { getShowDay, type NearbyShow } from "../utils/shows.ts";

const SHOWS_PAGE_LIMIT = 60;

type ShowSourceType = "library" | "recommended" | "trending";
type FilterableShow = { sourceTypes?: ShowSourceType[] };

const SHOW_FILTER_MATCHERS: Partial<
  Record<ShowsFilterId, (show: FilterableShow) => boolean | undefined>
> = {
  library: (show) => show.sourceTypes?.includes("library"),
  discover: (show) => show.sourceTypes?.some((sourceType) => sourceType !== "library"),
};

const showTintSource = (image?: string | null) => image && (imageSizes(image)[0]?.url ?? image);

const showMonth = (show: NearbyShow) =>
  getShowDay(show)?.toLocaleDateString(undefined, { month: "long" }) ?? "Date to be announced";

function resolveEmptyShowsMessage(showFilter: ShowsFilterId, locationLabel: string) {
  const collection = GUEST ? "saved" : "Library";
  if (showFilter === "library") return `No shows for ${collection} artists near ${locationLabel}.`;
  if (showFilter === "discover") return `No shows for recommended artists near ${locationLabel}.`;
  return `No shows for ${collection} or recommended artists near ${locationLabel}.`;
}

type ListedShow = NonNullable<ReturnType<typeof useNearbyShows>["data"]>["shows"][number];

function resolveShowsTitle(showFilter: ShowsFilterId) {
  if (showFilter === "all") return "Shows";
  const label = SHOWS_FILTERS.find((entry) => entry.id === showFilter)?.label || "Shows";
  return `${label} - Shows`;
}

function ShowsPageHeader({
  showFilter,
  control,
  failed,
}: {
  showFilter: ShowsFilterId;
  control: ReturnType<typeof useNearbyShows>["control"];
  failed: boolean;
}) {
  return (
    <header className="feed-page__header">
      <div className="feed-page__title-row">
        <h1 className="page-title">Shows</h1>
        {control.location || failed ? <NearbyLocationControl {...control} /> : null}
      </div>
      {control.location ? (
        <nav className="artist-tabs shows-page__filters" aria-label="Show filters">
          {SHOWS_FILTERS.map((entry) => (
            <RouteLink
              key={entry.id}
              to={`/shows/${entry.id}`}
              className={`artist-tab${entry.id === showFilter ? " is-active" : ""}`}
              aria-current={entry.id === showFilter ? "page" : undefined}
            >
              {entry.label}
            </RouteLink>
          ))}
        </nav>
      ) : null}
    </header>
  );
}

function ShowsPageBody({
  showsLoading,
  showsError,
  lead,
  shelf,
  groups,
  hasAnyShows,
  emptyMessage,
}: {
  showsLoading: boolean;
  showsError: string | null;
  lead: ListedShow | null | undefined;
  shelf: ListedShow[];
  groups: { label: string; items: ListedShow[] }[];
  hasAnyShows: boolean;
  emptyMessage: string;
}) {
  if (showsLoading) return <SkeletonFeedPage label="Loading shows" />;
  if (showsError) {
    return (
      <StatePanel
        role="alert"
        icon={<AlertCircle />}
        title="Couldn’t load nearby shows"
        message={showsError}
      />
    );
  }
  if (!lead) {
    return (
      <StatePanel
        icon={<Music className="artist-icon-lg" />}
        title={hasAnyShows ? "No matches in this filter" : "No upcoming nearby matches"}
        message={emptyMessage}
      />
    );
  }
  return (
    <section className="feed-page__content">
      <ShowLead show={lead} />
      {shelf.length > 0 ? (
        <DiscoverRail title="Coming up">
          {shelf.map((show) => (
            <ShowFeedTile key={show.id} show={show} feedStyle="square" />
          ))}
        </DiscoverRail>
      ) : null}
      {groups.map((group) => (
        <section key={group.label} className="feed-page__group">
          <h2 className="artist-section-title--discover">{group.label}</h2>
          <div className="feed-page__list">
            {group.items.map((show) => (
              <ShowFeedTile key={show.id} show={show} feedStyle="list" />
            ))}
          </div>
        </section>
      ))}
    </section>
  );
}

function ShowsPage() {
  const { filter: filterParam } = useParams();
  const showFilter = normalizeShowsFilter(filterParam);

  useDocumentTitle(resolveShowsTitle(showFilter));

  const {
    data: showsData,
    loading: showsLoading,
    error: showsError,
    control,
    locationLabel,
  } = useNearbyShows();

  const allShows = Array.isArray(showsData?.shows) ? showsData.shows : [];
  const matchesFilter = SHOW_FILTER_MATCHERS[showFilter];
  const shows = (matchesFilter ? allShows.filter(matchesFilter) : allShows).slice(
    0,
    SHOWS_PAGE_LIMIT,
  );
  const { lead, shelf, groups } = splitFeed(shows, showMonth);
  const tint = useCollectionTint(showTintSource(lead?.image));

  if (!filterParam) return <Navigate to={`/shows/${DEFAULT_SHOWS_FILTER}`} replace />;
  if (showFilter !== filterParam) return <Navigate to={`/shows/${showFilter}`} replace />;

  return (
    <div className="feed-page shows-page" style={tint ? { "--collection-tint": tint } : undefined}>
      <ShowsPageHeader showFilter={showFilter} control={control} failed={Boolean(showsError)} />
      {!showsLoading && !showsError && !control.location ? (
        <StatePanel
          icon={<Ticket />}
          title="Find shows near you"
          message="See concerts by artists you listen to."
        >
          <NearbyLocationControl {...control} />
        </StatePanel>
      ) : (
        <ShowsPageBody
          showsLoading={showsLoading}
          showsError={showsError}
          lead={lead}
          shelf={shelf}
          groups={groups}
          hasAnyShows={allShows.length > 0}
          emptyMessage={resolveEmptyShowsMessage(showFilter, locationLabel)}
        />
      )}
    </div>
  );
}

export default ShowsPage;
