import { formatDate, formatTime } from "./dateTime.ts";

const DAY = 24 * 60 * 60 * 1000;

export function formatBackupDate(timestamp: number, now = new Date()) {
  const date = new Date(timestamp);
  const time = formatTime(date, { hour: "numeric", minute: "2-digit" });
  if (date.toDateString() === now.toDateString()) return `Today, ${time}`;
  if (date.toDateString() === new Date(now.getTime() - DAY).toDateString())
    return `Yesterday, ${time}`;
  return `${formatDate(date)}, ${time}`;
}
