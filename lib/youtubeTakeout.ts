import { isRecord } from "./isRecord.ts";

export const isYouTubeTakeoutFile = (path: string) => /(?:^|[\\/])watch-history\.json$/i.test(path);

export function youtubeTakeoutPlays(data: unknown) {
  if (!Array.isArray(data)) return [];
  return data.flatMap((row: unknown) => {
    if (
      !isRecord(row) ||
      row.header !== "YouTube Music" ||
      typeof row.titleUrl !== "string" ||
      typeof row.time !== "string"
    )
      return [];
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(row.time))
      return [];
    const calendarDate = row.time.slice(0, 10);
    const calendar = new Date(`${calendarDate}T00:00:00Z`);
    if (
      !Number.isFinite(calendar.getTime()) ||
      calendar.toISOString().slice(0, 10) !== calendarDate
    )
      return [];
    try {
      const url = new URL(row.titleUrl);
      if (
        url.protocol !== "https:" ||
        !["music.youtube.com", "www.youtube.com", "youtube.com"].includes(url.hostname) ||
        url.pathname !== "/watch"
      )
        return [];
    } catch {
      return [];
    }
    const subtitles = Array.isArray(row.subtitles) ? row.subtitles.filter(isRecord) : [];
    if (subtitles.length !== 1) return [];
    const label = subtitles[0]?.name;
    const artist = typeof label === "string" ? label.match(/^(.+) - Topic$/)?.[1]?.trim() : "";
    const playedAt = Date.parse(row.time);
    return artist && Number.isFinite(playedAt) ? [{ artist, playedAt }] : [];
  });
}
