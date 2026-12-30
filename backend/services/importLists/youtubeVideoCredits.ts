import { mapWithConcurrency } from "../discovery/helpers.ts";
import { isDeezerRecording } from "../downloadJobs/trackSearchContext.ts";
import { normalizedSourceVideoId, type PlaylistTrackInput } from "../playlists/playlistTracks.ts";
import { splitArtistTitleSegments } from "../trackMatching/candidateNormalizer.ts";
import { stripPromoDescriptors } from "../trackMatching/semanticPolicy.ts";

function titleCredit(track: PlaylistTrackInput) {
  if (!normalizedSourceVideoId(track.sourceVideoId) || track.albumName) return null;
  const [artistName, ...title] = splitArtistTitleSegments(String(track.trackName || "")) ?? [];
  const trackName = stripPromoDescriptors(title.join(" - "));
  return artistName && trackName ? { artistName, trackName } : null;
}

// YouTube names the channel that uploaded a video as its artist. A title such as
// "Artist - Song" replaces it only when Deezer has that recording at the video's
// length, since the text before the dash can also be a game or a cover's
// original artist. A video already in the playlist keeps the answer it got.
export function creditVideoPerformers<Track extends PlaylistTrackInput>(
  tracks: Track[],
  current: PlaylistTrackInput[] = [],
): Promise<Track[]> {
  const known = new Map(
    current.map((track) => [normalizedSourceVideoId(track.sourceVideoId), track]),
  );
  return mapWithConcurrency(tracks, 4, async (track) => {
    const credit = titleCredit(track);
    if (!credit) return track;
    const saved = known.get(normalizedSourceVideoId(track.sourceVideoId));
    if (saved?.trackName === track.trackName) return track;
    const credited = { ...track, ...credit };
    if (saved?.artistName === credit.artistName && saved.trackName === credit.trackName) {
      return credited;
    }
    const durationMs = Number(track.durationMs);
    return durationMs && (await isDeezerRecording({ ...credit, durationMs })) ? credited : track;
  });
}
