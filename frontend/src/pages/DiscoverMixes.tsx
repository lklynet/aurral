import { ERA_MIX_PREFIX, TIME_MIX_PREFIX } from "../../../lib/browsePlaylists.ts";
import { BrowsePlaylistCard } from "./DiscoverPlaylistSection";
import { playlistCategoryPath, useMadeForYou, useSyncedPlaylistIds } from "./usePlaylistShelf";
import { useCatalogPlayback } from "../hooks/useCatalogPlayback";
import RouteLink from "../components/RouteLink";
import StatePanel from "../components/StatePanel";
import "./DiscoverPage.css";

const MIX_DESCRIPTIONS = new Map([
  ["on-repeat", "Monthly favorites"],
  ["rewind", "Earlier this year"],
  ["rediscover", "Old favorites"],
  ["unplayed", "Unheard tracks"],
]);

const MIX_ORDER = [
  TIME_MIX_PREFIX,
  "on-repeat",
  ERA_MIX_PREFIX,
  "rewind",
  "rediscover",
  "unplayed",
];

export function DiscoverMixes() {
  const { data, isError, refetch, isFetching } = useMadeForYou();
  const playbackFor = useCatalogPlayback();
  const syncedId = useSyncedPlaylistIds();
  const mixes = data?.mixes.filter((mix) => mix.trackCount > 0) ?? [];
  const picks = [
    ...new Set([
      ...MIX_ORDER.flatMap((prefix) => mixes.find((mix) => mix.id.startsWith(prefix)) ?? []),
      ...mixes,
    ]),
  ].slice(0, 4);

  if (!picks.length) {
    return isError ? (
      <StatePanel
        role="alert"
        title="Couldn’t load your mixes"
        onRetry={() => refetch()}
        retrying={isFetching}
      />
    ) : null;
  }

  return (
    <section className="discover-mixes">
      <div className="artist-discover-rail__header">
        <h2 className="artist-section-title--discover">From your Library</h2>
        {mixes.length > picks.length && (
          <RouteLink className="section-show-all" to={playlistCategoryPath("made-for-you")}>
            Show all
          </RouteLink>
        )}
      </div>
      <div className="discover-home__mixes">
        {picks.map((mix) => (
          <BrowsePlaylistCard
            key={mix.id}
            row
            playlist={mix}
            playbackFor={playbackFor}
            syncedId={syncedId(mix)}
            detail={MIX_DESCRIPTIONS.get(mix.id) ?? mix.description ?? undefined}
          />
        ))}
      </div>
    </section>
  );
}
