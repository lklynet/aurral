import { isRecord } from "./isRecord.ts";

export const isYouTubeTakeoutFile = (path: string) => /(?:^|[\\/])watch-history\.json$/i.test(path);

const YOUTUBE_WATCH_HOSTS = new Set(["music.youtube.com", "www.youtube.com", "youtube.com"]);
const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isValidIsoTimestamp(raw: string) {
  if (!ISO_TIMESTAMP_PATTERN.test(raw)) return false;
  const calendarDate = raw.slice(0, 10);
  const calendar = new Date(`${calendarDate}T00:00:00Z`);
  return (
    Number.isFinite(calendar.getTime()) && calendar.toISOString().slice(0, 10) === calendarDate
  );
}

function isYoutubeWatchUrl(raw: string) {
  try {
    const url = new URL(raw);
    return (
      url.protocol === "https:" &&
      YOUTUBE_WATCH_HOSTS.has(url.hostname) &&
      url.pathname === "/watch"
    );
  } catch {
    return false;
  }
}

function extractTopicArtist(rawSubtitles: unknown) {
  const subtitles = Array.isArray(rawSubtitles) ? rawSubtitles.filter(isRecord) : [];
  if (subtitles.length !== 1) return "";
  const label = subtitles[0]?.name;
  return typeof label === "string" ? (label.match(/^(.+) - Topic$/)?.[1]?.trim() ?? "") : "";
}

function parseYoutubeTakeoutPlay(row: unknown) {
  if (
    !isRecord(row) ||
    row.header !== "YouTube Music" ||
    typeof row.titleUrl !== "string" ||
    typeof row.time !== "string"
  ) {
    return null;
  }
  if (!isValidIsoTimestamp(row.time) || !isYoutubeWatchUrl(row.titleUrl)) return null;
  const artist = extractTopicArtist(row.subtitles);
  const playedAt = Date.parse(row.time);
  return artist && Number.isFinite(playedAt) ? { artist, playedAt } : null;
}

export function youtubeTakeoutPlays(data: unknown) {
  if (!Array.isArray(data)) return [];
  return data.flatMap((row: unknown) => {
    const play = parseYoutubeTakeoutPlay(row);
    return play ? [play] : [];
  });
}

// Takeout names the history after the account's language. Detect the file by
// its rows so a Spanish "historial de reproducciones.json" imports like the
// English "watch-history.json".
export function isYouTubeHistory(data: unknown) {
  return (
    Array.isArray(data) &&
    data.some(
      (row) =>
        isRecord(row) &&
        typeof row.header === "string" &&
        typeof row.titleUrl === "string" &&
        typeof row.time === "string",
    )
  );
}
