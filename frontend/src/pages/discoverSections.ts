import { buildArtistMatchKeySet, matchesArtistKeys } from "../../../lib/artistMatch.ts";
import type { DiscoverArtist } from "../utils/discoverUtils";

/** Splits the first screen of picks into rows of `columns`, with each artist in one place. */
export function discoverSections(
  artists: DiscoverArtist[],
  recentPicks: DiscoverArtist[],
  hidden: ReadonlySet<string>,
  columns: number,
) {
  const loved = artists.slice(0, columns);
  const lovedKeys = buildArtistMatchKeySet(loved);
  const picks = recentPicks
    .filter((artist) => !matchesArtistKeys(artist, hidden) && !matchesArtistKeys(artist, lovedKeys))
    .slice(0, columns);
  // Part of a row looks broken, so those artists stay in the rest of the feed.
  const recent = picks.length === columns ? picks : [];
  const recentKeys = buildArtistMatchKeySet(recent);
  return {
    loved,
    recent,
    more: artists.slice(columns).filter((artist) => !matchesArtistKeys(artist, recentKeys)),
  };
}
