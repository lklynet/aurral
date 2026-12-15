import { db } from "../../config/db-sqlite.ts";
import type { AudioProfilesRow } from "../../db/rows.ts";
import { playedSongKey } from "../playedSongKey.ts";
import { buildWrappedAlbumIndex, resolveCanonicalAlbumKey, type WrappedPlay } from "./metrics.ts";

const playTempos = db.prepare<[string], Pick<AudioProfilesRow, "bpm"> & { reference: string }>(`
  SELECT wanted.value AS reference, (
    SELECT audio.bpm FROM library_media_files AS file
    JOIN audio_profiles AS audio ON audio.file_id = file.id
    WHERE file.track_id = coalesce(
      wanted.value ->> 'id',
      (SELECT id FROM library_tracks WHERE identity_key = wanted.value ->> 'key'),
      (SELECT id FROM library_tracks WHERE mbid = wanted.value ->> 'mbid' LIMIT 1)
    ) AND file.available = 1 AND audio.bpm > 0
    AND ((wanted.value ->> 'album') IS NULL OR file.album_id = wanted.value ->> 'album')
    ORDER BY file.id LIMIT 1
  ) AS bpm FROM json_each(?) AS wanted
`);

function median(values: number[]) {
  if (!values.length) return;
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  const high = values[mid] ?? 0;
  return Math.round(values.length % 2 ? high : ((values[mid - 1] ?? high) + high) / 2);
}

function loadTempos(plays: WrappedPlay[]) {
  const references = plays.map((play) => {
    const id =
      play.libraryTrackId ??
      (play.source === "aurral" && play.eventTrackId && /^\d+$/.test(play.eventTrackId)
        ? Number(play.eventTrackId)
        : undefined);
    return JSON.stringify({
      id,
      key: playedSongKey(play.eventTrackId) ?? play.eventTrackId,
      mbid: play.trackMbid,
      album: play.libraryAlbumId,
    });
  });
  if (!references.length) return [];
  const rows = playTempos.all(JSON.stringify([...new Set(references)]));
  const tempos = new Map(rows.map(({ reference, bpm }) => [reference, bpm]));
  return references.map((reference) => tempos.get(reference));
}

function untaggedAlbumKey(play: WrappedPlay) {
  return play.libraryAlbumId && !play.albumMbid ? (play.albumKey ?? undefined) : undefined;
}

export function profileListening(plays: WrappedPlay[], hours: number[], albums: { key: string }[]) {
  const tempos = loadTempos(plays);
  const all: number[] = [];
  const albumIndex = buildWrappedAlbumIndex(plays);
  const topAlbums = new Map(
    albums.map(({ key }) => [
      key,
      { bpms: [] as number[], libraryKey: undefined as string | undefined },
    ]),
  );
  const periods = [6, 12, 18, 0].map((startHour) => ({
    startHour,
    plays: 0,
    tempos: [] as number[],
    albums: new Map<string, { play: WrappedPlay; count: number }>(),
  }));
  for (const [position, play] of plays.entries()) {
    const bpm = tempos[position];
    const hour = hours[position] ?? 0;
    const period = periods.find((part) => part.startHour === Math.floor(hour / 6) * 6);
    if (!period) continue;
    period.plays++;
    if (bpm) {
      period.tempos.push(bpm);
      all.push(bpm);
    }
    if (!play.album) continue;
    const key = resolveCanonicalAlbumKey(play, albumIndex);
    const entry = period.albums.get(key) ?? { play, count: 0 };
    entry.count++;
    period.albums.set(key, entry);
    const album = topAlbums.get(key);
    if (!album) continue;
    if (bpm) album.bpms.push(bpm);
    album.libraryKey ??= untaggedAlbumKey(play);
  }
  return {
    albums: [...topAlbums.values()].map(({ bpms, libraryKey }) => ({
      bpm: median(bpms),
      libraryKey,
    })),
    listening: {
      analyzedPlays: all.length,
      medianBpm: median(all),
      periods: periods
        .filter((period) => period.plays)
        .map((period) => {
          const winner = [...period.albums.values()].sort((a, b) => b.count - a.count)[0]?.play;
          return {
            startHour: period.startHour,
            plays: period.plays,
            medianBpm: median(period.tempos),
            album: winner?.album
              ? {
                  title: winner.album,
                  artist: winner.albumArtist || winner.artist,
                  mbid: winner.albumMbid,
                }
              : null,
          };
        }),
    },
  };
}
