import { buildArtistMatchKeySet, matchesArtistKeys } from "../../../lib/artistMatch.ts";
import type { DiscoverArtist } from "../utils/discoverUtils";

/**
 * Splits the first screen of picks into rows of `columns`, with each artist in one place.
 * Recent picks need `minRecent` artists to get a row of their own.
 */
export function discoverSections(
  artists: DiscoverArtist[],
  recentPicks: DiscoverArtist[],
  hidden: ReadonlySet<string>,
  columns: number,
  minRecent = columns,
) {
  const loved = artists.slice(0, columns);
  const lovedKeys = buildArtistMatchKeySet(loved);
  const picks = recentPicks
    .filter((artist) => !matchesArtistKeys(artist, hidden) && !matchesArtistKeys(artist, lovedKeys))
    .slice(0, columns);
  // A short row looks broken, so those artists stay in the rest of the feed.
  const recent = picks.length >= minRecent ? picks : [];
  const recentKeys = buildArtistMatchKeySet(recent);
  return {
    loved,
    recent,
    more: artists.slice(columns).filter((artist) => !matchesArtistKeys(artist, recentKeys)),
  };
}
