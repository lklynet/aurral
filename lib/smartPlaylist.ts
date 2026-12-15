import * as v from "valibot";

const comparison = ["is", "between", "at least", "at most", "over", "under"] as const;
const recent = ["in the last", "over", "never"] as const;
const text = ["is", "is not", "contains", "excludes", "starts with"] as const;
const choice = ["is", "is not"] as const;
const fields = {
  genre: ["Genre", text],
  artist: ["Artist", text],
  albumArtist: ["Album artist", text],
  album: ["Album", text],
  title: ["Track title", text],
  duration: ["Duration", comparison, "min"],
  lastPlayed: ["Last played", ["not in the last", ...recent], "days"],
  plays: ["Play count", comparison],
  firstPlayed: ["First played", recent, "days"],
  weekday: [
    "Played on",
    choice,
    [
      "Weekends",
      "Weekdays",
      "Sunday",
      "Monday",
      "Tuesday",
      "Wednesday",
      "Thursday",
      "Friday",
      "Saturday",
    ],
  ],
  playHour: ["Time of play", comparison, "hour"],
  artistPlays: ["Artist plays", comparison],
  year: ["Released", comparison, "year"],
  releaseType: ["Release type", text],
  version: ["Version", text],
  label: ["Record label", text],
  country: ["Release country", text],
  status: ["Release status", text],
  favorite: ["Favorites", choice, ["Favorite track", "Favorite album", "Favorite artist"]],
  starred: ["Favorited", recent, "days"],
  added: ["Date added", ["in the last", "over"], "days"],
  playlist: ["Playlist", ["in", "not in"]],
  rating: ["My rating", comparison, "stars"],
  folder: ["Library folder", choice, ["Managed", "Read-only"]],
  bpm: ["Tempo", comparison, "BPM"],
  loudness: ["Loudness", comparison, "LUFS"],
  quality: ["Quality", choice, ["Lossless", "Lossy"]],
  format: ["File format", text],
  rate: ["Sample rate", comparison, "kHz"],
  depth: ["Bit depth", comparison, "bit"],
  bitrate: ["Bitrate", comparison, "kbps"],
  size: ["File size", comparison, "MB"],
  similar: ["Similar artists", ["similar to", "not similar to"]],
  top: ["Top tracks", ["in top", "outside top"]],
  popular: ["Popular on album", choice, ["Highlighted", "Not highlighted"]],
  artistListeners: ["Artist listeners", comparison],
  albumListeners: ["Album listeners", comparison],
  artistType: ["Artist type", text],
  artistRating: ["Artist rating", comparison, "/ 10"],
  albumRating: ["Album rating", comparison, "/ 10"],
  mood: ["Mood", text],
  key: ["Musical key", text],
  language: ["Language", text],
  original: ["Original year", comparison, "year"],
  credits: ["Credits", text],
  grouping: ["Grouping", text],
  lyrics: ["Embedded lyrics", choice, ["Present", "Missing"]],
  trackNumber: ["Track number", comparison],
  discNumber: ["Disc number", comparison],
  medium: ["Release format", text],
  catalog: ["Catalog number", text],
  matched: ["MusicBrainz match", choice, ["Matched", "Unmatched"]],
} as const;

export type SmartField = keyof typeof fields;
type Operator = (typeof fields)[SmartField][1][number];
export const smartFields: Record<
  SmartField,
  readonly [string, readonly Operator[], (string | readonly string[])?]
> = fields;
export const smartGroups = {
  Music: ["genre", "artist", "albumArtist", "album", "title", "duration"],
  Listening: ["lastPlayed", "plays", "firstPlayed", "weekday", "playHour", "artistPlays"],
  Releases: ["year", "releaseType", "version", "label", "country", "status"],
  "Your Library": ["favorite", "starred", "added", "playlist", "rating", "folder"],
  "Sound & audio": ["bpm", "loudness", "quality", "format", "rate", "depth", "bitrate", "size"],
  AurralBrainz: [
    "similar",
    "top",
    "popular",
    "artistListeners",
    "albumListeners",
    "artistType",
    "artistRating",
    "albumRating",
  ],
  "File tags": ["mood", "key", "language", "original", "credits", "grouping", "lyrics"],
  "Track & edition": ["trackNumber", "discNumber", "medium", "catalog", "matched"],
} as const satisfies Record<string, readonly SmartField[]>;

export type SmartTextField =
  | {
      [K in SmartField]: (typeof fields)[K][1] extends typeof text ? K : never;
    }[SmartField]
  | "similar";

export function isTextField(field: SmartField): field is SmartTextField {
  return smartFields[field][1] === text || field === "similar";
}

export const multipleValues = (field: SmartField) =>
  ["genre", "format", "releaseType", "version"].includes(field);

export const ruleValues = (field: SmartField, value: string) =>
  multipleValues(field)
    ? value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [value];

const regions = new Intl.DisplayNames("en", { type: "region", fallback: "none" });
const languages = new Intl.DisplayNames("en", { type: "language", fallback: "none" });

export function smartValueLabel(field: SmartField, value: string) {
  if (field === "country" && /^[a-z]{2}$/i.test(value))
    return regions.of(value.toUpperCase()) ?? value;
  if (field === "language" && /^[a-z]{2,3}$/i.test(value))
    return languages.of(value.toLowerCase()) ?? value;
  return field === "format" ? value.toUpperCase() : value;
}

export const smartSorts = [
  "Recently added",
  "Recently released",
  "Most played",
  "Least played",
  "Longest since played",
  "Title",
  "Shuffle",
] as const;
export const creditRoles = [
  "producers",
  "composers",
  "writers",
  "lyricists",
  "conductors",
  "remixers",
  "arrangers",
  "engineers",
  "mixers",
  "djMixers",
] as const;
const integer = (max: number) =>
  v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(max));
const numberText = v.pipe(v.string(), v.maxLength(16), v.regex(/^-?\d+(\.\d+)?$/));
const ruleSchema = v.object({
  field: v.picklist(Object.values(smartGroups).flat()),
  op: v.picklist(Object.values(smartFields).flatMap(([, ops]) => [...ops])),
  value: v.pipe(v.string(), v.trim(), v.maxLength(180)),
  to: v.optional(numberText),
  days: v.optional(integer(36500)),
  role: v.optional(v.picklist(creditRoles)),
});

export function numericField(field: SmartField) {
  return (
    smartFields[field][1] === comparison || field === "top" || smartFields[field][2] === "days"
  );
}

function validRule(rule: SmartRule) {
  const { field, op, value, to } = rule;
  const [, ops, detail] = smartFields[field];
  if (!ops.includes(op)) return false;
  if (op === "never") return true;
  if (!value.trim()) return false;
  if (detail && typeof detail !== "string") return detail.includes(value);
  if (!numericField(field)) return true;
  return validNumber(field, value, op === "between" ? (to ?? "") : value);
}

export const ruleMaximum: Partial<Record<SmartField, number>> = {
  playHour: 23,
  rating: 5,
  top: 20,
  albumRating: 10,
  artistRating: 10,
};
export const ruleMinimum: Partial<Record<SmartField, number>> = { loudness: -200, top: 1 };
function validNumber(field: SmartField, start: string, end: string) {
  return (
    v.is(numberText, start) &&
    v.is(numberText, end) &&
    Number(start) >= (ruleMinimum[field] ?? 0) &&
    Number(end) >= Number(start) &&
    Number(end) <= (ruleMaximum[field] ?? 9999999999)
  );
}

export type SmartRule = v.InferOutput<typeof ruleSchema>;
export const smartRuleSchema = v.pipe(ruleSchema, v.check(validRule, "Invalid playlist rule"));
export const smartRecipeSchema = v.pipe(
  v.object({
    match: v.picklist(["all", "any"]),
    rules: v.pipe(v.array(smartRuleSchema), v.maxLength(32)),
    seeds: v.pipe(v.array(integer(Number.MAX_SAFE_INTEGER)), v.maxLength(5)),
    sort: v.picklist(smartSorts),
    limit: integer(500),
    perArtist: v.optional(integer(500)),
  }),
  v.check((r) => new Set(r.seeds).size === r.seeds.length),
);
export type SmartRecipe = v.InferOutput<typeof smartRecipeSchema>;
