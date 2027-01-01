import { isVariousArtistsCredit } from "../../../lib/artistCredit.ts";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import type { CatalogFavorite } from "../hooks/useCatalogFavorites";

export type CatalogSong = Extract<CatalogFavorite, { kind: "song" }>;

const uuid = (value?: string | null) => (value && UUID_REGEX.test(value) ? value : null);

export function catalogSong(track: {
  trackMbid?: string | null;
  trackName?: string | null;
  artistName?: string | null;
  artistMbid?: string | null;
  albumName?: string | null;
  albumMbid?: string | null;
  durationMs?: number | null;
  libraryTrackId?: number | string | null;
  libraryOwned?: boolean;
}): CatalogSong | null {
  const id = uuid(track.trackMbid);
  if (!id || !track.trackName || !track.artistName) return null;
  if (track.libraryOwned || track.libraryTrackId != null) return null;
  return {
    kind: "song",
    id,
    name: track.trackName,
    artistName: track.artistName,
    artistId: isVariousArtistsCredit(null, track.artistMbid) ? null : uuid(track.artistMbid),
    albumName: track.albumName || null,
    albumId: uuid(track.albumMbid),
    durationMs: track.durationMs ? Math.round(track.durationMs) : null,
  };
}
