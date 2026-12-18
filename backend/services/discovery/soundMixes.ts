import * as v from "valibot";
import { matchesArtistKeys } from "../../../lib/artistMatch.ts";
import { shuffle } from "../../../lib/shuffle.ts";
import { audioAnalysisEnabled } from "../../config/constants.ts";
import { db } from "../../config/db-sqlite.ts";
import type { LibraryTracksRow, SoundGroupsRow } from "../../db/rows.ts";
import { readProfiles } from "../audioProfiles/readProfiles.ts";
import { effectiveTrackGenreKeysExpr } from "../libraryQuery/effectiveGenres.ts";
import { closeDistance, nearestDistance, normalize } from "../soundGroups/profile.ts";
import { groups, groupById } from "../soundGroups/store.ts";
import { getBlockedArtistKeys } from "./feedback.ts";
import { getBlockedTagKeys } from "./blockedTags.ts";
import type { Mix } from "./mixes.ts";

type Member = Pick<LibraryTracksRow, "id"> & {
  name: string;
  mbid: string | null;
  artistId: number | null;
  genres: string | null;
};

const members = db.prepare<[number, string], Member>(`
  SELECT t.id, coalesce(t.artist_name,f.artist_tag,ar.name,'') AS name,
    coalesce(t.artist_mbid,ar.mbid) AS mbid,ar.id AS artistId,
    CASE WHEN ? THEN ${effectiveTrackGenreKeysExpr("a.id", "ar.id", "t.id")} END AS genres
  FROM json_each(?) ids CROSS JOIN library_tracks t ON t.id=ids.value
  CROSS JOIN library_media_files f ON f.id=(
    SELECT min(m.id) FROM library_media_files m CROSS JOIN audio_profiles p ON m.id=p.file_id
    WHERE m.track_id=t.id AND m.available=1 AND length(p.features)>0
  )
  LEFT JOIN library_albums a ON a.id=f.album_id LEFT JOIN library_artists ar ON ar.id=a.artist_id
  ORDER BY ids.key`);

function visibleMix(userId: number) {
  const blocked = getBlockedArtistKeys(userId);
  const tags = getBlockedTagKeys(userId);
  return (group: SoundGroupsRow): Mix | null => {
    const songs = members
      .all(Number(tags.size > 0), group.members)
      .filter(
        (song) =>
          !matchesArtistKeys({ name: song.name, mbid: song.mbid, id: song.artistId }, blocked) &&
          !song.genres?.split("|").some((key) => tags.has(key)),
      );
    if (songs.length < 10) return null;
    const artists = songs.slice(0, 3).map((s) => s.name);
    return {
      id: group.id,
      name: group.title ?? artists.slice(0, 2).join(" + "),
      description: artists.join(", "),
      trackIds: songs.map((s) => s.id),
    };
  };
}

export function soundMix(userId: number, id: string) {
  const row = audioAnalysisEnabled && groupById.get(id);
  return row ? visibleMix(userId)(row) : null;
}

const MIXES_PER_WEEK = 6;

function personalPicks(rows: SoundGroupsRow[], seeds: number[]) {
  if (rows.length < 2 || !seeds.length) return [];
  const groups = rows.map((row) => ({
    row,
    ids: v.parse(v.array(v.number()), JSON.parse(row.members)).slice(0, 3),
  }));
  const profiles = readProfiles([...new Set([...seeds, ...groups.flatMap((group) => group.ids)])]);
  normalize([...profiles.values()]);
  const tracks = (ids: number[]) => ids.flatMap((id) => profiles.get(id) ?? []);
  const recent = tracks(seeds);
  return groups
    .map(({ row, ids }) => ({ row, cost: nearestDistance(recent, tracks(ids)) }))
    .filter(({ cost }) => cost <= closeDistance)
    .sort((a, b) => a.cost - b.cost)
    .slice(0, 2)
    .map(({ row }) => row);
}

export function soundMixes(userId: number, week: number, random: () => number, seeds: number[]) {
  const rows = audioAnalysisEnabled ? groups.all() : [];
  if (!rows.length) return [];
  const shuffled = shuffle(rows, (size) => Math.floor(random() * size));
  const picks = personalPicks(shuffled, seeds);
  const order = shuffled.filter((row) => !picks.includes(row));
  const slots = MIXES_PER_WEEK - picks.length;
  if (order.length > slots) {
    const offset = (week * slots) % order.length;
    order.push(...order.splice(0, offset));
  }
  const visible = visibleMix(userId);
  const result: Mix[] = [];
  for (const row of [...picks, ...order]) {
    const mix = visible(row);
    if (mix) result.push(mix);
    if (result.length === MIXES_PER_WEEK) break;
  }
  return result;
}
