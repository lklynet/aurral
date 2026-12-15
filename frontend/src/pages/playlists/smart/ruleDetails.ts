import {
  multipleValues,
  ruleValues,
  smartFields,
  smartValueLabel,
  type SmartField,
  type SmartRule,
} from "../../../../../lib/smartPlaylist.ts";

export const hints: Partial<Record<SmartField, string>> = {
  genre: "Genres on the track, album or artist.",
  artist: "The artist credited on the track.",
  albumArtist: "The artist credited for the whole album.",
  lastPlayed: "“Not in the last” includes tracks you’ve never played.",
  plays: "How often you played this track.",
  artistPlays: "Your plays of any song by this artist.",
  weekday: "Days you’ve played the track, in server time.",
  playHour: "The hour you played the track, in server time. Midnight is 0, noon is 12.",
  year: "The year this edition came out.",
  original: "The first release year in the file’s tags.",
  releaseType: "Album, single, EP or another release type.",
  version: "Studio, live, compilation or another version.",
  country: "Where this edition was released.",
  status: "Whether the release is official, promotional or unofficial.",
  starred: "When you marked the track as a favorite.",
  rating: "Your track rating out of 5 in Subsonic.",
  playlist: "Tracks in a regular or imported playlist you can access.",
  folder: "Where the file is stored in your Library.",
  bpm: "How fast the song is, in beats per minute.",
  loudness: "Measured volume. Values closer to zero are louder.",
  quality: "Lossless files keep all the audio detail. Lossy files discard some.",
  rate: "Audio samples per second, in thousands.",
  depth: "Bits used to store each audio sample.",
  bitrate: "How much audio data the file uses per second.",
  similar: "Artists whose list of similar artists includes your pick.",
  top: "A track’s rank among its artist’s top 20 songs.",
  popular: "Whether the track is highlighted on its album.",
  artistListeners: "Listener count for the artist in AurralBrainz.",
  albumListeners: "Listener count for the album in AurralBrainz.",
  artistType: "The kind of act, such as a person or group.",
  artistRating: "Community rating for the artist out of 10.",
  albumRating: "Community rating for the album out of 10.",
  mood: "Mood tags stored in your files.",
  key: "The musical key stored in the file.",
  credits: "People credited in the file for the role you choose.",
  grouping: "The grouping tag saved in your files.",
  lyrics: "Lyrics embedded in the audio file.",
  medium: "The original medium, such as CD or vinyl.",
  catalog: "The identifier assigned to an edition by its label.",
  matched: "Whether the track has a MusicBrainz recording ID.",
};

export function condition(field: SmartField, op: SmartRule["op"]) {
  if (multipleValues(field) && op === "is") return "Is any of";
  if (multipleValues(field) && op === "is not") return "Is none of";
  if (op === "over" && smartFields[field][2] === "days") return "More than";
  return op.charAt(0).toUpperCase() + op.slice(1);
}

export function unitFor({ field, op, value, to }: SmartRule) {
  const detail = smartFields[field][2];
  if (typeof detail !== "string" || detail === "year") return "";
  if (detail === "days")
    return (Number(to ?? value) === 1 ? "day" : "days") + (op === "over" ? " ago" : "");
  return detail;
}

export function creditLabel(role: NonNullable<SmartRule["role"]>) {
  return role === "djMixers" ? "DJ mixers" : role.charAt(0).toUpperCase() + role.slice(1);
}

export function summary(rule: SmartRule, playlists: { id: string; name: string }[]) {
  const { field, op, value, to, role, days } = rule;
  if (op === "never") return "Never";
  const label =
    field === "playlist"
      ? (playlists.find((p) => p.id === value)?.name ?? "Unavailable playlist")
      : ruleValues(field, value)
          .map((item) => smartValueLabel(field, item))
          .join(", ");
  const range = op === "between" ? value + "–" + to : label;
  const prefix = op === "is" || op === "between" ? "" : condition(field, op);
  return [
    field === "credits" ? creditLabel(role ?? "producers") : "",
    prefix,
    range,
    unitFor(rule),
    days ? "· Last " + days + " days" : "",
  ]
    .filter(Boolean)
    .join(" ");
}
