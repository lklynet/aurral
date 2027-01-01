import { matchesArtistKeys } from "../../../lib/artistMatch.ts";
import { deezerPreviewSearchPath } from "../../../lib/deezerPreview.ts";
import {
  loadWeeklyEdition,
  weeklyEditions,
  weeklyMix,
} from "../importLists/listenbrainzPlaylists.ts";
import type { ListenBrainzTrack } from "../importLists/listenbrainzTracks.ts";
import type { PlaylistTrack } from "../playlists/playlistTracks.ts";
import { withOwnedTracks } from "../queueTracks.ts";
import { getBlockedArtistKeys } from "./feedback.ts";
import { getBlockedTagKeys, hasBlockedTag } from "./blockedTags.ts";
import { getCachedArtistsByMbid } from "../providers/metadataProvider.ts";
import { browseCoverStyle, browseCoverUrl } from "./browseCovers.ts";

async function visible<T extends PlaylistTrack>(userId: number, tracks: T[]) {
  const blocked = getBlockedArtistKeys(userId);
  const tags = getBlockedTagKeys(userId);
  const artists = tags.size
    ? await getCachedArtistsByMbid(tracks.flatMap((t) => t.artistMbid ?? []))
    : null;
  return tracks.filter(
    (track) =>
      !matchesArtistKeys(track, blocked) &&
      !hasBlockedTag(artists?.get(track.artistMbid ?? "")?.genres, tags),
  );
}

export function playableTracks(tracks: ListenBrainzTrack[]) {
  return withOwnedTracks(
    tracks.map(
      ({
        artistName,
        artistMbid,
        trackName,
        trackMbid,
        albumName,
        albumMbid,
        durationMs,
        artworkUrl,
      }) => ({
        artistName,
        artistMbid,
        trackName,
        trackMbid,
        albumName,
        albumMbid,
        durationMs,
        preview_url: deezerPreviewSearchPath(artistName, trackName, durationMs),
        artworkUrl: artworkUrl ?? null,
        deezerAlbumId: null,
      }),
    ),
  ).map((track) => ({ ...track, durationMs: track.owned?.durationMs ?? track.durationMs }));
}

async function describe(userId: number, mix: Awaited<ReturnType<typeof weeklyMix>>) {
  const { id, name, timestamp } = mix;
  const tracks = await visible(userId, mix.tracks);
  const lead = tracks[0];
  if (!lead)
    throw Object.assign(new Error("No available tracks"), {
      statusCode: 404,
      code: "PLAYLIST_NOT_FOUND",
    });
  const cover = {
    title: name,
    ...browseCoverStyle("listenbrainz", id),
    artist: { artistName: lead.artistName, artistMbid: lead.artistMbid },
  };
  const updatedAt = timestamp ? new Date(timestamp).toISOString() : null;
  const card = {
    id,
    provider: "listenbrainz" as const,
    name,
    description: null,
    curator: null,
    updatedAt,
    trackCount: tracks.length,
    artworkUrl: browseCoverUrl("listenbrainz", id, cover),
  };
  return { card, cover, tracks, stats: mix.stats };
}

export async function listenBrainzMix(userId: number, id: string) {
  return describe(userId, await weeklyMix(userId, id));
}

export async function weeklyCards(userId: number) {
  const editions = await weeklyEditions(userId);
  const cards = await Promise.allSettled(
    editions.map(async (edition) => {
      const mix = await loadWeeklyEdition(edition);
      return (await describe(userId, mix)).card;
    }),
  );
  return cards.flatMap((card) => (card.status === "fulfilled" ? [card.value] : [])).reverse();
}
