import { randomUUID } from "node:crypto";
import * as v from "valibot";
import { db } from "../../config/db-sqlite.ts";
import type {
  LibraryTracksRow,
  LibraryMediaFilesRow,
  AudioProfilesRow,
  SoundGroupsRow,
} from "../../db/rows.ts";
import { readFeatures } from "../audioProfiles/profile.ts";
import { groupSongs, type Song } from "./group.ts";
import { assignTitles, titlePicker } from "./titles.ts";
import { groups, replaceGroups, tagsSql } from "./store.ts";

const sample = db.prepare<[], Pick<AudioProfilesRow, "file_id">>(`
  SELECT file_id FROM audio_profiles INDEXED BY audio_sample WHERE bpm>0 ORDER BY sample LIMIT 10000`);
type Source = Pick<LibraryTracksRow, "id"> &
  Pick<LibraryMediaFilesRow, "duration_ms"> &
  Pick<AudioProfilesRow, "file_id" | "bpm" | "features"> & {
    artist: string;
    year: number | null;
    albumCatalogTags: string | null;
    artistCatalogTags: string | null;
    trackCatalogTags: string | null;
    albumFileTags: string | null;
    artistFileTags: string | null;
    trackFileTags: string | null;
  };
const inputs = db.prepare<[string], Source>(`
  SELECT t.id,f.duration_ms,s.file_id,s.bpm,s.features,
    coalesce(t.artist_name,f.artist_tag,ar.name,'') AS artist,
    CAST(substr(a.release_date,1,4) AS INTEGER) AS year,
    ${tagsSql("albums", "a.id", "catalog")} AS albumCatalogTags,
    ${tagsSql("artists", "a.artist_id", "catalog")} AS artistCatalogTags,
    ${tagsSql("tracks", "t.id", "catalog")} AS trackCatalogTags,
    ${tagsSql("albums", "a.id", "file")} AS albumFileTags,
    ${tagsSql("artists", "a.artist_id", "file")} AS artistFileTags,
    ${tagsSql("tracks", "t.id", "file")} AS trackFileTags
  FROM json_each(?) ids CROSS JOIN library_media_files f ON f.id=ids.value
  CROSS JOIN audio_profiles s ON s.file_id=f.id CROSS JOIN library_tracks t ON t.id=f.track_id
  LEFT JOIN library_albums a ON a.id=f.album_id LEFT JOIN library_artists ar ON ar.id=a.artist_id
  WHERE s.bpm>0 AND f.available=1`);
function tags(row: Source) {
  const weights = new Map<string, number>();
  function add(source: string | null, weight: number) {
    if (!source) return;
    const keys = source.split("|");
    for (const key of keys)
      weights.set(key, Math.max(weights.get(key) ?? 0, weight * Math.min(1, 8 / keys.length)));
  }
  const hasCatalog = Boolean(row.albumCatalogTags || row.artistCatalogTags || row.trackCatalogTags);
  add(row.albumCatalogTags, 1);
  add(row.artistCatalogTags, 0.65);
  add(row.trackCatalogTags, 0.5);
  if (hasCatalog) {
    add(row.trackFileTags, 0.25);
  } else {
    add(row.trackFileTags, 1);
    add(row.albumFileTags, 0.65);
    add(row.artistFileTags, 0.38);
  }
  return weights;
}

function loadPage(files: number[], songs: Map<number, Song>) {
  for (const row of inputs.all(JSON.stringify(files))) {
    const artist = row.artist
      .toLowerCase()
      .replace(/^the | (?:feat[.․]?|ft\.|featuring) .*/g, "")
      .normalize("NFKD")
      .replace(/[^\p{L}\p{N}]/gu, "");
    const values = row.features && readFeatures(row.features);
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
