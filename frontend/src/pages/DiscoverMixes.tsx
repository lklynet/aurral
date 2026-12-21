import { useAuth } from "../contexts/AuthContext";
import { ERA_MIX_PREFIX, TIME_MIX_PREFIX } from "../../../lib/browsePlaylists.ts";
import { BrowsePlaylistCard } from "./DiscoverPlaylistSection";
import { playlistCategoryPath, useMadeForYou, useSyncedPlaylists } from "./usePlaylistShelf";
import { useCatalogPlayback } from "../hooks/useCatalogPlayback";
import { DiscoverRail } from "../components/DiscoverRail";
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
  const { hasFeature } = useAuth();
  const canBridge = hasFeature("songBridge") && data?.canBridge;
  const playbackFor = useCatalogPlayback();
  const { findSynced } = useSyncedPlaylists();
  const mixes = data?.mixes.filter((mix) => mix.trackCount > 0) ?? [];
  const picks = [
    ...new Set([
      ...MIX_ORDER.flatMap((prefix) => mixes.find((mix) => mix.id.startsWith(prefix)) ?? []),
      ...mixes,
    ]),
  ];

  if (!picks.length && !canBridge) {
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
    <DiscoverRail
      title="From your Library"
      viewAllTo={picks.length ? playlistCategoryPath("made-for-you") : undefined}
      headerClassName={canBridge ? "discover-bridge-header" : undefined}
      headerActions={
        canBridge && (
          <RouteLink to="/discover/bridge" className="section-show-all">
            Bridge two songs
          </RouteLink>
        )
      }
    >
      <div className="discover-playlist-cards">
        {picks.map((mix) => (
          <BrowsePlaylistCard
            key={mix.id}
            playlist={mix}
            playbackFor={playbackFor}
            synced={findSynced(mix)}
            detail={MIX_DESCRIPTIONS.get(mix.id) ?? mix.description ?? undefined}
          />
        ))}
      </div>
    </DiscoverRail>
  );
}
