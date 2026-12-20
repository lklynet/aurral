// Node reports "Etc/Unknown", which Intl rejects, when TZ is blank, and no name when TZ is
// unrecognized. Dates are in UTC either way.
export function serverTimeZone() {
  const zone: string | undefined = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return !zone || zone === "Etc/Unknown" ? "UTC" : zone;
}
