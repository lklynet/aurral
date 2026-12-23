import * as v from "valibot";
import { MAX_DURATION_GAP_MS, normalizeTitle } from "./trackMatching.ts";

export const deezerTrackSchema = v.looseObject({
  id: v.number(),
  title: v.string(),
  title_short: v.optional(v.string()),
  preview: v.optional(v.string()),
  isrc: v.optional(v.string()),
  duration: v.optional(v.number()),
  rank: v.optional(v.number()),
  track_position: v.optional(v.number()),
  disk_number: v.optional(v.number()),
  artist: v.optional(v.looseObject({ id: v.optional(v.number()), name: v.optional(v.string()) })),
  album: v.optional(
    v.looseObject({
      id: v.optional(v.number()),
      title: v.optional(v.string()),
      cover_medium: v.nullish(v.string()),
      cover_xl: v.nullish(v.string()),
    }),
  ),
});

export function selectDeezerTrackPreview(
  candidates: v.InferOutput<typeof deezerTrackSchema>[],
  {
    artistName,
    trackName,
    durationMs,
  }: { artistName: string; trackName: string; durationMs?: number | null },
) {
  const targetArtist = normalizeTitle(artistName);
  const targetTrack = normalizeTitle(trackName);
  if (!targetArtist || !targetTrack) return null;
  const mainArtist = normalizeTitle(artistName.split(/,|&|\s(?:feat\.?|ft\.?|with|x)\s/i)[0]);
  const wanted = durationMs && durationMs > 0 ? durationMs : null;
  const gap = (candidate: (typeof candidates)[number]) =>
    wanted === null ? 0 : Math.abs((candidate.duration ?? Infinity) * 1000 - wanted);
  const byArtist = (artist: string) => {
    const playable = candidates
      .filter(
        (candidate) =>
          candidate.preview &&
          normalizeTitle(candidate.artist?.name) === artist &&
          gap(candidate) <= MAX_DURATION_GAP_MS,
      )
      .sort((a, b) => gap(a) - gap(b));
    return (
      playable.find((candidate) => candidate.title.toLowerCase() === trackName.toLowerCase()) ??
      playable.find((candidate) => normalizeTitle(candidate.title) === targetTrack) ??
      playable.find((candidate) => {
        const candidateTrack = normalizeTitle(candidate.title_short || candidate.title);
        return (
          candidateTrack &&
          (candidateTrack.includes(targetTrack) || targetTrack.includes(candidateTrack))
        );
      })
    );
  };

  return byArtist(targetArtist) || (mainArtist ? byArtist(mainArtist) : null) || null;
}

export function selectDeezerClip(
  tracks: v.InferOutput<typeof deezerTrackSchema>[],
  target: Parameters<typeof selectDeezerTrackPreview>[1] & { albumTitle?: string | null },
) {
  const playable = tracks.filter(({ preview }) => {
    if (!preview || /[\r\n]/.test(preview)) return false;
    const url = URL.parse(preview);
    return (
      url?.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      url.hostname.endsWith(".dzcdn.net")
    );
  });
  const album = normalizeTitle(target.albumTitle);
  const preferred =
    album &&
    selectDeezerTrackPreview(
      playable.filter((track) => normalizeTitle(track.album?.title) === album),
      target,
    );
  return (preferred || selectDeezerTrackPreview(playable, target))?.preview ?? null;
}
