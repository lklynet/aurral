import { randomUUID } from "node:crypto";
import * as v from "valibot";
import { db } from "../../config/db-sqlite.ts";
import type {
  LibraryTracksRow,
  LibraryMediaFilesRow,
  ShuffleSongsRow,
  SoundGroupsRow,
  SoundProfilesRow,
} from "../../db/rows.ts";
import { summarizeBeats } from "../smartShuffle/fingerprint.ts";
import { groupSongs, type Song } from "./group.ts";
import { assignTitles, titlePicker } from "./titles.ts";
import { groups, replaceGroups, tagsSql } from "./store.ts";

const sample = db.prepare<[], Pick<ShuffleSongsRow, "file_id">>(`
  SELECT file_id FROM shuffle_songs INDEXED BY shuffle_sample WHERE bpm>0 ORDER BY sample LIMIT 10000`);
type Source = Pick<LibraryTracksRow, "id"> &
  Pick<LibraryMediaFilesRow, "duration_ms"> &
  Pick<ShuffleSongsRow, "file_id" | "bpm" | "beats"> & {
    features: Buffer | null;
    artist: string;
    year: number | null;
    trackTags: string | null;
    albumTags: string | null;
    artistTags: string | null;
  };
const inputs = db.prepare<[string], Source>(`
  SELECT t.id,f.duration_ms,s.file_id,s.bpm,p.features, CASE WHEN p.features IS NULL THEN s.beats END AS beats,
    coalesce(t.artist_name,f.artist_tag,ar.name,'') AS artist,
    CAST(substr(a.release_date,1,4) AS INTEGER) AS year,
    ${tagsSql("tracks", "t.id")} AS trackTags,
    ${tagsSql("albums", "a.id")} AS albumTags,
    ${tagsSql("artists", "a.artist_id")} AS artistTags
  FROM json_each(?) ids CROSS JOIN library_media_files f ON f.id=ids.value
  CROSS JOIN shuffle_songs s ON s.file_id=f.id CROSS JOIN library_tracks t ON t.id=f.track_id
  LEFT JOIN sound_profiles p ON p.file_id=f.id
  LEFT JOIN library_albums a ON a.id=f.album_id LEFT JOIN library_artists ar ON ar.id=a.artist_id
  WHERE s.bpm>0 AND f.available=1`);
const saveProfile = db.prepare<SoundProfilesRow>(
  `INSERT OR IGNORE INTO sound_profiles(file_id,features)
   SELECT file_id,@features FROM shuffle_songs WHERE file_id=@file_id AND bpm>0`,
);
const savePage = db.transaction((page: SoundProfilesRow[]) => {
  for (const profile of page) saveProfile.run(profile);
});

function tags(row: Source) {
  const weights = new Map<string, number>();
  function add(source: string | null, weight: number) {
    if (!source) return;
    const keys = source.split("|");
    for (const key of keys)
      weights.set(key, Math.max(weights.get(key) ?? 0, weight * Math.min(1, 8 / keys.length)));
  }
  add(row.trackTags, 1);
  add(row.albumTags, 0.65);
  add(row.artistTags, 0.38);
  return weights;
}

function features(row: Source, pending: SoundProfilesRow[]) {
  if (row.features)
    return Array.from(
      new Float64Array(row.features.buffer, row.features.byteOffset, row.features.byteLength / 8),
    );
  const values = row.beats && summarizeBeats(row.beats);
  pending.push({
    file_id: row.file_id,
    features: Buffer.from(new Float64Array(values ?? []).buffer),
  });
  return values;
}

function loadPage(files: number[], songs: Map<number, Song>) {
  const pending: SoundProfilesRow[] = [];
  for (const row of inputs.all(JSON.stringify(files))) {
    const artist = row.artist
      .toLowerCase()
      .replace(/^the | (?:feat[.․]?|ft\.|featuring) .*/g, "")
      .normalize("NFKD")
      .replace(/[^\p{L}\p{N}]/gu, "");
    const values = features(row, pending);
    if (!row.bpm || !values?.length || !artist || songs.has(row.id)) continue;
    songs.set(row.id, {
      id: row.id,
      artist,
      year: row.year ?? 0,
      duration: row.duration_ms,
      bpm: row.bpm,
      features: values,
      tags: tags(row),
    });
  }
  if (pending.length) savePage(pending);
}

function identify(
  songs: Song[][],
  previous: SoundGroupsRow[],
  pick: ReturnType<typeof titlePicker>,
) {
  const prior = previous.map((row) => ({
    ...row,
    ids: new Set(v.parse(v.array(v.number()), JSON.parse(row.members))),
  }));
  const results = songs.map((group) => {
    const ids = group.map((s) => s.id);
    const match = prior.find((old) => {
      const shared = ids.filter((id) => old.ids.has(id)).length;
      return shared >= 0.7 * (ids.length + old.ids.size - shared);
    });
    return {
      id: match?.id ?? `sound-${randomUUID()}`,
      title: match?.title ?? null,
      members: JSON.stringify(ids),
      group,
    };
  });
  assignTitles(results, pick);
  return results.map(({ id, title, members }) => ({ id, title, members }));
}

export async function refreshGroups(changes: number, rest: () => Promise<void>) {
  const files = sample
    .all()
    .map((r) => r.file_id)
    .sort((a, b) => a - b);
  const songs = new Map<number, Song>();
  for (let i = 0; i < files.length; i += 64) {
    loadPage(files.slice(i, i + 64), songs);
    await rest();
  }
  const library = [...songs.values()].sort((a, b) => a.id - b.id);
  const pick = titlePicker(library);
  const found = await groupSongs(library, rest);
  const next = identify(found, groups.all(), pick);
  await rest();
  replaceGroups(next, files.length, changes);
}
