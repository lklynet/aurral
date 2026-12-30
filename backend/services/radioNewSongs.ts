import { artistMatchKeys, matchesArtistKeys } from "../../lib/artistMatch.ts";
import type { RelatedTrack } from "../../lib/metadataMappers.ts";
import { UUID_REGEX } from "../../lib/uuid.ts";
import { db } from "../config/db-sqlite.ts";
import { youtubeLimited } from "./apiClients/youtubeLimit.ts";
import { getBlockedTagKeys, hasBlockedTag } from "./discovery/blockedTags.ts";
import { getBlockedArtistKeys } from "./discovery/feedback.ts";
import { favoriteSongKey } from "./flows/favoriteTracks.ts";
import { getDownloadClient } from "./download/downloadClientSettings.ts";
import { buildImageProxyUrl } from "./imageProxyService.ts";
import { resolveLibraryTracks } from "./libraryTrackLookup.ts";
import { getRelatedTracks } from "./providers/metadataProvider.ts";
import { toQueueTracks } from "./queueTracks.ts";
import { buildRadio, DEFAULT_LIMIT, withinBudget, type RadioOptions } from "./radio.ts";

const NEW_SONG_SHARE = 0.2;
const MAX_SEED_SONGS = 5;

const recordingId = db.prepare<[string, string], { mbid: string | null }>(
  "SELECT mbid FROM library_tracks WHERE id = ? OR identity_key = ?",
);

const canPlayNewSongs = () => getDownloadClient("ytdlp").isConfigured() && !youtubeLimited();

function seedRecordings(refs: string[]) {
  const ids = new Set<string>();
  for (const ref of refs) {
    const mbid = recordingId.get(ref, ref)?.mbid?.toLowerCase();
    if (mbid && UUID_REGEX.test(mbid)) ids.add(mbid);
    if (ids.size === MAX_SEED_SONGS) break;
  }
  return [...ids];
}

/** Songs people play alongside the seeds, closest first but drawn a little differently each time. */
async function similarSongs(seeds: string[], random: () => number) {
  const lists = await Promise.all(seeds.map((id) => withinBudget(getRelatedTracks(id), [])));
  const found = new Map<string, { song: RelatedTrack; score: number }>();
  for (const list of lists) {
    for (const [rank, song] of list.entries()) {
      const entry = found.get(song.recordingId) ?? { song, score: 0 };
      entry.score += 1 / (5 + rank);
      found.set(song.recordingId, entry);
    }
  }
  return [...found.values()]
    .map(({ song, score }) => ({ song, order: -Math.log(1 - random()) / score }))
    .sort((left, right) => left.order - right.order)
    .map(({ song }) => song);
}

type KnownSong = { artistName: string; trackName: string; trackMbid?: string | null };

function withoutUnwanted(
  songs: RelatedTrack[],
  userId: number | null,
  heard: string[],
  avoid: KnownSong[],
) {
  const seen = new Set(
    [...heard, ...avoid.map(({ trackMbid }) => trackMbid ?? "")].map((id) => id.toLowerCase()),
  );
  const avoided = new Set(
    avoid.map(({ artistName, trackName }) => favoriteSongKey(artistName, trackName)),
  );
  const blockedArtists = userId ? getBlockedArtistKeys(userId) : new Set<string>();
  const blockedTags = getBlockedTagKeys(userId);
  const wanted = songs
    .filter((song) => !seen.has(song.recordingId) && !hasBlockedTag(song.genres, blockedTags))
    .map((song) => ({
      artistName: song.artistName,
      artistMbid: song.artistId,
      trackName: song.title,
      trackMbid: song.recordingId,
      albumName: song.albumTitle,
      albumMbid: song.albumId,
      durationMs: song.durationMs,
      cover: song.cover,
    }))
    .filter(
      (song) =>
        !matchesArtistKeys(song, blockedArtists) &&
        !avoided.has(favoriteSongKey(song.artistName, song.trackName)),
    );
  // The same song on another album isn't new either, so its name alone also counts.
  const owned = resolveLibraryTracks(
    [...wanted, ...wanted.map(({ artistName, trackName }) => ({ artistName, trackName }))],
    { ownedOnly: true },
  );
  return wanted.filter((_, index) => !owned[index] && !owned[wanted.length + index]);
}

type NewSong = ReturnType<typeof withoutUnwanted>[number];

const toNewSong = (song: NewSong) => ({
  id: song.trackMbid,
  title: song.trackName,
  artist: song.artistName,
  album: song.albumName,
  streamPath: `/previews?${new URLSearchParams({
    artistName: song.artistName,
    trackName: song.trackName,
    albumName: song.albumName,
    trackMbid: song.trackMbid,
    ...(song.durationMs && { durationMs: String(song.durationMs) }),
  })}`,
  durationMs: song.durationMs,
  artistMbid: song.artistMbid,
  albumMbid: song.albumMbid,
  trackMbid: song.trackMbid,
  artworkUrl: buildImageProxyUrl(song.cover),
});

function pickNewSongs(songs: NewSong[], picked: NewSong[], count: number) {
  const artists = new Set(picked.flatMap(artistMatchKeys));
  const next: NewSong[] = [];
  for (const song of songs) {
    if (picked.length + next.length >= count) break;
    if (matchesArtistKeys(song, artists)) continue;
    for (const key of artistMatchKeys(song)) artists.add(key);
    next.push(song);
  }
  return [...picked, ...next];
}

/**
 * A station where every fifth song is new. New songs also replace the loosely related ones that
 * fill a station when the Library has too few that fit.
 */
export async function radioWithNewSongs({
  heard = [],
  avoid = [],
  ...options
}: RadioOptions & { heard?: string[]; avoid?: KnownSong[] }) {
  const limit = options.limit ?? DEFAULT_LIMIT;
  if (!canPlayNewSongs()) {
    return { tracks: toQueueTracks(await buildRadio(options)), newSongs: [] };
  }
  const random = options.random ?? Math.random;
  const nearSeed = similarSongs(seedRecordings(options.seed.trackIds ?? []), random);
  const fitting = await buildRadio({ ...options, onlyFitting: true });
  const share = Math.round(limit * NEW_SONG_SHARE);
  // Some Library songs always stay, so the station goes on when no new song can play.
  const wanted = Math.min(Math.max(share, limit - fitting.length), limit - share);
  let picked: NewSong[] = [];
  // A long station runs out of songs close to where it started, so its own songs lead on.
  for (const nearby of [
    () => nearSeed,
    () => similarSongs(seedRecordings(fitting.map(String)), random),
  ]) {
    if (picked.length >= wanted) break;
    const songs = withoutUnwanted(await nearby(), options.userId, heard, avoid);
    picked = pickNewSongs(songs, picked, wanted);
  }
  const room = limit - picked.length;
  const trackIds = fitting.length >= room ? fitting : await buildRadio(options);
  return { tracks: toQueueTracks(trackIds.slice(0, room)), newSongs: picked.map(toNewSong) };
}
