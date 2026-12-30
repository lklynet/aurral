import { formatDate, formatTime } from "./dateTime.ts";

export function formatBackupDate(timestamp: number, now = new Date()) {
  const date = new Date(timestamp);
  const time = formatTime(date, { hour: "numeric", minute: "2-digit" });
  if (date.toDateString() === now.toDateString()) return `Today, ${time}`;
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return `Yesterday, ${time}`;
  return `${formatDate(date)}, ${time}`;
}
