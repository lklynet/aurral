import * as v from "valibot";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import { lenient, lenientCount, lenientText, oneOrMany } from "../integrationData.ts";
import {
  buildPlaylistTrackIdentity,
  dedupePlaylistTracks,
  normalizePlaylistTrack,
  toSourceAddedAt,
  type PlaylistTrack,
  type PlaylistTrackInput,
} from "../playlists/playlistTracks.ts";

const PLAYLIST_TRACK_EXTENSION = "https://musicbrainz.org/doc/jspf#track";
const TRACK_URI_PREFIX = "https://musicbrainz.org/recording/";
const ARTIST_URI_PREFIX = "https://musicbrainz.org/artist/";
const RELEASE_URI_PREFIX = "https://musicbrainz.org/release/";

const PLAYLIST_EXTENSION = "https://musicbrainz.org/doc/jspf#playlist";

const trackSchema = v.looseObject({
  identifier: oneOrMany(v.string()),
  title: lenientText,
  creator: lenientText,
  album: lenientText,
  duration: lenientCount,
  extension: lenient(
    v.looseObject({
      [PLAYLIST_TRACK_EXTENSION]: lenient(
        v.looseObject({
          artist_identifiers: lenient(v.array(v.string())),
          release_identifier: lenientText,
          added_at: lenientText,
          additional_metadata: lenient(
            v.looseObject({
              caa_id: lenientCount,
              caa_release_mbid: lenientText,
            }),
          ),
        }),
      ),
    }),
  ),
});

const playlistSchema = v.looseObject({
  image: lenientText,
  identifier: lenientText,
  title: lenientText,
  date: lenientText,
  track: lenient(v.array(v.fallback(trackSchema, {}))),
  extension: lenient(
    v.looseObject({
      [PLAYLIST_EXTENSION]: lenient(
        v.looseObject({
          last_modified_at: lenientText,
          additional_metadata: lenient(
            v.looseObject({
              algorithm_metadata: lenient(v.looseObject({ source_patch: lenientText })),
            }),
          ),
        }),
      ),
    }),
  ),
});

export const listenbrainzPlaylistEntrySchema = v.fallback(
  v.looseObject({ ...playlistSchema.entries, playlist: lenient(playlistSchema) }),
  {},
);

export type ListenBrainzPlaylist = v.InferOutput<typeof playlistSchema>;

export type ListenBrainzTrack = PlaylistTrack & { artworkUrl?: string };

export function coverArtArchiveUrl(
  caaReleaseMbid: string | null | undefined,
  caaId: number | string | null | undefined,
  fallbackReleaseMbid?: string | null,
) {
  const mbid = String(caaReleaseMbid || fallbackReleaseMbid || "")
    .trim()
    .toLowerCase();
  const id = String(caaId ?? "").trim();
  if (!UUID_REGEX.test(mbid) || !/^[1-9]\d*$/.test(id)) return null;
  return `https://coverartarchive.org/release/${mbid}/${id}-500.jpg`;
}

export function dedupeListenBrainzTracks(
  raw: (PlaylistTrackInput & { artworkUrl?: string | null })[],
): ListenBrainzTrack[] {
  const artworkByIdentity = new Map<string, string>();
  const normalized: PlaylistTrack[] = [];
  for (const { artworkUrl, ...input } of raw) {
    const track = normalizePlaylistTrack(input);
    if (!track) continue;
    normalized.push(track);
    if (artworkUrl) {
      const identity = buildPlaylistTrackIdentity(track);
      if (!artworkByIdentity.has(identity)) artworkByIdentity.set(identity, artworkUrl);
    }
  }
  return dedupePlaylistTracks(normalized).map((track) => {
    const artworkUrl = artworkByIdentity.get(buildPlaylistTrackIdentity(track));
    return artworkUrl ? { ...track, artworkUrl } : track;
  });
}

const getIdentifier = (value: string | string[] | undefined, prefix: string) => {
  const candidate = Array.isArray(value) ? value[0] : value;
  const text = String(candidate || "").trim();
  return text.startsWith(prefix) ? text.slice(prefix.length) : text || null;
};

const trackArtworkUrl = (
  extension: NonNullable<
    v.InferOutput<typeof trackSchema>["extension"]
  >[typeof PLAYLIST_TRACK_EXTENSION],
  releaseMbid: string | null,
) =>
  coverArtArchiveUrl(
    extension?.additional_metadata?.caa_release_mbid,
    extension?.additional_metadata?.caa_id,
    releaseMbid,
  );

const parseListenBrainzTrack = (track: v.InferOutput<typeof trackSchema>) => {
  const extension = track.extension?.[PLAYLIST_TRACK_EXTENSION] ?? {};
  const creator = String(track.creator || "").trim();
  const artistMbid = getIdentifier(extension.artist_identifiers, ARTIST_URI_PREFIX);
  const artistName = artistMbid ? (creator.split(";", 1)[0] ?? "").trim() : creator;
  const trackName = String(track.title || "").trim();
  if (!artistName || !trackName) return null;
  const duration = Number(track.duration);
  const releaseMbid = getIdentifier(extension.release_identifier, RELEASE_URI_PREFIX);
  return {
    artistName,
    trackName,
    albumName: String(track.album || "").trim() || null,
    trackMbid: getIdentifier(track.identifier, TRACK_URI_PREFIX),
    artistMbid,
    releaseMbid,
    durationMs: Number.isFinite(duration) ? duration : null,
    sourceAddedAt: toSourceAddedAt(Date.parse(String(extension.added_at))),
    artworkUrl: trackArtworkUrl(extension, releaseMbid),
  };
};

export function parseListenBrainzPlaylist(payload: unknown) {
  const stats = { incomplete: 0, duplicate: 0 };
  const raw = [];
  const tracks = v.parse(listenbrainzPlaylistEntrySchema, payload).playlist?.track ?? [];

  for (const track of tracks) {
    const parsed = parseListenBrainzTrack(track);
    if (!parsed) {
      stats.incomplete += 1;
      continue;
    }
    raw.push(parsed);
  }

  const normalized = dedupeListenBrainzTracks(raw);
  stats.duplicate = Math.max(0, raw.length - normalized.length);
  return { tracks: normalized, stats };
}
