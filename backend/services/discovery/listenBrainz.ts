import * as v from "valibot";
import { db } from "../../config/db-sqlite.ts";
import { buildArtistMatchKeySet, matchesArtistKeys } from "../../../lib/artistMatch.ts";
import { deezerPreviewSearchPath } from "../../../lib/deezerPreview.ts";
import { listenbrainzRequest, listenbrainzTopArtistsSchema } from "../apiClients/listenbrainz.ts";
import { lenient, lenientCount, lenientText, readMany, readOne } from "../integrationData.ts";
import { getListenHistory } from "../listeningHistory.ts";
import {
  loadWeeklyEdition,
  weeklyEditions,
  weeklyMix,
} from "../importLists/listenbrainzPlaylists.ts";
import {
  coverArtArchiveUrl,
  dedupeListenBrainzTracks,
  type ListenBrainzTrack,
} from "../importLists/listenbrainzTracks.ts";
import type { PlaylistTrack } from "../playlists/playlistTracks.ts";
import { withOwnedTracks } from "../queueTracks.ts";
import { getBlockedArtistKeys } from "./feedback.ts";
import { getBlockedTagKeys, hasBlockedTag } from "./blockedTags.ts";
import { getCachedArtistsByMbid } from "../providers/metadataProvider.ts";
import { browseCoverStyle, browseCoverUrl } from "./browseCovers.ts";
import { logger, safeLogDiagnostic } from "../logger.ts";

const unheardSongs = db.prepare<[string, number], { position: number }>(`
  SELECT candidate.key AS position FROM json_each(?) AS candidate
  WHERE NOT EXISTS (
    SELECT 1 FROM play_events WHERE user_id = ?
    AND artist = candidate.value ->> 'artistName' COLLATE NOCASE
    AND title = candidate.value ->> 'trackName' COLLATE NOCASE
  ) ORDER BY candidate.key LIMIT 12
`);

const listener = v.looseObject({ user_name: v.string(), similarity: v.number() });
const similarUsers = v.looseObject({ payload: v.array(v.unknown()) });
const recordings = v.looseObject({ payload: v.looseObject({ recordings: v.array(v.unknown()) }) });
const recording = v.looseObject({
  artist_name: v.string(),
  track_name: v.string(),
  release_name: lenientText,
  recording_mbid: lenientText,
  artist_mbids: lenient(v.array(v.nullable(v.string()))),
  release_mbid: lenientText,
  caa_id: lenientCount,
  caa_release_mbid: lenientText,
});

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

async function topRecordings(username: string) {
  const endpoint = "/1/stats/user/" + encodeURIComponent(username) + "/recordings";
  const source = { service: "ListenBrainz", endpoint };
  const raw = await listenbrainzRequest(
    endpoint,
    { count: 50, range: "month" },
    { ttlSeconds: 3600 },
  );
  if (raw == null) return [];
  const data = readOne(recordings, raw, source);
  return dedupeListenBrainzTracks(
    readMany(recording, data.payload.recordings, source).map((row) => ({
      artistName: row.artist_name,
      artistMbid: row.artist_mbids?.find((id): id is string => Boolean(id)),
      trackName: row.track_name,
      trackMbid: row.recording_mbid,
      albumName: row.release_name,
      releaseMbid: row.release_mbid,
      artworkUrl: coverArtArchiveUrl(row.caa_release_mbid, row.caa_id, row.release_mbid),
    })),
  );
}

async function profileArtists(profile: string) {
  const endpoint = "/1/stats/user/" + encodeURIComponent(profile) + "/artists";
  const monthly = await listenbrainzRequest(
    endpoint,
    { count: 50, range: "month" },
    { ttlSeconds: 3600 },
  ).catch(() => null);
  const raw =
    monthly ??
    (await listenbrainzRequest(
      endpoint,
      { count: 50, range: "all_time" },
      { ttlSeconds: 3600 },
    ).catch(() => null));
  return (
    readOne(listenbrainzTopArtistsSchema, raw, { service: "ListenBrainz", endpoint }).payload
      ?.artists ?? []
  );
}

export async function musicNeighbor(userId: number) {
  const profile = getListenHistory(userId).listenbrainz;
  if (!profile) return null;
  const endpoint = "/1/user/" + encodeURIComponent(profile) + "/similar-users";
  const source = { service: "ListenBrainz", endpoint };
  const rawSimilar = await listenbrainzRequest(endpoint, {}, { ttlSeconds: 86400 });
  if (rawSimilar == null) return null;
  const people = readMany(listener, readOne(similarUsers, rawSimilar, source).payload, source);
  const matches = people
    .filter(
      (p) =>
        p.similarity > 0 &&
        p.user_name.trim() &&
        p.user_name.toLowerCase() !== profile.toLowerCase(),
    )
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, 7);
  if (!matches.length) return null;
  const start = Math.floor(Date.now() / 86400000) % matches.length;
  const candidates = [...matches.slice(start), ...matches.slice(0, start)].slice(0, 3);
  const artistsPromise = profileArtists(profile);
  let chosen: {
    username: string;
    allowed: ListenBrainzTrack[];
    unheard: ListenBrainzTrack[];
  } | null = null;
  for (const candidate of candidates) {
    const songs = await topRecordings(candidate.user_name).catch((error) => {
      logger.warn("discovery", "Failed to load ListenBrainz neighbor recordings", {
        reason: safeLogDiagnostic(error),
      });
      return [];
    });
    if (!songs.length) continue;
    const allowed = await visible(userId, songs);
    const unheard = unheardSongs
      .all(JSON.stringify(allowed), userId)
      .flatMap(({ position }) => allowed[position] ?? []);
    if (unheard.length) {
      chosen = { username: candidate.user_name, allowed, unheard };
      break;
    }
  }
  const artists = await artistsPromise;
  if (!chosen) return null;
  const mine = buildArtistMatchKeySet(
    artists.map((artist) => ({
      name: artist.artist_name,
      mbid: artist.artist_mbids?.find((id): id is string => Boolean(id)) ?? artist.artist_mbid,
    })),
  );
  const sharedArtists = [
    ...new Set(chosen.allowed.filter((t) => matchesArtistKeys(t, mine)).map((t) => t.artistName)),
  ].slice(0, 3);
  return { username: chosen.username, sharedArtists, tracks: playableTracks(chosen.unheard) };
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
