/**
 * This oracle owns filename sanitization, UTF-8 byte truncation, track
 * filename formatting, and positive integer parsing in
 * `backend/services/downloadUtils.ts`.
 *
 * ```ts
 * sanitizePathPart("Track\0Name\n")                 // → "Track_Name" (no NUL or control chars)
 * truncatePathBytes("é".repeat(200), 200)           // → <= 200 UTF-8 bytes with ~<hash6>
 * buildTrackFileName({ trackNumber: 7, discNumber: 2, trackName: "Song" }, ".flac")
 * // → "2-07 - Song.flac" (<= 230 UTF-8 bytes)
 * normalizePositiveInteger(true)                    // → null (booleans never become 1)
 * ```
 *
 * Why did control characters survive into filenames and `true` become track 1?
 * `sanitizePathPart` replaced Windows punctuation but missed ASCII control
 * bytes (`\x00-\x1f`, `\x7f`), letting NUL bytes crash `fs`, and
 * `normalizePositiveInteger` coerced booleans via `Number(true) === 1`.
 *
 * For every input string and positive `maxBytes`, `sanitizePathPart` replaces
 * `< > : " / \ | ? *` and ASCII control chars (`\x00-\x1f`, `\x7f`) with `_`,
 * strips leading/trailing whitespace and dots, never exceeds `maxBytes` UTF-8
 * bytes, and falls back to `fallback` when empty
 * (`backend/services/downloadUtils.ts`; Decision by Lee (GitHub lklynet) via
 * Sol review, 2026-12-04).
 *
 * For every track job and extension, `buildTrackFileName` formats
 * `07 - Title.ext` (or `2-07 - Title.ext` when `disc > 1`) with no NUL/control
 * characters and within `MAX_TRACK_FILENAME_BYTES` when the prefix+ext fits;
 * `normalizePositiveInteger` accepts only finite positive numbers or numeric
 * strings, returning `Math.floor(n)` when `>= 1` and `null` for booleans,
 * blanks, or non-positive values (`backend/services/downloadUtils.ts`; Decision
 * by Lee (GitHub lklynet) via Sol review, 2026-12-04).
 *
 * Limits: extensions longer than `MAX_TRACK_FILENAME_BYTES` are outside this
 * oracle's domain.
 */

import fc from "fast-check";
import { differs, oracleProperty, pass, violation, type Observation } from "@tanstack/oracles";
import {
  MAX_TRACK_FILENAME_BYTES,
  buildTrackFileName,
  normalizePositiveInteger,
  sanitizePathPart,
  truncatePathBytes,
} from "../../backend/services/downloadUtils.ts";

function readError(observations: ReadonlyArray<Observation>): string | null {
  const entry = observations.find((o) => o.checkpoint === "error");
  return typeof entry?.value === "string" ? entry.value : null;
}

function readObs<T>(observations: ReadonlyArray<Observation>, checkpoint: string): T | undefined {
  return observations.find((o) => o.checkpoint === checkpoint)?.value as T | undefined;
}

const HAS_FORBIDDEN_PRINTABLE = /[<>:"/\\|?*]/;

function hasControlChar(value: string) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasForbiddenChar(value: string) {
  return HAS_FORBIDDEN_PRINTABLE.test(value) || hasControlChar(value);
}

type SanitizeHistory = {
  raw: string;
  maxBytes: number;
  trackNumber: number | string | boolean | null;
  discNumber: number | string | boolean | null;
};

const RAW_PARTS = [
  "Normal Track",
  "Track\0Name",
  "Track\nName\r\n",
  "Track\x01\x1f\x7fName",
  "  ...Hidden...  ",
  'a/b\\c:d*e?f"g<h>i|j',
  "é".repeat(150),
  "🔥".repeat(80),
  "",
] as const;

const sanitizeArb: fc.Arbitrary<SanitizeHistory> = fc.record({
  raw: fc.constantFrom(...RAW_PARTS),
  maxBytes: fc.constantFrom(12, 40, 200),
  trackNumber: fc.constantFrom(null, 0, -1, 1, 7, 12, "3", " 5 ", "", true, false, 2.9),
  discNumber: fc.constantFrom(null, 0, 1, 2, "2", true, false),
});

function modelPositiveInt(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    const floored = Math.floor(value);
    return floored > 0 ? floored : null;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return null;
    const floored = Math.floor(parsed);
    return floored > 0 ? floored : null;
  }
  return null;
}

oracleProperty({
  id: "download-utils-paths-and-numbers",
  owns: [
    "backend/services/downloadUtils.ts#sanitizePathPart",
    "backend/services/downloadUtils.ts#truncatePathBytes",
    "backend/services/downloadUtils.ts#buildTrackFileName",
    "backend/services/downloadUtils.ts#normalizePositiveInteger",
  ],
  law: {
    statement:
      "For every input, sanitizePathPart strips forbidden and ASCII control characters, strips leading/trailing dots and spaces, stays within maxBytes UTF-8 bytes, and falls back when empty; buildTrackFileName respects byte limits and position prefixes; normalizePositiveInteger accepts only positive finite numbers or numeric strings.",
    authority:
      "backend/services/downloadUtils.ts; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04",
    limits: "Positive maxBytes >= 12 and short audio extensions.",
  },
  histories: {
    arbitrary: sanitizeArb,
    runs: 100,
    fixedSeeds: [20261204],
    states: ["nul-and-control-sanitized", "boolean-rejected", "long-utf8-truncated"],
    constructed: [
      {
        name: "nul-control-and-boolean-track",
        enters: ["nul-and-control-sanitized", "boolean-rejected"],
        build: (): SanitizeHistory => ({
          raw: "Track\0Name",
          maxBytes: 200,
          trackNumber: true,
          discNumber: false,
        }),
      },
      {
        name: "long-multibyte-truncated-within-budget",
        enters: ["long-utf8-truncated"],
        build: (): SanitizeHistory => ({
          raw: "🔥".repeat(80),
          maxBytes: 40,
          trackNumber: 7,
          discNumber: 2,
        }),
      },
    ],
  },
  model: (h) => ({
    noForbidden: true,
    noEdgeDotOrSpace: true,
    withinMaxBytes: true,
    nonEmpty: true,
    trackNum: modelPositiveInt(h.trackNumber),
    discNum: modelPositiveInt(h.discNumber),
    fileWithinLimit: true,
    fileNoForbidden: true,
  }),
  reached: (h) => {
    const states: Array<string> = [];
    if (hasControlChar(h.raw)) states.push("nul-and-control-sanitized");
    if (typeof h.trackNumber === "boolean" || typeof h.discNumber === "boolean") {
      states.push("boolean-rejected");
    }
    if (Buffer.byteLength(h.raw, "utf8") > h.maxBytes) states.push("long-utf8-truncated");
    return states;
  },
  driver: (h, observe) => {
    try {
      const sanitized = sanitizePathPart(h.raw, "Unknown", h.maxBytes);
      truncatePathBytes(h.raw, h.maxBytes);
      const file = buildTrackFileName(
        {
          trackName: h.raw,
          trackNumber: h.trackNumber as number | null,
          discNumber: h.discNumber as number | null,
        },
        ".flac",
      );
      observe("out", {
        noForbidden: !hasForbiddenChar(sanitized),
        noEdgeDotOrSpace: !/^[\s.]|[\s.]$/.test(sanitized),
        withinMaxBytes: Buffer.byteLength(sanitized, "utf8") <= h.maxBytes,
        nonEmpty: sanitized.length > 0,
        trackNum: normalizePositiveInteger(h.trackNumber),
        discNum: normalizePositiveInteger(h.discNumber),
        fileWithinLimit: Buffer.byteLength(file, "utf8") <= MAX_TRACK_FILENAME_BYTES,
        fileNoForbidden: !hasForbiddenChar(file),
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_h, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "download-utils");
    return differs("out", "download-utils", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "forbidden-char-rejected",
      law: "download-utils",
      history: { constructed: "nul-control-and-boolean-track" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out" && obs.value && typeof obs.value === "object"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), noForbidden: false } }
            : obs,
        ),
    },
  ],
});
