import type { Statement } from "better-sqlite3";
import * as v from "valibot";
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
import { getLibraryGenres, getLibraryGenreStats } from "../libraryQuery/genres.ts";
import { db, getDatabaseRevision, getLibraryRevision } from "../../config/db-sqlite.ts";
import { audioAnalysisEnabled } from "../../config/constants.ts";
import type { AudioProfilesRow, LibraryTracksRow } from "../../db/rows.ts";
import {
  hasCompleteTrackSearchIndex,
  hasLibrarySearchIndex,
  parseLibrarySearch,
} from "../librarySearchIndex.ts";
import { getMetadataBaseUrl } from "../providers/metadataProvider.ts";
import { queueTrackLookup } from "../queueTracks.ts";
import { profileBytes, readFeatures } from "../audioProfiles/profile.ts";
import { distance, profileNormalizer } from "../soundGroups/profile.ts";
import { columns, fieldSql, owned, performer, ruleSql, type Bindings } from "./rules.ts";

type Selection = Pick<LibraryTracksRow, "id"> & { album: number };
type StreamRow = Selection & {
  artist: string;
  priorityKey: string | number | null;
  dup: number;
};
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

const streamSorts = {
  "Recently added": {
    from: `FROM library_media_files f INDEXED BY idx_library_media_files_created_album
      CROSS JOIN library_tracks t ON t.id=f.track_id
      CROSS JOIN library_albums a ON a.id=f.album_id
      CROSS JOIN library_artists ar ON ar.id=a.artist_id`,
    orderBy: "f.created_at DESC",
    priority: "f.created_at",
    key: "f.created_at",
  },
  "Recently released": {
    from: `FROM library_albums a INDEXED BY idx_library_albums_release_date
      CROSS JOIN library_artists ar ON ar.id=a.artist_id
      CROSS JOIN library_media_files f ON f.album_id=a.id
      CROSS JOIN library_tracks t ON t.id=f.track_id`,
    orderBy: "a.release_date DESC",
    priority: "a.release_date",
    key: "a.release_date",
  },
  Title: {
    from: `FROM library_tracks t INDEXED BY idx_library_tracks_title
      CROSS JOIN library_media_files f ON f.track_id=t.id
      CROSS JOIN library_albums a ON a.id=f.album_id
      CROSS JOIN library_artists ar ON ar.id=a.artist_id`,
    orderBy: "t.title COLLATE NOCASE",
    priority: "t.title",
    key: "lower(t.title)",
  },
} as const;

const hasNarrowDrivingRule = (recipe: SmartRecipe) =>
  recipe.match === "all" &&
  recipe.rules.some(
    (rule) =>
      (rule.field === "playlist" && rule.op === "in") ||
      (rule.field === "favorite" && rule.op === "is"),
  );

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

function combineRules(recipe: SmartRecipe, bindings: Bindings) {
  if (!recipe.rules.length) return null;
  if (recipe.match === "any") {
    return (
      "(" + recipe.rules.map((rule, i) => "(" + ruleSql(rule, i, bindings) + ")").join(" OR ") + ")"
    );
  }
  const artists: string[] = [];
  const years: string[] = [];
  const rest: string[] = [];
  recipe.rules.forEach((rule, i) => {
    const clause = "(" + ruleSql(rule, i, bindings) + ")";
    if (rule.field === "artist" && rule.op === "is") artists.push(clause);
    else if (rule.field === "year" && rule.op === "between") years.push(clause);
    else rest.push(clause);
  });
  if (artists.length) rest.push("(" + artists.join(" OR ") + ")");
  if (years.length) rest.push("(" + years.join(" OR ") + ")");
  return "(" + rest.join(" AND ") + ")";
}

function streamSmartTracks(
  recipe: SmartRecipe,
  where: string[],
  bindings: Bindings,
  stream: (typeof streamSorts)[keyof typeof streamSorts],
): Selection[] | null {
  const sql = `SELECT t.id,f.album_id AS album,lower(${performer}) AS artist,${stream.key} AS priorityKey,
    EXISTS(SELECT 1 FROM library_media_files f2 WHERE f2.track_id=t.id AND f2.id<>f.id AND f2.available=1 AND f2.source IN ('aurral','readonly')) AS dup
    ${stream.from} ${joinFor([stream.priority, ...where].join(" "))}
    WHERE ${where.join(" AND ")}
    ORDER BY ${stream.orderBy}`;
  const selected: Selection[] = [];
  const seen = new Set<number>();
  const artistCounts = new Map<string, number>();
  const cap = recipe.perArtist ?? recipe.limit;
  let group: StreamRow[] = [];
  let groupKey: string | number | null | undefined;

  const flush = () => {
    if (!group.length) return;
    if (group.length > 1) group.sort((a, b) => a.id - b.id);
    for (const item of group) {
      if (selected.length >= recipe.limit) break;
      if (recipe.perArtist) {
        const count = artistCounts.get(item.artist) ?? 0;
        if (count >= cap) continue;
        artistCounts.set(item.artist, count + 1);
      }
      selected.push({ id: item.id, album: item.album });
    }
    group = [];
  };

  for (const row of db.prepare<Bindings, StreamRow>(sql).iterate(bindings)) {
    if (seen.has(row.id)) continue;
    if (row.dup) return null;
    seen.add(row.id);
    if (group.length > 0 && row.priorityKey !== groupKey) {
      flush();
      if (selected.length >= recipe.limit) break;
    }
    groupKey = row.priorityKey;
    group.push(row);
  }
  if (selected.length < recipe.limit) flush();
  return selected;
}

const streamSortFor = (sort: SmartRecipe["sort"]) => {
  if (sort === "Recently added") return streamSorts["Recently added"];
  if (sort === "Recently released") return streamSorts["Recently released"];
  if (sort === "Title") return streamSorts.Title;
  return null;
};

function querySmartTracksFull(
  recipe: SmartRecipe,
  where: string[],
  bindings: Bindings,
  sound: boolean,
) {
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
  return db.prepare<Bindings, Selection>(sql).all(bindings);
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
  const combined = combineRules(recipe, bindings);
  const sound = recipe.seeds.length > 0;
  if (sound && !prepareSound(recipe.seeds)) return [];
  const where = [owned];
  if (combined) where.push(combined);
  if (sound) where.push("t.id NOT IN (SELECT value FROM json_each(@seeds))", hasProfile);
  const stream = !sound && !hasNarrowDrivingRule(recipe) ? streamSortFor(recipe.sort) : null;
  if (stream) {
    const streamed = streamSmartTracks(recipe, where, bindings, stream);
    if (streamed !== null) return hydrate(streamed);
  }
  return hydrate(querySmartTracksFull(recipe, where, bindings, sound));
}

const seedTracksByIdsStmt = db.prepare<[string], Selection>(
  `SELECT t.id,f.album_id AS album
    FROM json_each(?) ids
    CROSS JOIN library_tracks t ON t.id=ids.value
    CROSS JOIN library_media_files f ON f.track_id=t.id
    CROSS JOIN library_albums a ON a.id=f.album_id
    CROSS JOIN library_artists ar ON ar.id=a.artist_id
    ${profileJoin}
    WHERE ${owned}
    GROUP BY t.id ORDER BY min(ids.key) LIMIT 12`,
);
const seedTracksStreamStmt = db.prepare<{ q: string }, Selection>(
  `SELECT t.id,f.album_id AS album
    FROM library_tracks t INDEXED BY idx_library_tracks_title
    CROSS JOIN library_media_files f ON f.track_id=t.id
    CROSS JOIN library_albums a ON a.id=f.album_id
    CROSS JOIN library_artists ar ON ar.id=a.artist_id
    CROSS ${profileJoin}
    WHERE ${owned}
      AND (@q='' OR instr(lower(t.title||' '||${performer}),lower(@q))>0 OR instr(lower(${performer}||' '||t.title),lower(@q))>0)
    ORDER BY t.title COLLATE NOCASE`,
);
const seedTracksUnfilteredStreamStmt = db.prepare<
  [],
  Selection & { title: string; performer: string }
>(
  `SELECT t.id,f.album_id AS album,t.title,${performer} AS performer
    FROM library_tracks t INDEXED BY idx_library_tracks_title
    CROSS JOIN library_media_files f ON f.track_id=t.id
    CROSS JOIN library_albums a ON a.id=f.album_id
    CROSS JOIN library_artists ar ON ar.id=a.artist_id
    CROSS ${profileJoin}
    WHERE ${owned}
    ORDER BY t.title COLLATE NOCASE`,
);
let trackSearchFtsProbeStmt: Statement<[string, number], { id: number }> | null = null;
function probeTrackSearchFts(match: string, limit: number) {
  if (!hasLibrarySearchIndex()) return null;
  trackSearchFtsProbeStmt ??= db.prepare<[string, number], { id: number }>(
    `SELECT d.entity_id AS id
      FROM library_search_fts
      JOIN library_search_documents d ON d.rowid=library_search_fts.rowid
      WHERE library_search_fts MATCH ? AND d.entity_kind='track'
      LIMIT ?`,
  );
  return trackSearchFtsProbeStmt.all(match, limit);
}

const seedTracksByCandidateIdsStmt = db.prepare<{ ids: string; q: string }, Selection>(
  `SELECT t.id,f.album_id AS album
    FROM json_each(@ids) ids
    CROSS JOIN library_tracks t ON t.id=ids.value
    CROSS JOIN library_media_files f ON f.track_id=t.id
    CROSS JOIN library_albums a ON a.id=f.album_id
    CROSS JOIN library_artists ar ON ar.id=a.artist_id
    ${profileJoin}
    WHERE ${owned}
      AND (instr(lower(t.title||' '||${performer}),lower(@q))>0 OR instr(lower(${performer}||' '||t.title),lower(@q))>0)
    GROUP BY t.id ORDER BY t.title COLLATE NOCASE LIMIT 12`,
);
const hasUnindexedArtistTagStmt = db.prepare<[], { ok: number }>(
  `SELECT 1 AS ok FROM library_media_files f JOIN library_tracks t ON t.id=f.track_id
    WHERE ${owned} AND t.artist_name IS NULL AND f.artist_tag IS NOT NULL LIMIT 1`,
);

function matchesSeedSearch(title: string, artist: string, qLower: string) {
  if (!qLower) return true;
  const tLower = asciiLower(title);
  const aLower = asciiLower(artist);
  return `${tLower} ${aLower}`.includes(qLower) || `${aLower} ${tLower}`.includes(qLower);
}

function searchSeedTracksByFts(match: string, search: string): Selection[] | null {
  if (!hasCompleteTrackSearchIndex() || hasUnindexedArtistTagStmt.get()) return null;
  const hits = probeTrackSearchFts(match, 501);
  if (!hits || hits.length > 500) return null;
  if (!hits.length) return [];
  return seedTracksByCandidateIdsStmt.all({
    ids: JSON.stringify(hits.map((hit) => hit.id)),
    q: search,
  });
}

function streamSeedTracksFiltered(search: string): Selection[] {
  const selected: Selection[] = [];
  const seen = new Set<number>();
  for (const row of seedTracksStreamStmt.iterate({ q: search })) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    selected.push(row);
    if (selected.length >= 12) break;
  }
  return selected;
}

function scanInitialSeedTracks(qLower: string, maxRows: number) {
  const selected: Selection[] = [];
  const seen = new Set<number>();
  let scanned = 0;
  for (const row of seedTracksUnfilteredStreamStmt.iterate()) {
    if (seen.has(row.id)) continue;
    scanned += 1;
    if (matchesSeedSearch(row.title, row.performer, qLower)) {
      seen.add(row.id);
      selected.push({ id: row.id, album: row.album });
      if (selected.length >= 12) return { selected, exhausted: true };
    }
    if (scanned >= maxRows) return { selected, exhausted: false };
  }
  return { selected, exhausted: true };
}

export function seedTracks(search: string, ids: number[]) {
  if (!audioAnalysisEnabled) return [];
  if (ids.length) return hydrate(seedTracksByIdsStmt.all(JSON.stringify(ids)));
  const ftsMatch = search ? (parseLibrarySearch(search)?.match ?? null) : null;
  const initial = scanInitialSeedTracks(asciiLower(search), ftsMatch ? 200 : Infinity);
  if (initial.exhausted || !ftsMatch) return hydrate(initial.selected);
  const ftsSelection = searchSeedTracksByFts(ftsMatch, search);
  return hydrate(ftsSelection ?? streamSeedTracksFiltered(search));
}

const pageSize = 40;
db.function("smart_value_key", { deterministic: true }, (field: unknown, value: unknown) => {
  if (typeof value !== "string") return "";
  const label = field === "country" || field === "language" ? smartValueLabel(field, value) : value;
  return searchKey(label);
});

const asciiLower = (value: string) => value.replace(/[A-Z]/g, (char) => char.toLowerCase());

type CachedValueEntry = { value: string; lower: string; key: string };
const cachedFieldValues = new Map<string, { revision: number; entries: CachedValueEntry[] }>();

const ownedTrackArtistNamesStmt = db.prepare<[], { value: string | null }>(
  `WITH names AS (
    SELECT artist_name AS name
    FROM library_tracks INDEXED BY idx_library_tracks_artist_name
    WHERE artist_name IS NOT NULL
    GROUP BY artist_name COLLATE NOCASE
  )
  SELECT (
    SELECT t.artist_name
    FROM library_tracks t INDEXED BY idx_library_tracks_artist_name
    CROSS JOIN library_media_files f ON f.track_id=t.id
    CROSS JOIN library_albums a ON a.id=f.album_id
    CROSS JOIN library_artists ar ON ar.id=a.artist_id
    WHERE t.artist_name=names.name COLLATE NOCASE AND ${owned}
    LIMIT 1
  ) AS value
  FROM names`,
);
const hasNullTrackArtistStmt = db.prepare<[], { ok: number }>(
  `SELECT (
    (SELECT count(*) FROM library_tracks INDEXED BY idx_library_tracks_title)
    > (SELECT count(*) FROM library_tracks INDEXED BY idx_library_tracks_artist_name WHERE artist_name IS NOT NULL)
  ) AS ok`,
);
const ownedFallbackArtistsStmt = db.prepare<[], { value: string }>(
  `SELECT DISTINCT coalesce(f.artist_tag, ar.name) AS value
    FROM library_tracks t
    JOIN library_media_files f ON f.track_id=t.id
    JOIN library_albums a ON a.id=f.album_id
    JOIN library_artists ar ON ar.id=a.artist_id
    WHERE t.artist_name IS NULL AND ${owned}`,
);
const ownedAlbumArtistsStmt = db.prepare<[], { value: string }>(
  `SELECT DISTINCT coalesce(a.album_artist, ar.name) AS value
    FROM library_albums a
    JOIN library_artists ar ON ar.id=a.artist_id
    WHERE EXISTS(SELECT 1 FROM library_media_files f WHERE f.album_id=a.id AND ${owned})`,
);
const ownedAlbumsStmt = db.prepare<[], { value: string }>(
  `SELECT DISTINCT a.title AS value
    FROM library_albums a
    JOIN library_artists ar ON ar.id=a.artist_id
    WHERE EXISTS(SELECT 1 FROM library_media_files f WHERE f.album_id=a.id AND ${owned})`,
);
const titleValuesStreamStmt = db.prepare<{ q: string; key: string }, { value: string }>(
  `SELECT t.title AS value
    FROM library_tracks t INDEXED BY idx_library_tracks_title
    WHERE length(trim(t.title)) BETWEEN 1 AND 180
      AND (@q='' OR instr(lower(t.title),lower(@q)) OR (@key<>'' AND instr(smart_value_key('title',t.title),@key)))
      AND EXISTS(
        SELECT 1 FROM library_media_files f
        JOIN library_albums a ON a.id=f.album_id
        JOIN library_artists ar ON ar.id=a.artist_id
        WHERE f.track_id=t.id AND ${owned}
      )
    ORDER BY t.title COLLATE NOCASE`,
);
const titleValuesByIdsStmt = db.prepare<
  { ids: string; q: string; key: string; limit: number; offset: number },
  { value: string }
>(
  `SELECT DISTINCT t.title COLLATE NOCASE AS value
    FROM json_each(@ids) ids
    CROSS JOIN library_tracks t ON t.id=ids.value
    WHERE length(trim(t.title)) BETWEEN 1 AND 180
      AND (@q='' OR instr(lower(t.title),lower(@q)) OR (@key<>'' AND instr(smart_value_key('title',t.title),@key)))
      AND EXISTS(
        SELECT 1 FROM library_media_files f
        JOIN library_albums a ON a.id=f.album_id
        JOIN library_artists ar ON ar.id=a.artist_id
        WHERE f.track_id=t.id AND ${owned}
      )
    ORDER BY value COLLATE NOCASE LIMIT @limit OFFSET @offset`,
);

function compareLower(a: CachedValueEntry, b: CachedValueEntry) {
  if (a.lower < b.lower) return -1;
  return a.lower > b.lower ? 1 : 0;
}

function buildCachedValues(rawValues: Iterable<string | null | undefined>): CachedValueEntry[] {
  const deduped = new Map<string, CachedValueEntry>();
  for (const raw of rawValues) {
    if (!raw) continue;
    const trimmedLength = raw.trim().length;
    if (trimmedLength < 1 || trimmedLength > 180) continue;
    const lower = asciiLower(raw);
    if (deduped.has(lower)) continue;
    deduped.set(lower, { value: raw, lower, key: searchKey(raw) });
  }
  return [...deduped.values()].sort(compareLower);
}

function getCachedFieldValues(field: "artist" | "albumArtist" | "album"): CachedValueEntry[] {
  const revision = getLibraryRevision();
  const cached = cachedFieldValues.get(field);
  if (cached && cached.revision === revision) return cached.entries;
  let values: (string | null)[];
  if (field === "artist") {
    values = ownedTrackArtistNamesStmt.all().map((row) => row.value);
    if (hasNullTrackArtistStmt.get()) {
      for (const row of ownedFallbackArtistsStmt.all()) values.push(row.value);
    }
  } else if (field === "albumArtist") {
    values = ownedAlbumArtistsStmt.all().map((row) => row.value);
  } else {
    values = ownedAlbumsStmt.all().map((row) => row.value);
  }
  const entries = buildCachedValues(values);
  cachedFieldValues.set(field, { revision, entries });
  return entries;
}

function paginateCachedValues(
  field: "artist" | "albumArtist" | "album",
  q: string,
  key: string,
  offset: number,
) {
  const qLower = asciiLower(q);
  const matches: string[] = [];
  let skipped = 0;
  let more = false;
  for (const entry of getCachedFieldValues(field)) {
    if (q && !entry.lower.includes(qLower) && !(key && entry.key.includes(key))) continue;
    if (skipped < offset) {
      skipped += 1;
      continue;
    }
    if (matches.length >= pageSize) {
      more = true;
      break;
    }
    matches.push(entry.value);
  }
  return { values: matches, more };
}

function queryTitleValuesByFts(q: string, key: string, offset: number) {
  const ftsMatch = q ? (parseLibrarySearch(q)?.match ?? null) : null;
  if (!ftsMatch || !hasCompleteTrackSearchIndex()) return null;
  const hits = probeTrackSearchFts(ftsMatch, 2001);
  if (!hits || hits.length > 2000) return null;
  if (!hits.length) return { values: [], more: false };
  const rows = titleValuesByIdsStmt.all({
    ids: JSON.stringify(hits.map((hit) => hit.id)),
    q,
    key,
    offset,
    limit: pageSize + 1,
  });
  return { values: rows.slice(0, pageSize).map((row) => row.value), more: rows.length > pageSize };
}

function queryTitleValues(q: string, key: string, offset: number) {
  const fromFts = queryTitleValuesByFts(q, key, offset);
  if (fromFts) return fromFts;
  const seen = new Set<string>();
  const matches: string[] = [];
  let skipped = 0;
  let more = false;
  for (const row of titleValuesStreamStmt.iterate({ q, key })) {
    const lower = asciiLower(row.value);
    if (seen.has(lower)) continue;
    seen.add(lower);
    if (skipped < offset) {
      skipped += 1;
      continue;
    }
    if (matches.length >= pageSize) {
      more = true;
      break;
    }
    matches.push(row.value);
  }
  return { values: matches, more };
}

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
  if (field === "artist" || field === "albumArtist" || field === "album") {
    return paginateCachedValues(field, q, key, offset);
  }
  if (field === "title") {
    return queryTitleValues(q, key, offset);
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

const availabilityFields = [
  "duration",
  "genre",
  "rating",
  "folder",
  ...smartGroups.Releases,
  ...smartGroups["Sound & audio"],
  ...smartGroups.AurralBrainz,
  ...smartGroups["File tags"],
  ...smartGroups["Track & edition"],
] as const satisfies readonly SmartField[];

const userMarksStmt = db.prepare<{ user: number }, { hasRating: number; favorites: number }>(
  `SELECT
    EXISTS(
      SELECT 1 FROM subsonic_ratings r
      CROSS JOIN library_tracks t ON t.identity_key=r.entity_key
      CROSS JOIN library_media_files f ON f.track_id=t.id
      CROSS JOIN library_albums a ON a.id=f.album_id
      CROSS JOIN library_artists ar ON ar.id=a.artist_id
      WHERE r.user_id=@user AND r.entity_kind='song' AND r.rating IS NOT NULL AND ${owned}
    ) AS hasRating,
    (
      SELECT count(DISTINCT t.id)
      FROM subsonic_stars s
      CROSS JOIN library_tracks t ON t.identity_key=s.entity_key
      CROSS JOIN library_media_files f ON f.track_id=t.id
      CROSS JOIN library_albums a ON a.id=f.album_id
      WHERE s.user_id=@user AND s.entity_kind='song' AND ${owned}
    ) AS favorites`,
);

const fastAvailabilityStmt = db.prepare<[], Partial<Record<SmartField, number>>>(
  `SELECT
    EXISTS(SELECT 1 ${sources} WHERE ${owned} AND (${columns.duration}) IS NOT NULL) AS duration,
    EXISTS(
      SELECT 1 FROM library_entity_genres g
      WHERE (g.entity_kind='albums' AND EXISTS(SELECT 1 FROM library_media_files f JOIN library_albums a ON a.id=f.album_id JOIN library_artists ar ON ar.id=a.artist_id WHERE a.id=g.entity_id AND ${owned}))
         OR (g.entity_kind='artists' AND EXISTS(SELECT 1 FROM library_albums a JOIN library_artists ar ON ar.id=a.artist_id JOIN library_media_files f ON f.album_id=a.id WHERE ar.id=g.entity_id AND ${owned}))
         OR (g.entity_kind='tracks' AND EXISTS(SELECT 1 FROM library_media_files f JOIN library_albums a ON a.id=f.album_id JOIN library_artists ar ON ar.id=a.artist_id WHERE f.track_id=g.entity_id AND ${owned}))
    ) AS genre,
    EXISTS(SELECT 1 FROM library_media_files f CROSS JOIN library_albums a ON a.id=f.album_id CROSS JOIN library_artists ar ON ar.id=a.artist_id WHERE f.available=1 AND f.source='readonly') AS folder,
    EXISTS(SELECT 1 FROM library_albums a JOIN library_artists ar ON ar.id=a.artist_id WHERE (${columns.year}) IS NOT NULL AND EXISTS(SELECT 1 FROM library_media_files f WHERE f.album_id=a.id AND ${owned})) AS year,
    EXISTS(SELECT 1 ${sources} WHERE ${owned} AND (${columns.quality}) IS NOT NULL) AS quality,
    EXISTS(SELECT 1 ${sources} WHERE ${owned} AND (${columns.format}) IS NOT NULL) AS format,
    EXISTS(SELECT 1 ${sources} WHERE ${owned} AND (${columns.size}) IS NOT NULL) AS size,
    EXISTS(SELECT 1 ${sources} WHERE ${owned} AND t.mbid IS NOT NULL) AS matched,
    EXISTS(SELECT 1 ${sources} JOIN library_album_tracks link ON link.track_id=t.id AND link.album_id=a.id WHERE ${owned} AND (${columns.trackNumber}) IS NOT NULL) AS trackNumber,
    EXISTS(SELECT 1 ${sources} JOIN library_album_tracks link ON link.track_id=t.id AND link.album_id=a.id WHERE ${owned} AND (${columns.discNumber}) IS NOT NULL) AS discNumber`,
);

const audioAvailabilityStmt = db.prepare<[], Partial<Record<SmartField, number>>>(
  `SELECT
    ${
      audioAnalysisEnabled
        ? `EXISTS(SELECT 1 FROM audio_profiles audio INDEXED BY audio_sample CROSS JOIN library_media_files f ON f.id=audio.file_id CROSS JOIN library_albums a ON a.id=f.album_id CROSS JOIN library_artists ar ON ar.id=a.artist_id WHERE audio.bpm>0 AND ${owned})`
        : "0"
    } AS bpm,
    EXISTS(SELECT 1 FROM audio_loudness volume CROSS JOIN library_media_files f ON f.path=volume.path AND f.size=volume.size AND f.mtime_ms=volume.mtime_ms CROSS JOIN library_albums a ON a.id=f.album_id CROSS JOIN library_artists ar ON ar.id=a.artist_id WHERE volume.lufs IS NOT NULL AND ${owned}) AS loudness`,
);

const albumMetadataAvailabilityStmt = db.prepare<
  [],
  { releaseType: number | null; version: number | null }
>(
  `SELECT
    max(coalesce(json_extract(a.metadata_json,'$.albumType'),json_extract(a.metadata_json,'$.releaseType')) IS NOT NULL) AS releaseType,
    max(coalesce(
      CASE WHEN json_type(a.metadata_json,'$.secondaryTypes') IS NOT NULL THEN (SELECT group_concat(value,'|') FROM json_each(a.metadata_json,'$.secondaryTypes')) END,
      CASE WHEN json_array_length(a.metadata_json,'$.secondaryTypes')=0 THEN 'Studio' END
    ) IS NOT NULL) AS version
  FROM library_albums a
  JOIN library_artists ar ON ar.id=a.artist_id
  WHERE a.metadata_json IS NOT NULL
    AND EXISTS(SELECT 1 FROM library_media_files f WHERE f.album_id=a.id AND ${owned})`,
);

const qualityAvailabilityStmt = db.prepare<
  [],
  { rate: number | null; depth: number | null; bitrate: number | null }
>(
  `SELECT
    max(CASE WHEN instr(f.quality_json,'"sampleRate"')>0 AND json_extract(f.quality_json,'$.sampleRate') IS NOT NULL AND EXISTS(SELECT 1 FROM library_albums a WHERE a.id=f.album_id) THEN 1 ELSE 0 END) AS rate,
    max(CASE WHEN instr(f.quality_json,'"bitsPerSample"')>0 AND json_extract(f.quality_json,'$.bitsPerSample') IS NOT NULL AND EXISTS(SELECT 1 FROM library_albums a WHERE a.id=f.album_id) THEN 1 ELSE 0 END) AS depth,
    max(CASE WHEN instr(f.quality_json,'"bitrate"')>0 AND json_extract(f.quality_json,'$.bitrate') IS NOT NULL AND EXISTS(SELECT 1 FROM library_albums a WHERE a.id=f.album_id) THEN 1 ELSE 0 END) AS bitrate
  FROM library_media_files f
  WHERE ${owned} AND f.album_id IS NOT NULL AND f.quality_json IS NOT NULL`,
);

const trackTagValues = (key: string) =>
  `CASE WHEN json_type(t.metadata_json,'$.tags.${key}') IS NOT NULL THEN (SELECT group_concat(value,'|') FROM json_each(t.metadata_json,'$.tags.${key}')) END`;
const trackTagCreditsExpr =
  creditRoles
    .map((role) => `json_extract(t.metadata_json,'$.tags.${role}')`)
    .join(" IS NOT NULL OR ") + " IS NOT NULL";

const trackTagAvailabilityStmt = db.prepare<[], Partial<Record<SmartField, number | null>>>(
  `SELECT
    max(json_extract(t.metadata_json,'$.tags.mood') IS NOT NULL) AS mood,
    max(json_extract(t.metadata_json,'$.tags.key') IS NOT NULL) AS key,
    max(json_extract(t.metadata_json,'$.tags.language') IS NOT NULL) AS language,
    max((${columns.original}) IS NOT NULL) AS original,
    max(${trackTagCreditsExpr}) AS credits,
    max(json_extract(t.metadata_json,'$.tags.grouping') IS NOT NULL) AS grouping,
    max(json_array_length(t.metadata_json,'$.tags.lyrics')>0) AS lyrics,
    max((${trackTagValues("releaseType")}) IS NOT NULL) AS releaseType,
    max((${trackTagValues("labels")}) IS NOT NULL) AS label,
    max(json_extract(t.metadata_json,'$.tags.releaseCountry') IS NOT NULL) AS country,
    max(json_extract(t.metadata_json,'$.tags.releaseStatus') IS NOT NULL) AS status,
    max(json_extract(t.metadata_json,'$.tags.media') IS NOT NULL) AS medium,
    max((${trackTagValues("catalogNumber")}) IS NOT NULL) AS catalog
  FROM library_tracks t
  WHERE t.metadata_json IS NOT NULL AND instr(t.metadata_json,'"tags"')>0
    AND EXISTS(
      SELECT 1 FROM library_media_files f
      JOIN library_albums a ON a.id=f.album_id
      JOIN library_artists ar ON ar.id=a.artist_id
      WHERE f.track_id=t.id AND ${owned}
    )`,
);

const metadataCacheWindowStmt = db.prepare<
  { prefix: string; prefixEnd: string; now: number },
  { minExpired: number | null; minValid: number | null }
>(
  `SELECT
    max(CASE WHEN stale_until < @now THEN stale_until END) AS minExpired,
    min(CASE WHEN stale_until >= @now THEN stale_until END) AS minValid
  FROM metadata_response_cache
  WHERE cache_key >= @prefix AND cache_key < @prefixEnd AND substr(cache_key,-3)=':{}'`,
);

const artistCacheAvailabilityStmt = db.prepare<
  { prefix: string; prefixEnd: string; now: number },
  Partial<Record<SmartField, number | null>>
>(
  `WITH entries AS (
    SELECT
      substr(cache_key, length(@prefix) + 1, length(cache_key) - length(@prefix) - 3) AS mbid,
      fields_json
    FROM metadata_response_cache
    WHERE cache_key >= @prefix AND cache_key < @prefixEnd
      AND stale_until >= @now
      AND substr(cache_key,-3)=':{}'
      AND fields_json IS NOT NULL
  ),
  matched AS (
    SELECT
      e.fields_json,
      EXISTS(
        SELECT 1 FROM library_tracks t
        CROSS JOIN library_media_files f ON f.track_id=t.id
        CROSS JOIN library_albums a ON a.id=f.album_id
        CROSS JOIN library_artists ar ON ar.id=a.artist_id
        WHERE t.artist_mbid IS NOT NULL AND lower(t.artist_mbid)=lower(e.mbid) AND t.artist_mbid=e.mbid AND t.mbid IS NOT NULL AND ${owned}
      ) OR EXISTS(
        SELECT 1 FROM library_artists ar
        CROSS JOIN library_albums a ON a.artist_id=ar.id
        CROSS JOIN library_media_files f ON f.album_id=a.id
        CROSS JOIN library_tracks t ON t.id=f.track_id
        WHERE ar.mbid=e.mbid AND t.artist_mbid IS NULL AND t.mbid IS NOT NULL AND ${owned}
      ) AS hasMatchedTrack
    FROM entries e
    WHERE EXISTS(
      SELECT 1 FROM library_tracks t
      CROSS JOIN library_media_files f ON f.track_id=t.id
      CROSS JOIN library_albums a ON a.id=f.album_id
      CROSS JOIN library_artists ar ON ar.id=a.artist_id
      WHERE t.artist_mbid IS NOT NULL AND lower(t.artist_mbid)=lower(e.mbid) AND t.artist_mbid=e.mbid AND ${owned}
    ) OR EXISTS(
      SELECT 1 FROM library_artists ar
      CROSS JOIN library_albums a ON a.artist_id=ar.id
      CROSS JOIN library_media_files f ON f.album_id=a.id
      CROSS JOIN library_tracks t ON t.id=f.track_id
      WHERE ar.mbid=e.mbid AND t.artist_mbid IS NULL AND ${owned}
    )
  )
  SELECT
    max(json_extract(fields_json,'$.listeners') IS NOT NULL) AS artistListeners,
    max(json_extract(fields_json,'$.type') IS NOT NULL) AS artistType,
    max(json_extract(fields_json,'$.rating') IS NOT NULL) AS artistRating,
    max(json_extract(fields_json,'$.similar') IS NOT NULL) AS similar,
    max(CASE WHEN hasMatchedTrack AND json_array_length(fields_json,'$.top')>0 THEN 1 ELSE 0 END) AS top
  FROM matched`,
);

const albumCacheEdition = (key: string) =>
  `(SELECT json_extract(value,'$.${key}') FROM json_each(rc.fields_json,'$.releases') WHERE json_extract(value,'$.id')=a.mbid LIMIT 1)`;

const albumCacheAvailabilityStmt = db.prepare<
  { prefix: string; prefixEnd: string; now: number },
  Partial<Record<SmartField, number | null>>
>(
  `WITH entries AS (
    SELECT
      substr(cache_key, length(@prefix) + 1, length(cache_key) - length(@prefix) - 3) AS mbid,
      fields_json
    FROM metadata_response_cache
    WHERE cache_key >= @prefix AND cache_key < @prefixEnd
      AND stale_until >= @now
      AND substr(cache_key,-3)=':{}'
      AND fields_json IS NOT NULL
  ),
  matched_albums AS (
    SELECT a.id, a.mbid, e.fields_json
    FROM entries e
    CROSS JOIN library_albums a ON a.release_group_mbid=e.mbid
    WHERE EXISTS(SELECT 1 FROM library_media_files f WHERE f.album_id=a.id AND ${owned})
    UNION ALL
    SELECT a.id, a.mbid, e.fields_json
    FROM entries e
    CROSS JOIN library_albums a ON a.mbid=e.mbid AND a.release_group_mbid IS NULL
    WHERE EXISTS(SELECT 1 FROM library_media_files f WHERE f.album_id=a.id AND ${owned})
  )
  SELECT
    max(json_extract(rc.fields_json,'$.listeners') IS NOT NULL) AS albumListeners,
    max(json_extract(rc.fields_json,'$.rating') IS NOT NULL) AS albumRating,
    max(CASE WHEN json_array_length(rc.fields_json,'$.popular')>0 AND EXISTS(
      SELECT 1 FROM library_media_files f CROSS JOIN library_tracks t ON t.id=f.track_id
      WHERE f.album_id=rc.id AND t.mbid IS NOT NULL AND ${owned}
    ) THEN 1 ELSE 0 END) AS popular,
    max(json_extract(rc.fields_json,'$.type') IS NOT NULL) AS releaseType,
    max(json_extract(rc.fields_json,'$.versions') IS NOT NULL) AS version,
    max(coalesce(${albumCacheEdition("labels")}, json_extract(rc.fields_json,'$.labels')) IS NOT NULL) AS label,
    max(${albumCacheEdition("country")} IS NOT NULL) AS country,
    max(${albumCacheEdition("status")} IS NOT NULL) AS status,
    max(${albumCacheEdition("media")} IS NOT NULL) AS medium,
    max(${albumCacheEdition("catalog")} IS NOT NULL) AS catalog
  FROM matched_albums rc
  CROSS JOIN library_albums a ON a.id=rc.id`,
);

function mergeAvailabilityRow(
  target: Partial<Record<SmartField, boolean>>,
  row: Partial<Record<SmartField, number | null>> | undefined,
) {
  if (!row) return;
  for (const field of availabilityFields) {
    if (row[field]) target[field] = true;
  }
}

let staticAvailabilityCache: {
  revision: number;
  fields: Partial<Record<SmartField, boolean>>;
} | null = null;

function getStaticLibraryAvailability(revision: number) {
  if (staticAvailabilityCache && staticAvailabilityCache.revision === revision) {
    return staticAvailabilityCache.fields;
  }
  const fields: Partial<Record<SmartField, boolean>> = {};
  mergeAvailabilityRow(fields, fastAvailabilityStmt.get());
  mergeAvailabilityRow(fields, albumMetadataAvailabilityStmt.get());
  mergeAvailabilityRow(fields, qualityAvailabilityStmt.get());
  mergeAvailabilityRow(fields, trackTagAvailabilityStmt.get());
  staticAvailabilityCache = { revision, fields };
  return fields;
}

let dynamicAvailabilityCache: {
  revision: string;
  base: string;
  minExpired: number;
  minValid: number;
  fields: Partial<Record<SmartField, boolean>>;
} | null = null;

function isDynamicAvailabilityValid(
  cached: typeof dynamicAvailabilityCache,
  revision: string,
  base: string,
  now: number,
): cached is NonNullable<typeof dynamicAvailabilityCache> {
  return (
    cached !== null &&
    cached.revision === revision &&
    cached.base === base &&
    now > cached.minExpired &&
    now <= cached.minValid
  );
}

function loadMetadataRange(
  fields: Partial<Record<SmartField, boolean>>,
  stmt: typeof artistCacheAvailabilityStmt,
  range: { prefix: string; prefixEnd: string; now: number },
) {
  const window = metadataCacheWindowStmt.get(range);
  if (window?.minValid != null) mergeAvailabilityRow(fields, stmt.get(range));
  return {
    minExpired: window?.minExpired ?? -Infinity,
    minValid: window?.minValid ?? Infinity,
  };
}

function loadMetadataCacheAvailability(
  fields: Partial<Record<SmartField, boolean>>,
  base: string,
  now: number,
) {
  const artist = loadMetadataRange(fields, artistCacheAvailabilityStmt, {
    prefix: `${base}/v1/artist/`,
    prefixEnd: `${base}/v1/artist0`,
    now,
  });
  const album = loadMetadataRange(fields, albumCacheAvailabilityStmt, {
    prefix: `${base}/v1/album/`,
    prefixEnd: `${base}/v1/album0`,
    now,
  });
  return {
    minExpired: Math.max(artist.minExpired, album.minExpired),
    minValid: Math.min(artist.minValid, album.minValid),
  };
}

function getDynamicLibraryAvailability(base: string, now: number) {
  const revision = getDatabaseRevision();
  if (isDynamicAvailabilityValid(dynamicAvailabilityCache, revision, base, now)) {
    return dynamicAvailabilityCache.fields;
  }
  const fields: Partial<Record<SmartField, boolean>> = {};
  mergeAvailabilityRow(fields, audioAvailabilityStmt.get());
  const window = loadMetadataCacheAvailability(fields, base, now);
  dynamicAvailabilityCache = { revision, base, ...window, fields };
  return fields;
}

function getLibraryAvailability(
  base: string,
  now: number,
  libraryRevision: number,
): Partial<Record<SmartField, boolean>> {
  return {
    ...getStaticLibraryAvailability(libraryRevision),
    ...getDynamicLibraryAvailability(base, now),
  };
}

const day = 86400000;
const libraryStaticFacetsStmt = db.prepare<
  { maxYear: number },
  {
    total: number;
    minYear: number | null;
    maxYear: number | null;
    minCreatedAt: number | null;
    maxCreatedAt: number | null;
    decadesJson: string;
  }
>(
  `WITH owned_tracks AS (
    SELECT
      f.track_id AS id,
      max(f.created_at) AS created_at,
      max(CASE WHEN CAST(substr(a.release_date, 1, 4) AS INTEGER) BETWEEN 1900 AND @maxYear
        THEN CAST(substr(a.release_date, 1, 4) AS INTEGER) END) AS year
    FROM library_media_files f
    JOIN library_albums a ON a.id=f.album_id
    WHERE ${owned}
    GROUP BY f.track_id
  ),
  decade_counts AS (
    SELECT (ot.year / 10) * 10 AS decade, count(*) AS count
    FROM owned_tracks ot
    WHERE ot.year IS NOT NULL
    GROUP BY decade
    ORDER BY decade ASC
  )
  SELECT
    count(*) AS total,
    min(ot.year) AS minYear,
    max(ot.year) AS maxYear,
    min(ot.created_at) AS minCreatedAt,
    max(ot.created_at) AS maxCreatedAt,
    coalesce((SELECT json_group_array(json_object('decade', decade, 'count', count)) FROM decade_counts), '[]') AS decadesJson
  FROM owned_tracks ot`,
);

const addedRecentlyStmt = db.prepare<{ cutoff: number }, { count: number }>(
  `SELECT count(DISTINCT f.track_id) AS count
    FROM library_media_files f INDEXED BY idx_library_media_files_created_album
    JOIN library_albums a ON a.id=f.album_id
    WHERE f.created_at>=@cutoff AND ${owned}`,
);

const userPlayFacetsStmt = db.prepare<
  { user: number; cutoff: number },
  { everPlayed: number; playedRecently: number }
>(
  `WITH user_plays AS MATERIALIZED (
    SELECT artist, title, max(played_at) AS last_played
    FROM play_events
    WHERE user_id=@user
    GROUP BY artist COLLATE NOCASE, title COLLATE NOCASE
  ),
  matched_tracks AS (
    SELECT t.id, max(up.last_played) AS last_played
    FROM user_plays up
    CROSS JOIN library_tracks t INDEXED BY idx_library_tracks_title ON t.title=up.title COLLATE NOCASE
    CROSS JOIN library_media_files f ON f.track_id=t.id
    CROSS JOIN library_albums a ON a.id=f.album_id
    CROSS JOIN library_artists ar ON ar.id=a.artist_id
    WHERE ${owned} AND ${performer}=up.artist COLLATE NOCASE
    GROUP BY t.id
  )
  SELECT
    count(*) AS everPlayed,
    coalesce(sum(CASE WHEN last_played>=@cutoff THEN 1 ELSE 0 END), 0) AS playedRecently
  FROM matched_tracks`,
);

const userPlaylistsStmt = db.prepare<[number, number], { id: string; name: string }>(
  `SELECT id,name FROM playlists WHERE (owner_user_id=? OR id IN (SELECT playlist_id FROM playlist_members WHERE user_id=?)) AND json_extract(import_source_json,'$.provider') IS NOT 'smart' ORDER BY name COLLATE NOCASE`,
);

const decadesSchema = v.array(v.object({ decade: v.number(), count: v.number() }));
let staticFacetsCache: {
  revision: number;
  maxYear: number;
  total: number;
  yearRange: [number, number] | null;
  minCreatedAt: number | null;
  maxCreatedAt: number | null;
  decades: { decade: number; count: number }[];
} | null = null;

function parseStaticLibraryFacets(revision: number, maxYear: number) {
  const summary = libraryStaticFacetsStmt.get({ maxYear });
  if (!summary) {
    return {
      revision,
      maxYear,
      total: 0,
      yearRange: null,
      minCreatedAt: null,
      maxCreatedAt: null,
      decades: [],
    };
  }
  const yearRange =
    summary.minYear != null && summary.maxYear != null
      ? ([summary.minYear, summary.maxYear] as [number, number])
      : null;
  return {
    revision,
    maxYear,
    total: summary.total,
    yearRange,
    minCreatedAt: summary.minCreatedAt,
    maxCreatedAt: summary.maxCreatedAt,
    decades: v.parse(decadesSchema, JSON.parse(summary.decadesJson)),
  };
}

function getStaticLibraryFacets(revision: number, maxYear: number) {
  const cached = staticFacetsCache;
  if (cached && cached.revision === revision && cached.maxYear === maxYear) return cached;
  staticFacetsCache = parseStaticLibraryFacets(revision, maxYear);
  return staticFacetsCache;
}

function topLibraryGenres() {
  const allGenres = getLibraryGenres({ source: "local", availableOnly: true });
  const genres = [...allGenres]
    .sort((a, b) => (b.songCount ?? 0) - (a.songCount ?? 0) || a.value.localeCompare(b.value))
    .slice(0, 12)
    .map(({ value, songCount }) => ({ name: value, count: songCount ?? 0 }));
  return { genres, genreTotal: allGenres.length };
}

function countAddedRecently(
  base: ReturnType<typeof getStaticLibraryFacets>,
  cutoff: number,
): number {
  if (base.total === 0 || base.maxCreatedAt == null || base.minCreatedAt == null) return 0;
  if (cutoff > base.maxCreatedAt) return 0;
  if (cutoff <= base.minCreatedAt) return base.total;
  return addedRecentlyStmt.get({ cutoff })?.count ?? 0;
}

function libraryFacets(user: number, now: number, libraryRevision: number, favorites: number) {
  const maxYear = new Date(now).getUTCFullYear() + 1;
  const cutoff = now - 30 * day;
  const base = getStaticLibraryFacets(libraryRevision, maxYear);
  const plays =
    base.total > 0
      ? (userPlayFacetsStmt.get({ user, cutoff }) ?? { everPlayed: 0, playedRecently: 0 })
      : { everPlayed: 0, playedRecently: 0 };

  return {
    total: base.total,
    ...topLibraryGenres(),
    decades: base.decades,
    yearRange: base.yearRange,
    listening: {
      favorites,
      notPlayedRecently: base.total - plays.playedRecently,
      neverPlayed: base.total - plays.everPlayed,
      addedRecently: countAddedRecently(base, cutoff),
    },
  };
}

export function smartOptions(user: number, now = Date.now()) {
  const libraryRevision = getLibraryRevision();
  const available = getLibraryAvailability(getMetadataBaseUrl(), now, libraryRevision);
  const marks = userMarksStmt.get({ user }) ?? { hasRating: 0, favorites: 0 };
  const hasRating = Boolean(marks.hasRating);
  const playlists = userPlaylistsStmt.all(user, user);
  const hidden: SmartField[] = availabilityFields.filter((field) =>
    field === "rating" ? !hasRating : !available[field],
  );
  if (!playlists.length) hidden.push("playlist");
  return {
    hidden,
    playlists,
    sound: audioAnalysisEnabled && Boolean(available.bpm),
    library: libraryFacets(user, now, libraryRevision, marks.favorites),
  };
}
