import {
  smartGroups,
  smartValueLabel,
  type SmartTextField,
  type SmartRule,
  creditRoles,
  type SmartField,
  type SmartRecipe,
} from "../../../lib/smartPlaylist.ts";
import { searchKey } from "../../../lib/searchText.ts";
import { getLibraryGenreStats } from "../libraryQuery/genres.ts";
import { db } from "../../config/db-sqlite.ts";
import { audioAnalysisEnabled } from "../../config/constants.ts";
import type { AudioProfilesRow, LibraryTracksRow } from "../../db/rows.ts";
import { getMetadataBaseUrl } from "../providers/metadataProvider.ts";
import { queueTrackLookup } from "../queueTracks.ts";
import { profileBytes, readFeatures } from "../audioProfiles/profile.ts";
import { distance, profileNormalizer } from "../soundGroups/profile.ts";
import { columns, fieldSql, owned, performer, ruleSql, type Bindings } from "./rules.ts";

type Selection = Pick<LibraryTracksRow, "id"> & { album: number };
const sources = `FROM library_media_files f JOIN library_tracks t ON t.id=f.track_id
 JOIN library_albums a ON a.id=f.album_id JOIN library_artists ar ON ar.id=a.artist_id`;
const joins = {
  "audio.": "LEFT JOIN audio_profiles audio ON audio.file_id=f.id",
  "volume.":
    "LEFT JOIN audio_loudness volume ON volume.path=f.path AND volume.size=f.size AND volume.mtime_ms=f.mtime_ms",
  "link.": "LEFT JOIN library_album_tracks link ON link.track_id=t.id AND link.album_id=a.id",
  "ac.": `LEFT JOIN metadata_response_cache ac ON ac.cache_key=@base||'/v1/artist/'||coalesce(t.artist_mbid,ar.mbid)||':{}' AND ac.stale_until>=@now`,
  "rc.": `LEFT JOIN metadata_response_cache rc ON rc.cache_key=@base||'/v1/album/'||coalesce(a.release_group_mbid,a.mbid)||':{}' AND rc.stale_until>=@now`,
};
const joinFor = (sql: string) =>
  Object.entries(joins)
    .filter(([alias]) => sql.includes(alias))
    .map(([, join]) => join)
    .join("\n");
const order = {
  "Recently added": "f.created_at DESC",
  "Recently released": "a.release_date DESC",
  "Most played": columns.plays + " DESC",
  "Least played": columns.plays,
  "Longest since played": columns.lastPlayed,
  Title: "t.title COLLATE NOCASE",
  Shuffle: "((t.id*(((@user+@now/86400000)*1103515245)&2147483647|1))&2147483647)",
} satisfies Record<SmartRecipe["sort"], string>;

const hasProfile = `audio.bpm>0 AND length(audio.features)=${profileBytes}`;
const profileJoin = `JOIN audio_profiles audio ON audio.file_id=f.id AND ${hasProfile}`;
type Sound = Pick<AudioProfilesRow, "bpm" | "features">;
const profiles = db.prepare<
  [string],
  Sound
>(`SELECT audio.bpm,audio.features ${sources} ${profileJoin}
 WHERE ${owned} AND t.id IN (SELECT value FROM json_each(?)) GROUP BY t.id`);
const sample = db.prepare<
  [],
  Sound
>(`SELECT s.bpm,s.features FROM audio_profiles s INDEXED BY audio_sample
 CROSS JOIN library_media_files f ON f.id=s.file_id WHERE s.bpm>0 AND ${owned} ORDER BY s.sample LIMIT 256`);
function toProfile({ bpm, features }: Sound) {
  const values = features && readFeatures(features);
  return bpm && values ? [{ bpm, features: values }] : [];
}
function prepareSound(seeds: number[]) {
  if (!audioAnalysisEnabled) return false;
  const references = profiles.all(JSON.stringify(seeds)).flatMap(toProfile);
  if (!references.length) return false;
  const normalize = profileNormalizer([...sample.all().flatMap(toProfile), ...references]);
  references.forEach(normalize);
  db.function("smart_distance", (bpm: unknown, buffer: unknown) => {
    const features = Buffer.isBuffer(buffer) && readFeatures(buffer);
    if (!features || typeof bpm !== "number") return null;
    const track = { bpm, features };
    normalize(track);
    return references.reduce((sum, ref) => sum + distance(ref, track), 0);
  });
  return true;
}

function hydrate(rows: Selection[]) {
  if (!rows.length) return [];
  const lookup = queueTrackLookup(
    rows.map((row) => row.id),
    "local",
  );
  return rows.flatMap((row) => lookup(row.id, row.album) ?? []);
}

export function smartTracks(user: number, recipe: SmartRecipe, now = Date.now()) {
  const bindings: Bindings = {
    user,
    now,
    base: getMetadataBaseUrl(),
    limit: recipe.limit,
    cap: recipe.perArtist ?? recipe.limit,
    seeds: JSON.stringify(recipe.seeds),
  };
  const rules = recipe.rules.map((rule, i) => "(" + ruleSql(rule, i, bindings) + ")");
  const sound = recipe.seeds.length > 0;
  if (sound && !prepareSound(recipe.seeds)) return [];
  const where = [owned];
  if (rules.length) where.push("(" + rules.join(recipe.match === "all" ? " AND " : " OR ") + ")");
  if (sound) where.push("t.id NOT IN (SELECT value FROM json_each(@seeds))", hasProfile);
  const by = sound ? "smart_distance(audio.bpm,audio.features)" : order[recipe.sort];
  const sort = by.replace(/ DESC$/, "");
  const direction = by.endsWith(" DESC") ? "DESC" : "ASC";
  const candidates = `SELECT t.id,f.album_id AS album,lower(${performer}) AS artist,${sort} AS priority, min(f.id) AS file
    ${sources} ${joinFor([sort, ...where].join(" "))}
    WHERE ${where.join(" AND ")} GROUP BY t.id`;
  const ordering = `priority ${direction},id`;
  const ranked = recipe.perArtist
    ? `SELECT *,row_number() OVER(PARTITION BY artist ORDER BY ${ordering}) AS position FROM (${candidates})`
    : candidates;
  const sql = `SELECT id,album FROM (${ranked}) ${recipe.perArtist ? "WHERE position<=@cap" : ""} ORDER BY ${ordering} LIMIT @limit`;
  return hydrate(db.prepare<Bindings, Selection>(sql).all(bindings));
}

export function seedTracks(search: string, ids: number[]) {
  if (!audioAnalysisEnabled) return [];
  const sql = `SELECT t.id,f.album_id AS album ${sources} ${profileJoin}
    WHERE ${owned} AND ${ids.length ? "t.id IN (SELECT value FROM json_each(?))" : "instr(lower(t.title||' '||" + performer + "),lower(?))>0"}
    GROUP BY t.id ORDER BY t.title COLLATE NOCASE LIMIT 12`;
  return hydrate(
    db.prepare<[string], Selection>(sql).all(ids.length ? JSON.stringify(ids) : search),
  );
}

const pageSize = 40;
db.function("smart_value_key", { deterministic: true }, (field: unknown, value: unknown) => {
  if (typeof value !== "string") return "";
  const label = field === "country" || field === "language" ? smartValueLabel(field, value) : value;
  return searchKey(label);
});

export function smartValues({
  field,
  role,
  q = "",
  offset = 0,
}: {
  field: SmartTextField;
  role?: SmartRule["role"];
  q?: string;
  offset?: number;
}) {
  const key = searchKey(q);
  if (field === "genre") {
    const genres = getLibraryGenreStats({ sourceFilter: "local", availableOnly: true })
      .map(({ name }) => name)
      .filter((name) => searchKey(name).includes(key));
    return {
      values: genres.slice(offset, offset + pageSize),
      more: genres.length > offset + pageSize,
    };
  }

  const expr = fieldSql(field, role);
  const packed = [
    "releaseType",
    "version",
    "label",
    "country",
    "similar",
    "credits",
    "medium",
    "catalog",
  ].includes(field);
  const split = packed
    ? `SELECT part.value AS value FROM raw, json_each('['||replace(json_quote(raw.val),'|','","')||']') part`
    : "SELECT val AS value FROM raw";
  const sql = `WITH raw AS (
    SELECT DISTINCT CAST(${expr} AS TEXT) AS val ${sources} ${joinFor(expr)} WHERE ${owned}
  ), choices AS (${split})
  SELECT DISTINCT value COLLATE NOCASE AS value FROM choices
  WHERE length(trim(value)) BETWEEN 1 AND 180
    AND (@q='' OR instr(lower(value),lower(@q)) OR (@key<>'' AND instr(smart_value_key(@field,value),@key)))
  ORDER BY value COLLATE NOCASE LIMIT @limit OFFSET @offset`;
  const rows = db.prepare<Bindings, { value: string }>(sql).all({
    base: getMetadataBaseUrl(),
    now: Date.now(),
    field,
    q,
    key,
    offset,
    limit: pageSize + 1,
  });
  return { values: rows.slice(0, pageSize).map((row) => row.value), more: rows.length > pageSize };
}

function prepareAvailability() {
  const checks = {
    ...columns,
    top: "CASE WHEN t.mbid IS NOT NULL AND json_array_length(ac.fields_json,'$.top')>0 THEN 1 END",
    popular:
      "CASE WHEN t.mbid IS NOT NULL AND json_array_length(rc.fields_json,'$.popular')>0 THEN 1 END",
    credits:
      creditRoles
        .map((role) => `json_extract(t.metadata_json,'$.tags.${role}')`)
        .join(" IS NOT NULL OR ") + " IS NOT NULL",
    lyrics: "json_array_length(t.metadata_json,'$.tags.lyrics')>0",
    matched: "t.mbid",
    folder: "f.source='readonly'",
  };
  const fields = [
    "duration",
    "genre",
    "rating",
    "folder",
    ...smartGroups.Releases,
    ...smartGroups["Sound & audio"],
    ...smartGroups.AurralBrainz,
    ...smartGroups["File tags"],
    ...smartGroups["Track & edition"],
  ] as const satisfies readonly (keyof typeof checks)[];
  const common = new Set<SmartField>([
    "genre",
    "duration",
    "year",
    "quality",
    "format",
    "size",
    "matched",
    "discNumber",
    "trackNumber",
    "releaseType",
    "folder",
  ]);
  const select = fields
    .map((field) => {
      const expr = checks[field];
      const condition = ["credits", "lyrics", "folder"].includes(field)
        ? expr
        : `(${expr}) IS NOT NULL`;
      if (common.has(field))
        return `EXISTS(SELECT 1 ${sources} ${joinFor(condition)} WHERE ${owned} AND ${condition}) AS "${field}"`;
      return `max(${condition}) AS "${field}"`;
    })
    .join(",");
  const aggregate = fields
    .filter((field) => !common.has(field))
    .map((field) => checks[field])
    .join(" ");
  const query = db.prepare<Bindings, Partial<Record<SmartField, number>>>(
    `SELECT ${select} ${sources} ${joinFor(aggregate)} WHERE ${owned}`,
  );
  return { fields, query };
}

const availability = prepareAvailability();

export function smartOptions(user: number) {
  const available = availability.query.get({ user, base: getMetadataBaseUrl(), now: Date.now() });
  const playlists = db
    .prepare<[number, number], { id: string; name: string }>(
      `SELECT id,name FROM playlists WHERE (owner_user_id=? OR id IN (SELECT playlist_id FROM playlist_members WHERE user_id=?)) AND json_extract(import_source_json,'$.provider') IS NOT 'smart' ORDER BY name COLLATE NOCASE`,
    )
    .all(user, user);
  const hidden: SmartField[] = availability.fields.filter((field) => !available?.[field]);
  if (!playlists.length) hidden.push("playlist");
  return { hidden, playlists, sound: audioAnalysisEnabled && !!available?.bpm };
}
