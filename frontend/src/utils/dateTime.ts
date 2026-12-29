const DATE_TIME_FORMATS: readonly string[] = ["browser", "day-first", "year-first"];

let currentFormat = "browser";

export const normalizeDateTimeFormat = (value: string | undefined): string =>
  value !== undefined && DATE_TIME_FORMATS.includes(value) ? value : "browser";

export const setDateTimeFormat = (value: string) => {
  currentFormat = normalizeDateTimeFormat(value);
};

const pad = (value: number) => String(value).padStart(2, "0");

export const parseCalendarDate = (value: string | null | undefined) => {
  if (!value) return null;
  const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) {
    const [, year, month, day] = match;
    return new Date(Number(year), Number(month) - 1, Number(day));
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
};

const dateFormatterCache = new Map<string, Intl.DateTimeFormat>();
let defaultDateFormatter: Intl.DateTimeFormat | null = null;
let defaultTimeFormatter: Intl.DateTimeFormat | null = null;
let defaultDateTimeFormatter: Intl.DateTimeFormat | null = null;

function cachedDateTimeFormat(
  kind: "date" | "time" | "datetime",
  options: Intl.DateTimeFormatOptions,
) {
  const key = `${kind}:${JSON.stringify(options)}`;
  let formatter = dateFormatterCache.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(undefined, options);
    if (dateFormatterCache.size >= 32) dateFormatterCache.clear();
    dateFormatterCache.set(key, formatter);
  }
  return formatter;
}

export const formatDate = (date: Date, options?: Intl.DateTimeFormatOptions) => {
  if (Number.isNaN(date.getTime())) return date.toLocaleDateString(undefined, options);
  if (currentFormat === "browser") {
    if (options) return cachedDateTimeFormat("date", options).format(date);
    defaultDateFormatter ??= new Intl.DateTimeFormat(undefined);
    return defaultDateFormatter.format(date);
  }
  const utc = options?.timeZone === "UTC";
  const year = utc ? date.getUTCFullYear() : date.getFullYear();
  const month = pad((utc ? date.getUTCMonth() : date.getMonth()) + 1);
  const day = pad(utc ? date.getUTCDate() : date.getDate());
  return currentFormat === "day-first" ? `${day}/${month}/${year}` : `${year}/${month}/${day}`;
};

export const formatCalendarDate = (value: string | null | undefined) => {
  const date = parseCalendarDate(value);
  return date ? formatDate(date) : null;
};

export const formatTime = (date: Date, options?: Intl.DateTimeFormatOptions) => {
  if (Number.isNaN(date.getTime())) return date.toLocaleTimeString(undefined, options);
  if (currentFormat === "browser") {
    if (options) return cachedDateTimeFormat("time", options).format(date);
    defaultTimeFormatter ??= new Intl.DateTimeFormat(undefined, {
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
    });
    return defaultTimeFormatter.format(date);
  }
  const utc = options?.timeZone === "UTC";
  return `${pad(utc ? date.getUTCHours() : date.getHours())}:${pad(
    utc ? date.getUTCMinutes() : date.getMinutes(),
  )}`;
};

export const formatDateTime = (date: Date, options?: Intl.DateTimeFormatOptions) => {
  if (Number.isNaN(date.getTime())) return date.toLocaleString(undefined, options);
  if (currentFormat === "browser") {
    if (options) return cachedDateTimeFormat("datetime", options).format(date);
    defaultDateTimeFormatter ??= new Intl.DateTimeFormat(undefined, {
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
    });
    return defaultDateTimeFormatter.format(date);
  }
  const datePart = formatDate(date, options);
  const timePart = formatTime(date, options);
  return currentFormat === "day-first" ? `${timePart} ${datePart}` : `${datePart} ${timePart}`;
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
let relativeFormatter: Intl.RelativeTimeFormat | null = null;
const getRelativeFormatter = () =>
  (relativeFormatter ??= new Intl.RelativeTimeFormat("en", { numeric: "auto" }));

const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());

const calendarDaysBetween = (date: Date, now: Date) =>
  Math.round((startOfDay(date).getTime() - startOfDay(now).getTime()) / DAY);

type RelativeTimeOptions = { now?: Date; unit?: "day" };

const formatRelativeSubDay = (diff: number) => {
  const distance = Math.abs(diff);
  if (distance < 45_000) return getRelativeFormatter().format(0, "second");
  if (distance < HOUR) return getRelativeFormatter().format(Math.round(diff / MINUTE), "minute");
  if (distance < DAY) return getRelativeFormatter().format(Math.round(diff / HOUR), "hour");
  return null;
};

export const formatRelativeTime = (
  date: Date,
  { now = new Date(), unit }: RelativeTimeOptions = {},
) => {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return "";
  const diff = date.getTime() - now.getTime();
  if (unit !== "day") {
    const subDay = formatRelativeSubDay(diff);
    if (subDay !== null) return subDay;
  }
  const days = unit === "day" ? calendarDaysBetween(date, now) : Math.round(diff / DAY);
  if (Math.abs(days) < 7) return getRelativeFormatter().format(days, "day");
  if (Math.abs(days) < 30) return getRelativeFormatter().format(Math.round(days / 7), "week");
  if (Math.abs(days) < 365) return getRelativeFormatter().format(Math.round(days / 30), "month");
  return getRelativeFormatter().format(Math.round(days / 365), "year");
};

export const nextRelativeTimeChange = (
  date: Date,
  { now = new Date(), unit }: RelativeTimeOptions = {},
) => {
  const distance = Math.abs(date.getTime() - now.getTime());
  if (unit !== "day" && distance < HOUR) return 30_000;
  if (unit !== "day" && distance < DAY) return 5 * MINUTE;
  const nextMidnight = startOfDay(now).getTime() + DAY;
  return Math.max(nextMidnight - now.getTime() + 1000, MINUTE);
};
