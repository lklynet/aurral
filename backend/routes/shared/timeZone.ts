import * as v from "valibot";

const isTimeZone = (value: string) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
};

export const timeZone = v.pipe(
  v.string(),
  v.maxLength(100),
  v.check(isTimeZone, "Unknown timezone"),
);
