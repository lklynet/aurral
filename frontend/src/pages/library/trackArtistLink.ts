import { isVariousArtistsCredit } from "../../../../lib/artistCredit.ts";
import { creditNamesArtist } from "../../../../lib/artistCreditMatch.ts";
import { resolveArtistPath } from "../../navigation/resolveLinks.ts";

export type TrackArtistLinkTrack = {
  artistName?: string | null;
  artistMbid?: string | null;
  artistMbids?: readonly string[] | null;
  libraryArtistId?: number | null;
};

export type TrackArtistLinkAlbum =
  | {
      albumArtist?: string | null;
      creditedArtistMbids?: string[] | null;
    }
  | null
  | undefined;

export type TrackArtistLinkAlbumArtist =
  | {
      id?: number | null;
      name?: string | null;
      mbid?: string | null;
    }
  | null
  | undefined;

export type TrackArtistIdentity = {
  libraryArtistId: number | null;
  artistMbid: string | null;
  artistName: string;
};

const text = (value: unknown) => String(value ?? "").trim();
const lower = (value: unknown) => text(value).toLocaleLowerCase();

function trackMbids(track: TrackArtistLinkTrack) {
  const seen = new Set<string>();
  return [track.artistMbid, ...(track.artistMbids ?? [])].flatMap((value) => {
    const mbid = text(value);
    const key = lower(mbid);
    if (!mbid || seen.has(key) || isVariousArtistsCredit(null, mbid)) return [];
    seen.add(key);
    return [mbid];
  });
}

function singleAlbumGuest(album: TrackArtistLinkAlbum, albumMbid: string) {
  const seen = new Set<string>();
  const guests = (album?.creditedArtistMbids ?? []).flatMap((value) => {
    const mbid = text(value);
    const key = lower(mbid);
    if (!mbid || seen.has(key) || isVariousArtistsCredit(null, mbid)) return [];
    seen.add(key);
    return key === lower(albumMbid) ? [] : [mbid];
  });
  return guests.length === 1 ? (guests[0] ?? null) : null;
}

function performerMbid(
  track: TrackArtistLinkTrack,
  album: TrackArtistLinkAlbum,
  albumMbid: string,
): string | null {
  const albumKey = lower(albumMbid);
  return (
    trackMbids(track).find((mbid) => lower(mbid) !== albumKey) ?? singleAlbumGuest(album, albumMbid)
  );
}

function performerLibraryArtistId(track: TrackArtistLinkTrack, albumMbid: string): number | null {
  const albumKey = lower(albumMbid);
  return albumKey && lower(track.artistMbid) === albumKey ? null : (track.libraryArtistId ?? null);
}

function albumArtistIdentity(
  track: TrackArtistLinkTrack,
  albumArtist: TrackArtistLinkAlbumArtist,
  creditName: string,
  albumName: string,
): TrackArtistIdentity {
  return {
    libraryArtistId: albumArtist?.id ?? track.libraryArtistId ?? null,
    artistMbid: text(albumArtist?.mbid) || text(track.artistMbid) || null,
    artistName: creditName || albumName,
  };
}

// A compilation can store the album artist MBID on every track. The track's own
// credit identifies the performer, so an album-level MBID never wins over it.
export function resolveTrackArtistIdentity(
  track: TrackArtistLinkTrack,
  album: TrackArtistLinkAlbum,
  albumArtist: TrackArtistLinkAlbumArtist,
): TrackArtistIdentity {
  const creditName = text(track.artistName);
  const albumName = text(albumArtist?.name) || text(album?.albumArtist);
  const albumIsVa = isVariousArtistsCredit(albumName, albumArtist?.mbid ?? null);
  const creditIsVa = isVariousArtistsCredit(creditName);
  if ((!creditName || creditNamesArtist(creditName, albumName)) && !albumIsVa && !creditIsVa) {
    return albumArtistIdentity(track, albumArtist, creditName, albumName);
  }
  const albumMbid = text(albumArtist?.mbid);
  return {
    libraryArtistId: performerLibraryArtistId(track, albumMbid),
    artistMbid: performerMbid(track, album, albumMbid),
    artistName: creditIsVa ? "" : creditName,
  };
}

export function resolveTrackArtistLink(
  track: TrackArtistLinkTrack,
  album: TrackArtistLinkAlbum,
  albumArtist: TrackArtistLinkAlbumArtist,
  toLibraryArtistPath: (artist: { id: number }) => string | null,
): string | null {
  const identity = resolveTrackArtistIdentity(track, album, albumArtist);
  if (identity.libraryArtistId != null)
    return toLibraryArtistPath({ id: identity.libraryArtistId });
  if (identity.artistMbid) return `/artist/${encodeURIComponent(identity.artistMbid)}`;
  return resolveArtistPath({ name: identity.artistName });
}
