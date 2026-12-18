import * as v from "valibot";
import {
  buildPlaylistTrackIdentity,
  dedupePlaylistTracks,
  toSourceAddedAt,
  type SourceAddedAt,
} from "../playlists/playlistTracks.ts";
import { lenient, lenientText } from "../integrationData.ts";
import { catalogueTrackIds, isrcKey, NO_CATALOGUE_IDS } from "./catalogueIds.ts";

const spotifyPlaylistTrackSchema = lenient(
  v.nullable(
    v.looseObject({
      type: lenientText,
      name: lenientText,
      duration_ms: lenient(v.number()),
      artists: lenient(v.array(v.fallback(v.looseObject({ name: lenientText }), {}))),
      album: lenient(v.looseObject({ name: lenientText })),
      external_ids: lenient(v.looseObject({ isrc: lenientText })),
    }),
  ),
);

export const spotifyPlaylistItemSchema = v.fallback(
  v.nullable(
    v.looseObject({
      added_at: lenientText,
      item: spotifyPlaylistTrackSchema,
      track: spotifyPlaylistTrackSchema,
    }),
  ),
  null,
);

export type SpotifyPlaylistItem = v.InferOutput<typeof spotifyPlaylistItemSchema>;

const spotifyTrack = (item: SpotifyPlaylistItem) => item?.item ?? item?.track;

export const spotifyIdKeys = (items: SpotifyPlaylistItem[]) =>
  items.map((item) => isrcKey(spotifyTrack(item)?.external_ids?.isrc));

type ExcludedSpotifyEntry = {
  position: number | undefined;
  reason: string;
  artistName?: string;
  trackName?: string | null;
};

type ParsedSpotifyTrack = {
  artistName: string;
  trackName: string;
  albumName: string | null;
  durationMs: number | null;
  sourceAddedAt: SourceAddedAt;
} & ReturnType<typeof catalogueTrackIds>;

const excludedSpotifyEntry = (
  position: number,
  stat: "unavailable" | "podcast" | "incomplete",
  trackName?: string | null,
) => ({
  kind: "excluded" as const,
  stat,
  entry:
    trackName !== undefined
      ? { position, reason: stat, trackName: trackName || null }
      : { position, reason: stat },
});

function buildParsedSpotifyTrack(
  item: SpotifyPlaylistItem,
  track: NonNullable<ReturnType<typeof spotifyTrack>>,
  artistName: string,
  trackName: string,
  ids: typeof NO_CATALOGUE_IDS,
): ParsedSpotifyTrack {
  const durationMs = Number(track.duration_ms);
  return {
    artistName,
    trackName,
    albumName: String(track.album?.name || "").trim() || null,
    durationMs: durationMs > 0 ? durationMs : null,
    // Spotify reports 1970-01-01 for tracks added before it recorded dates.
    sourceAddedAt: toSourceAddedAt(Date.parse(String(item?.added_at))),
    ...catalogueTrackIds(ids, [isrcKey(track.external_ids?.isrc)]),
  };
}

function parseSpotifyEntry(
  item: SpotifyPlaylistItem,
  position: number,
  ids: typeof NO_CATALOGUE_IDS,
):
  | { kind: "track"; track: ParsedSpotifyTrack }
  | {
      kind: "excluded";
      stat: "unavailable" | "podcast" | "incomplete";
      entry: ExcludedSpotifyEntry;
    } {
  const track = spotifyTrack(item);
  if (!track) return excludedSpotifyEntry(position, "unavailable");
  if (track.type && track.type !== "track") {
    return excludedSpotifyEntry(position, "podcast", track.name);
  }
  const trackName = String(track.name || "").trim();
  const artistName = String(track.artists?.[0]?.name || "").trim();
  if (!trackName || !artistName) {
    return excludedSpotifyEntry(position, "incomplete", trackName);
  }
  return {
    kind: "track",
    track: buildParsedSpotifyTrack(item, track, artistName, trackName, ids),
  };
}

export function parseSpotifyPlaylistItems(
  items: SpotifyPlaylistItem[] = [],
  ids = NO_CATALOGUE_IDS,
) {
  const stats = {
    sourceItems: items.length,
    itemOnly: 0,
    unavailable: 0,
    podcast: 0,
    incomplete: 0,
    duplicate: 0,
  };
  const raw: ParsedSpotifyTrack[] = [];
  const positions: number[] = [];
  const excluded: ExcludedSpotifyEntry[] = [];
  for (const [index, item] of items.entries()) {
    const position = index + 1;
    if (item?.item && !item.track) stats.itemOnly += 1;
    const parsed = parseSpotifyEntry(item, position, ids);
    if (parsed.kind === "excluded") {
      stats[parsed.stat] += 1;
      excluded.push(parsed.entry);
      continue;
    }
    raw.push(parsed.track);
    positions.push(position);
  }
  const tracks = dedupePlaylistTracks(raw);
  stats.duplicate = Math.max(0, raw.length - tracks.length);
  const seen = new Set<string>();
  for (const [index, track] of raw.entries()) {
    const identity = buildPlaylistTrackIdentity(track);
    if (seen.has(identity)) {
      excluded.push({
        position: positions[index],
        reason: "duplicate",
        artistName: track.artistName,
        trackName: track.trackName,
      });
    }
    seen.add(identity);
  }
  return { tracks, stats, excluded };
}
