import { songFitFromTasteMap, type SongFit } from "../../../lib/tasteMap.ts";
import { getStoredTasteMap } from "./tasteMap.ts";
import { getListeningArtists } from "./tasteProfile.ts";
import { getUserDiscovery } from "./userDiscovery.ts";

const BIGGEST_SONGS = 10;
const FAME_WEIGHT = 0.5;
const FIT_WEIGHT = 1.5;
// Enough that the same artist doesn't always bring the same song.
const VARIETY = 0.2;

/** Scores songs for one person, or null without a map or anything to go on. */
export async function getSongFit(userId: number): Promise<SongFit | null> {
  const map = await getStoredTasteMap();
  if (!map?.songs) return null;
  return songFitFromTasteMap(
    map,
    getListeningArtists(userId, getUserDiscovery(userId, 1).body.basedOn),
  );
}

/**
 * Puts the song by an artist to play first at the front, from a list with the biggest first.
 * People go back to an artist's biggest songs most, so another leads only when it suits them better.
 */
export function rankSongs<T>(
  songs: readonly T[],
  recordingOf: (song: T) => string | null | undefined,
  fit: SongFit | null,
  random: () => number = Math.random,
): T[] {
  const biggest = songs
    .slice(0, BIGGEST_SONGS)
    .map((song) => ({ song, fit: fit?.(recordingOf(song)) }));
  // A song missing from the map is one fewer people play, so it counts as the poorest fit.
  const poorest = Math.min(...biggest.map((entry) => entry.fit ?? Infinity));
  const unknown = Number.isFinite(poorest) ? poorest : 0;
  const ranked = biggest.map((entry, place) => ({
    song: entry.song,
    score:
      FIT_WEIGHT * (entry.fit ?? unknown) -
      FAME_WEIGHT * Math.log1p(place) -
      VARIETY * Math.log(-Math.log(Math.max(random(), Number.EPSILON))),
  }));
  return [
    ...ranked.sort((left, right) => right.score - left.score).map(({ song }) => song),
    ...songs.slice(BIGGEST_SONGS),
  ];
}
