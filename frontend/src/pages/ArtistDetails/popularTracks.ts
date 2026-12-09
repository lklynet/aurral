import { normalizeTrackTitle } from "../album/mergeAlbumTracks.ts";
import { normalizePreviewTrack, normalizeStreamQueueTrack } from "../../utils/audioQueue.ts";
import type { ArtistPreviewTrack } from "./hooks/usePreviewPlayer.ts";
import type { OwnedTrack } from "./hooks/useArtistDetails.ts";

export type PopularQueueTrack = ReturnType<typeof normalizeStreamQueueTrack>;

export type ResolvedPopularTrack = {
  id: string;
  track: ArtistPreviewTrack;
  owned: OwnedTrack | null;
  queueTrack: PopularQueueTrack | null;
  previewOnly: boolean;
};

const normalizeId = (value: string | null | undefined) =>
  String(value || "")
    .trim()
    .toLowerCase();

const titleKey = (value: string | null | undefined) =>
  normalizeTrackTitle(value) ||
  String(value || "")
    .trim()
    .toLowerCase();

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const CREDIT_BEFORE =
  "(?:^|[;,/\\0(]\\s*|\\s+(?:&|and|feat\\.?|ft\\.?|featuring|with|vs\\.?|x|×)\\s+)";
const CREDIT_AFTER =
  "(?:$|\\s*[;,/\\0)]|\\s+(?:&|and|feat\\.?|ft\\.?|featuring|with|vs\\.?|x|×)\\s+)";

const matchesArtistCredit = (
  credit: string | null | undefined,
  artistName: string | null | undefined,
) => {
  const needle = String(artistName || "").trim();
  const haystack = String(credit || "").trim();
  if (!needle || !haystack) return false;
  if (haystack.toLowerCase() === needle.toLowerCase()) return true;
  return new RegExp(`${CREDIT_BEFORE}${escapeRegExp(needle)}${CREDIT_AFTER}`, "i").test(haystack);
};

const isOwnedByArtist = (owned: OwnedTrack, artistMbid: string, artistName: string) => {
  if (artistMbid && normalizeId(owned.artistMbid) === artistMbid) return true;
  return matchesArtistCredit(owned.artist, artistName);
};

const pickPreferredOwned = (
  candidates: readonly OwnedTrack[],
  track: Pick<ArtistPreviewTrack, "albumMbid" | "album">,
) => {
  if (candidates.length <= 1) return candidates[0] ?? null;
  const albumMbid = normalizeId(track.albumMbid);
  if (albumMbid) {
    const byAlbumMbid = candidates.find(
      (candidate) => normalizeId(candidate.albumMbid) === albumMbid,
    );
    if (byAlbumMbid) return byAlbumMbid;
  }
  const albumTitle = titleKey(track.album);
  if (albumTitle) {
    const byAlbumTitle = candidates.find((candidate) => titleKey(candidate.album) === albumTitle);
    if (byAlbumTitle) return byAlbumTitle;
  }
  return candidates[0] ?? null;
};

function buildPopularQueueTrack(
  id: string,
  track: ArtistPreviewTrack,
  owned: OwnedTrack | null,
  libraryPending: boolean,
  artistName: string,
  mbid: string | undefined,
) {
  if (libraryPending) return null;
  if (owned) {
    return normalizeStreamQueueTrack({
      ...owned,
      id: `${id}:library:${owned.libraryAlbumId}:${owned.libraryTrackId}`,
      artworkUrl: owned.artworkUrl || track.artworkUrl,
    });
  }
  if (track.preview_url) {
    return normalizePreviewTrack(track, artistName, { id: `${id}:preview`, artistMbid: mbid });
  }
  return null;
}

export function resolvePopularTracks(
  tracks: readonly ArtistPreviewTrack[],
  ownedTracks: readonly OwnedTrack[],
  {
    mbid,
    artistName,
    libraryPending = false,
  }: { mbid: string | undefined; artistName: string; libraryPending?: boolean },
): ResolvedPopularTrack[] {
  const artistMbid = normalizeId(mbid);
  const byMbid = new Map<string, OwnedTrack[]>();
  const byTitle = new Map<string, OwnedTrack[]>();
  for (const owned of ownedTracks) {
    const trackMbid = normalizeId(owned.trackMbid);
    if (trackMbid) {
      const list = byMbid.get(trackMbid);
      if (list) list.push(owned);
      else byMbid.set(trackMbid, [owned]);
    }
    if (isOwnedByArtist(owned, artistMbid, artistName)) {
      const key = titleKey(owned.title);
      if (key) {
        const list = byTitle.get(key);
        if (list) list.push(owned);
        else byTitle.set(key, [owned]);
      }
    }
  }
  return tracks.map((track, index) => {
    const id = `${String(track.id || track.title || "track")}:${index}`;
    const trackMbid = normalizeId(track.trackMbid);
    const owned =
      (trackMbid ? pickPreferredOwned(byMbid.get(trackMbid) ?? [], track) : null) ??
      pickPreferredOwned(byTitle.get(titleKey(track.title)) ?? [], track);
    const queueTrack = buildPopularQueueTrack(id, track, owned, libraryPending, artistName, mbid);
    return {
      id,
      track,
      owned,
      queueTrack,
      previewOnly: Boolean(!libraryPending && !owned && track.preview_url),
    };
  });
}
