import {
  numericField,
  smartFields,
  type SmartField,
  type SmartRule,
} from "../../../lib/smartPlaylist.ts";
import { audioAnalysisEnabled } from "../../config/constants.ts";
import { genreKeySql } from "../../config/library-genre-index.ts";
import { mediaSourceLiteral } from "../libraryQuery/core.ts";
import { tagsSql } from "../soundGroups/store.ts";

const day = 86400000;
export const performer = "coalesce(t.artist_name,f.artist_tag,ar.name)";
export const owned = `f.available=1 AND ${mediaSourceLiteral("local", "f")}`;
const play = `FROM play_events p WHERE p.user_id=@user AND p.artist=${performer} COLLATE NOCASE`;
const songPlay = `${play} AND p.title=t.title COLLATE NOCASE`;
const star = (kind: string, key: string) =>
  `(SELECT created_at FROM subsonic_stars WHERE user_id=@user AND entity_kind='${kind}' AND entity_key=${key})`;
const tag = (key: string) => `json_extract(t.metadata_json,'$.tags.${key}')`;
const quality = (key: string) => `json_extract(f.quality_json,'$.${key}')`;
const codec = `lower(coalesce(${quality("format")},f.format))`;
const format = `CASE WHEN f.format IN ('mp3','wav','aiff','flac') THEN f.format ELSE ${codec} END`;
const artist = (key: string) => `json_extract(ac.fields_json,'$.${key}')`;
const album = (key: string) => `json_extract(rc.fields_json,'$.${key}')`;
const edition = (
  key: string,
) => `CASE WHEN rc.fields_json IS NOT NULL THEN (SELECT json_extract(value,'$.${key}') FROM json_each(rc.fields_json,'$.releases')
 WHERE json_extract(value,'$.id')=a.mbid LIMIT 1) END`;
const values = (json: string, path: string) =>
  `CASE WHEN json_type(${json},'${path}') IS NOT NULL THEN (SELECT group_concat(value,'|') FROM json_each(${json},'${path}')) END`;
const tags = (key: string) => values("t.metadata_json", "$.tags." + key);
const optional = (sql: string) => `nullif(${sql},'')`;
const genres = `concat_ws('|',${tagsSql("tracks", "t.id")},${tagsSql("albums", "a.id")},${tagsSql("artists", "ar.id")})`;
const dayOfWeek = "CAST(strftime('%w',p.played_at/1000,'unixepoch','localtime') AS INTEGER)";
const hour = "CAST(strftime('%H',p.played_at/1000,'unixepoch','localtime') AS INTEGER)";
const trackTime = (key: string) => `(SELECT ${key}(played_at) ${songPlay})`;

export const columns = {
  artist: performer,
  albumArtist: "coalesce(a.album_artist,ar.name)",
  title: "t.title",
  album: "a.title",
  genre: optional(genres),
  duration: "f.duration_ms/60000.0",
  year: "CAST(substr(a.release_date,1,4) AS INTEGER)",
  lastPlayed: trackTime("max"),
  firstPlayed: trackTime("min"),
  plays: `(SELECT count(*) ${songPlay})`,
  artistPlays: `(SELECT count(*) ${play})`,
  weekday: dayOfWeek,
  playHour: hour,
  releaseType: `coalesce(json_extract(a.metadata_json,'$.albumType'),json_extract(a.metadata_json,'$.releaseType'),${tags("releaseType")},${album("type")})`,
  version: `coalesce(${values("a.metadata_json", "$.secondaryTypes")},${album("versions")},CASE WHEN json_array_length(a.metadata_json,'$.secondaryTypes')=0 THEN 'Studio' END)`,
  label: `coalesce(${tags("labels")},${edition("labels")},${album("labels")})`,
  country: `coalesce(${tag("releaseCountry")},${edition("country")})`,
  status: `coalesce(${tag("releaseStatus")},${edition("status")})`,
  added: "f.created_at",
  starred: star("song", "t.identity_key"),
  rating:
    "(SELECT rating FROM subsonic_ratings WHERE user_id=@user AND entity_kind='song' AND entity_key=t.identity_key)",
  folder: "CASE f.source WHEN 'aurral' THEN 'Managed' ELSE 'Read-only' END",
  bpm: audioAnalysisEnabled ? "CASE WHEN audio.bpm>0 THEN round(audio.bpm) END" : "NULL",
  loudness: "volume.lufs",
  format,
  quality: `CASE WHEN ${format} IN ('flac','alac','wav','pcm','aiff','ape','wavpack') THEN 'Lossless' WHEN ${format} IN ('mp3','aac','vorbis','opus','mp2','mpeg 1 layer 3') THEN 'Lossy' END`,
  rate: `${quality("sampleRate")}/1000.0`,
  depth: quality("bitsPerSample"),
  bitrate: `round(${quality("bitrate")}/1000.0)`,
  size: "f.size/1000000.0",
  artistListeners: artist("listeners"),
  albumListeners: album("listeners"),
  artistType: artist("type"),
  artistRating: artist("rating"),
  albumRating: album("rating"),
  top: `CASE WHEN t.mbid IS NOT NULL AND json_array_length(ac.fields_json,'$.top')>0 THEN coalesce((SELECT key+1 FROM json_each(ac.fields_json,'$.top') WHERE value=t.mbid),21) END`,
  similar: artist("similar"),
  popular: `CASE WHEN t.mbid IS NOT NULL AND json_array_length(rc.fields_json,'$.popular')>0 THEN CASE WHEN t.mbid IN (SELECT value FROM json_each(rc.fields_json,'$.popular')) THEN 'Highlighted' ELSE 'Not highlighted' END END`,
  mood: tag("mood"),
  key: tag("key"),
  language: tag("language"),
  original: `CAST(substr(coalesce(${tag("originalYear")},${tag("originalDate")}),1,4) AS INTEGER)`,
  grouping: tag("grouping"),
  lyrics: `CASE WHEN json_array_length(t.metadata_json,'$.tags.lyrics')>0 THEN 'Present' ELSE 'Missing' END`,
  trackNumber: "nullif(link.track_number,0)",
  discNumber: "link.disc_number",
  medium: `coalesce(${tag("media")},${edition("media")})`,
  catalog: `coalesce(${tags("catalogNumber")},${edition("catalog")})`,
  matched: "CASE WHEN t.mbid IS NULL THEN 'Unmatched' ELSE 'Matched' END",
} satisfies Partial<Record<SmartField, string>>;

const comparisons: Partial<Record<SmartRule["op"], string>> = {
  is: "=",
  "at least": ">=",
  "at most": "<=",
  over: ">",
  under: "<",
  "in top": "<=",
  "outside top": ">",
};
const negative = ["is not", "excludes", "not similar to"];
export type Bindings = Record<string, string | number>;

function fieldSql(field: keyof typeof columns | "credits", role = "producers") {
  return field === "credits" ? tags(role) : columns[field];
}

export function ruleSql(rule: SmartRule, index: number, bindings: Bindings) {
  const { field, op, value } = rule;
  function bind(suffix: string, input: string | number) {
    const key = "r" + index + suffix;
    bindings[key] = input;
    return "@" + key;
  }
  const val = bind("v", numericField(field) ? Number(value) : value);
  if (field === "playlist") return playlistSql(val, op);
  if (field === "favorite") return favoriteSql(value, op);
  if (field === "plays" || field === "artistPlays") {
    const period = rule.days ? ` AND p.played_at>=@now-${bind("days", rule.days * day)}` : "";
    return compare(`(SELECT count(*) ${field === "plays" ? songPlay : play}${period})`);
  }
  if (field === "weekday") return weekdaySql(value, op);
  if (field === "playHour") return `EXISTS(SELECT 1 ${songPlay} AND ${compare(hour)})`;
  const expr = fieldSql(field, rule.role);
  if (smartFields[field][2] === "days") return dateSql(expr, op, val);
  if (numericField(field)) return compare(expr);
  return textSql(expr, rule, bind);
  function compare(sql: string) {
    if (op === "between") return `${sql} BETWEEN ${val} AND ${bind("to", Number(rule.to))}`;
    return `${sql} ${comparisons[op]} ${val}`;
  }
}

function playlistSql(val: string, op: string) {
  const source =
    "SELECT p.id FROM playlists p LEFT JOIN playlist_members m ON m.playlist_id=p.id AND m.user_id=@user WHERE (p.owner_user_id=@user OR m.user_id=@user) AND p.id=" +
    val +
    " AND json_extract(p.import_source_json,'$.provider') IS NOT 'smart'";
  return `(EXISTS(${source}) AND t.id ${op === "in" ? "IN" : "NOT IN"} (SELECT library_track_id FROM playlist_tracks WHERE playlist_id=${val} AND library_track_id IS NOT NULL))`;
}

function favoriteSql(value: string, op: string) {
  let created = columns.starred;
  if (value === "Favorite artist") created = star("artist", "ar.identity_key");
  if (value === "Favorite album") created = star("album", "a.identity_key");
  return `${created} IS ${op === "is" ? "NOT" : ""} NULL`;
}
function weekdaySql(value: string, op: string) {
  const days = smartFields.weekday[2];
  const n = Array.isArray(days) ? days.indexOf(value) - 2 : -1;
  let condition = "=" + n;
  if (value === "Weekends") condition = "IN (0,6)";
  if (value === "Weekdays") condition = "BETWEEN 1 AND 5";
  return `${op === "is not" ? "NOT " : ""}EXISTS(SELECT 1 ${songPlay} AND ${dayOfWeek} ${condition})`;
}
function dateSql(expr: string, op: string, val: string) {
  if (op === "never") return expr + " IS NULL";
  const cutoff = `@now-${val}*${day}`;
  return op === "not in the last"
    ? `coalesce(${expr},0)<${cutoff}`
    : `${expr}${op === "over" ? "<" : ">="}${cutoff}`;
}

function textSql(
  expr: string,
  { field, op, value }: SmartRule,
  bind: (key: string, input: string) => string,
) {
  const choices = ["genre", "format", "releaseType", "version"].includes(field)
    ? value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [value];
  const tests = choices.map((item, i) => {
    const input = bind("t" + i, item);
    const target = field === "genre" ? genreKeySql(input) : input;
    const column = `lower(${expr})`;
    if (op === "contains" || op === "excludes") return `instr(${column},lower(${target}))>0`;
    if (op === "starts with") return `instr(${column},lower(${target}))=1`;
    return `instr('|'||${column}||'|','|'||lower(${target})||'|')>0`;
  });
  return `${negative.includes(op) ? "NOT " : ""}(${tests.join(" OR ") || "0"})`;
}
