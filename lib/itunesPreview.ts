import * as v from "valibot";
import { MAX_DURATION_GAP_MS, normalizeTitle } from "./trackMatching.ts";

export const ITUNES_SEARCH_URL = "https://itunes.apple.com/search";
const APPLE_RELEASE_SUFFIX = /\s+-\s+(?:single|ep)$/i;

export const itunesSongSchema = v.looseObject({
  trackId: v.optional(v.number()),
  trackName: v.optional(v.string()),
  artistName: v.optional(v.string()),
  collectionName: v.optional(v.string()),
  trackTimeMillis: v.optional(v.number()),
  previewUrl: v.nullish(v.string()),
  artworkUrl100: v.nullish(v.string()),
});

export type ItunesSong = v.InferOutput<typeof itunesSongSchema>;

function isTrustedPreviewUrl(value: string | null | undefined): value is string {
  if (!value || /[\r\n]/.test(value)) return false;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      (host.endsWith(".apple.com") || host.endsWith(".mzstatic.com"))
    );
  } catch {
    return false;
  }
}

export const normalizeAlbumName = (value: string | null | undefined) =>
  normalizeTitle(String(value || "").replace(APPLE_RELEASE_SUFFIX, ""));

export const splitPrimaryArtist = (artistName: string) =>
  normalizeTitle(artistName.split(/,|&|\s(?:feat\.?|ft\.?|with|x)\s/i)[0]);

export function artistMatches(
  candidateArtist: string | undefined,
  targetArtist: string,
  mainArtist: string,
) {
  const normalized = normalizeTitle(candidateArtist);
  if (!normalized) return false;
  if (normalized === targetArtist || (mainArtist && normalized === mainArtist)) return true;
  const candidatePrimary = splitPrimaryArtist(candidateArtist || "");
  return Boolean(
    candidatePrimary && (candidatePrimary === targetArtist || candidatePrimary === mainArtist),
  );
}

export function selectItunesTrackPreview(
  candidates: ItunesSong[],
  {
    artistName,
    trackName,
    albumTitle,
    durationMs,
  }: {
    artistName: string;
    trackName: string;
    albumTitle?: string | null;
    durationMs?: number | null;
  },
) {
  const targetArtist = normalizeTitle(artistName);
  const targetTrack = normalizeTitle(trackName);
  if (!targetArtist || !targetTrack) return null;
  const mainArtist = splitPrimaryArtist(artistName);
  const targetAlbum = albumTitle ? normalizeAlbumName(albumTitle) : "";
  const wanted = durationMs && durationMs > 0 ? durationMs : null;
  const gap = (candidate: ItunesSong) =>
    wanted === null ? 0 : Math.abs((candidate.trackTimeMillis ?? Infinity) - wanted);

  const playable = candidates
    .filter(
      (candidate) =>
        isTrustedPreviewUrl(candidate.previewUrl) &&
        artistMatches(candidate.artistName, targetArtist, mainArtist) &&
        gap(candidate) <= MAX_DURATION_GAP_MS,
    )
    .sort((a, b) => {
      const aAlbum = targetAlbum && normalizeAlbumName(a.collectionName) === targetAlbum ? 0 : 1;
      const bAlbum = targetAlbum && normalizeAlbumName(b.collectionName) === targetAlbum ? 0 : 1;
      if (aAlbum !== bAlbum) return aAlbum - bAlbum;
      return gap(a) - gap(b);
    });

  return (
    playable.find((candidate) => candidate.trackName?.toLowerCase() === trackName.toLowerCase()) ??
    playable.find((candidate) => normalizeTitle(candidate.trackName) === targetTrack) ??
    playable.find((candidate) => {
      const candidateTrack = normalizeTitle(candidate.trackName);
      return (
        candidateTrack &&
        (candidateTrack.includes(targetTrack) || targetTrack.includes(candidateTrack))
      );
    }) ??
    null
  );
}
