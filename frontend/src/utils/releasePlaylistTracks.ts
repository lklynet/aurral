import { albumTrackArtist, formatArtistCredit } from "../../../lib/artistCredit.ts";
import type { ReleaseGroupTrack } from "./api/endpoints/artists.ts";
import { buildStaticPlaylistTrackPayload } from "./staticPlaylists.ts";

type Release = {
  id?: string | null;
  title?: string | null;
  "first-release-date"?: string | null;
};

const albumFields = (release: Release | null | undefined) => ({
  albumName: release?.title || "",
  albumMbid: release?.id || "",
  releaseYear: String(release?.["first-release-date"] || "").slice(0, 4),
});

export const releaseTrackPayload = (
  release: Release | null | undefined,
  track: ReleaseGroupTrack,
  artistName: string,
  artistMbid: string | null | undefined,
) =>
  buildStaticPlaylistTrackPayload({
    ...albumFields(release),
    artistName: artistName || "",
    trackName: track.trackName || track.title || "",
    artistMbid: artistMbid || "",
    releaseMbid: track.releaseMbid,
    trackMbid: track.mbid || track.id || "",
    durationMs: track.length,
    trackNumber: track.trackNumber,
    discNumber: track.discNumber,
    reason: null,
  });

export const releasePlaylistTrack = (
  release: Release | null | undefined,
  track: ReleaseGroupTrack,
  artistName: string,
  artistMbid: string | null | undefined,
) => {
  const credit = track.credits?.length ? formatArtistCredit(track.credits) : null;
  return {
    ...releaseTrackPayload(release, track, artistName, artistMbid),
    artistName: albumTrackArtist(artistName, artistMbid, credit),
  };
};
