/**
 * This oracle owns artist credit parsing, MBID filtering, protected credit
 * splitting, and track performer resolution in `lib/artistCredit.ts`.
 *
 * ```ts
 * trackArtistCreditFromTags("Artist A\0Artist B", undefined) // → "Artist A, Artist B" (no NUL)
 * artistMbidsFromTag("89ad4ac3-...;AAAA...")                 // → lowercase unique non-VA UUIDs
 * splitCreditNameForMbidCount("Simon & Garfunkel, Hall & Oates", 2, ["Simon & Garfunkel", "Hall & Oates"])
 * // → ["Simon & Garfunkel", "Hall & Oates"]
 * resolveTrackPerformer({ artistName: null }, { artistName: null })
 * // → { name: null, mbid: null, inheritedAlbumArtist: false }
 * ```
 *
 * Why did ID3v2.3 multi-value tags leak NUL bytes and empty albums claim
 * inheritance? `trackArtistCreditFromTags` read `text(artist)` directly
 * instead of splitting `\0`-separated values through `tagValues`, and
 * `resolveTrackPerformer` set `inheritedAlbumArtist` without checking that the
 * album actually had a usable artist or that non-null track and album MBIDs
 * agreed.
 *
 * Three moving parts govern the contract: tag normalization (`tagValues`
 * splitting arrays and `\0` with BOM trimming, `artistNames` splitting `;`
 * with case-insensitive dedupe), Various Artists filtering (by VA MBID or
 * punctuation-normalized VA names), and performer resolution (preferring
 * non-VA track credits, falling back to non-VA album credits only when usable
 * and without conflicting MBIDs).
 *
 * For every tag input, `tagValues` splits arrays and NUL-separated strings,
 * trims BOM/whitespace, and drops empties; `artistNames` splits `;` and keeps
 * first case-insensitive occurrence; `trackArtistCreditFromTags` never emits
 * NUL bytes and replaces a non-empty primary with `artists.join(", ")` when
 * `artists` has 2+ names and any name is missing from primary by
 * case-insensitive substring match (`lib/artistCredit.ts`; Decision by Lee
 * (GitHub lklynet) via Sol review, 2026-12-04).
 *
 * For every name/MBID pair, `isVariousArtistsCredit` matches the VA MBID (any
 * case) or punctuation-normalized `"various artists" | "various" | "va" | "v a"`;
 * `artistMbidsFromTag` splits `[;,/\s]+` and NUL, lowercases, and keeps valid
 * non-VA UUIDs deduplicated in first-seen order (`lib/artistCredit.ts`).
 *
 * For every credit string, target count, and known-name list,
 * `splitCreditNameForMbidCount` returns `[]` for empty or `count < 2`,
 * protects known names at credit boundaries (longest-first), tries explicit
 * joiners before all joiners, drops empty and VA parts, and returns the split
 * only when its length equals `count` (`lib/artistCredit.ts`).
 *
 * For every track and album credit pair, `albumTrackArtist` uses `trackArtist`
 * on VA albums when non-empty, else `albumArtist`, else `trackArtist`;
 * `resolveTrackPerformer` filters VA track names and MBIDs independently,
 * prefers a usable track MBID, and sets `inheritedAlbumArtist` iff the album
 * is non-VA, has a usable name or MBID, track name is missing or matches the
 * album name case-insensitively, and non-null track/album MBIDs do not
 * conflict (Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04).
 *
 * The models compute each rule directly without calling `lib/artistCredit.ts`.
 * Limits: malformed non-UUID strings passed directly as `artistMbid` to
 * `resolveTrackPerformer` are passed through unless matching the VA MBID.
 */

import fc from "fast-check";
import { differs, oracleProperty, pass, violation, type Observation } from "@tanstack/oracles";
import {
  VARIOUS_ARTISTS_MBID,
  albumTrackArtist,
  artistMbidsFromTag,
  artistNames,
  formatArtistCredit,
  isVariousArtistsCredit,
  resolveTrackPerformer,
  splitCreditNameForMbidCount,
  tagValues,
  trackArtistCreditFromTags,
} from "../../lib/artistCredit.ts";

const UUID_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const UUID_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const UUID_VA = "89ad4ac3-39f7-470e-963a-56509c546377";

const VA_NAMES = new Set(["various artists", "various", "va", "v a"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readError(observations: ReadonlyArray<Observation>): string | null {
  const entry = observations.find((o) => o.checkpoint === "error");
  return typeof entry?.value === "string" ? entry.value : null;
}

function readObs<T>(observations: ReadonlyArray<Observation>, checkpoint: string): T | undefined {
  return observations.find((o) => o.checkpoint === checkpoint)?.value as T | undefined;
}

function modelIsVa(name: string | null | undefined, mbid: string | null = null): boolean {
  if ((mbid ?? "").trim().toLowerCase() === UUID_VA) return true;
  const norm = (name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return VA_NAMES.has(norm);
}

function modelTagValues(value: unknown): Array<string> {
  const list = Array.isArray(value) ? value : [value];
  const out: Array<string> = [];
  for (const item of list) {
    for (const part of String(item ?? "")
      .trim()
      .split("\0")) {
      const cleaned = part.trim();
      if (cleaned) out.push(cleaned);
    }
  }
  return out;
}

function modelArtistNames(value: unknown): Array<string> {
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const item of modelTagValues(value)) {
    for (const seg of item.split(";")) {
      const cleaned = seg.trim();
      const key = cleaned.toLocaleLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(cleaned);
    }
  }
  return out;
}

// --- Law 1: Tag values, artist names, and trackArtistCreditFromTags ---

type TagHistory = {
  artist: string | ReadonlyArray<string> | null;
  artists: string | ReadonlyArray<string> | null;
};

const TAG_FRAGMENTS = [
  "Daft Punk",
  "Pharrell",
  "Daft Punk feat. Pharrell",
  "Artist A\0Artist B",
  "\uFEFFArtist A\0\uFEFFArtist B",
  "Daft Punk; Pharrell; daft punk",
  "  ",
  "",
] as const;

const tagHistoryArb: fc.Arbitrary<TagHistory> = fc.record({
  artist: fc.oneof(
    fc.constant(null),
    fc.constantFrom(...TAG_FRAGMENTS),
    fc.array(fc.constantFrom(...TAG_FRAGMENTS), { minLength: 0, maxLength: 3 }),
  ),
  artists: fc.oneof(
    fc.constant(null),
    fc.constantFrom(...TAG_FRAGMENTS),
    fc.array(fc.constantFrom(...TAG_FRAGMENTS), { minLength: 0, maxLength: 3 }),
  ),
});

oracleProperty({
  id: "artist-credit-tag-parsing",
  owns: [
    "lib/artistCredit.ts#tagValues",
    "lib/artistCredit.ts#artistNames",
    "lib/artistCredit.ts#trackArtistCreditFromTags",
    "lib/artistCredit.ts#formatArtistCredit",
  ],
  law: {
    statement:
      "For every tag input, tagValues splits arrays and NUL-separated strings and trims BOM/whitespace, artistNames splits semicolons and deduplicates case-insensitively, and trackArtistCreditFromTags never emits NUL bytes and replaces a non-empty primary with artists.join(', ') when artists has 2+ names and any is missing from primary.",
    authority: "lib/artistCredit.ts; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04",
    limits: "String, string-array, and null tag inputs.",
  },
  histories: {
    arbitrary: tagHistoryArb,
    runs: 100,
    fixedSeeds: [20261204],
    states: ["nul-separated-artist", "artists-replaces-incomplete-primary", "primary-preserved"],
    constructed: [
      {
        name: "id3-nul-separated-primary",
        enters: ["nul-separated-artist"],
        build: (): TagHistory => ({
          artist: "\uFEFFArtist A\0\uFEFFArtist B",
          artists: null,
        }),
      },
      {
        name: "incomplete-primary-replaced-by-artists",
        enters: ["artists-replaces-incomplete-primary"],
        build: (): TagHistory => ({
          artist: "Daft Punk",
          artists: ["Daft Punk", "Pharrell"],
        }),
      },
      {
        name: "complete-primary-preserved",
        enters: ["primary-preserved"],
        build: (): TagHistory => ({
          artist: "Daft Punk feat. Pharrell",
          artists: ["Daft Punk", "Pharrell"],
        }),
      },
    ],
  },
  model: (history) => {
    const primary = modelTagValues(history.artist).join(", ");
    const names = modelArtistNames(history.artists);
    const normPrimary = primary.toLocaleLowerCase();
    const credit =
      names.length > 1 && names.some((n) => !normPrimary.includes(n.toLocaleLowerCase()))
        ? names.join(", ")
        : primary || names.join(", ");
    return {
      tagVals: modelTagValues(history.artist),
      names,
      credit,
      hasNul: credit.includes("\0"),
      formatted: "Daft Punk feat. Pharrell",
    };
  },
  reached: (history) => {
    const states: Array<string> = [];
    const primary = modelTagValues(history.artist).join(", ");
    const names = modelArtistNames(history.artists);
    if (typeof history.artist === "string" && history.artist.includes("\0")) {
      states.push("nul-separated-artist");
    }
    if (
      primary &&
      names.length > 1 &&
      names.some((n) => !primary.toLocaleLowerCase().includes(n.toLocaleLowerCase()))
    ) {
      states.push("artists-replaces-incomplete-primary");
    }
    if (
      primary &&
      names.length > 1 &&
      names.every((n) => primary.toLocaleLowerCase().includes(n.toLocaleLowerCase()))
    ) {
      states.push("primary-preserved");
    }
    return states;
  },
  driver: (history, observe) => {
    try {
      const credit = trackArtistCreditFromTags(history.artist, history.artists);
      const formatted = formatArtistCredit([
        { name: "Daft Punk", mbid: null, joinPhrase: " feat. " },
        { name: "Pharrell", mbid: null, joinPhrase: "" },
      ]);
      observe("out", {
        tagVals: tagValues(history.artist),
        names: artistNames(history.artists),
        credit,
        hasNul: credit.includes("\0"),
        formatted,
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "tag-parsing");
    return differs("out", "tag-parsing", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "nul-byte-in-credit-rejected",
      law: "tag-parsing",
      history: { constructed: "id3-nul-separated-primary" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out" && obs.value && typeof obs.value === "object"
            ? {
                ...obs,
                value: {
                  ...(obs.value as Record<string, unknown>),
                  credit: "Artist A\0Artist B",
                  hasNul: true,
                },
              }
            : obs,
        ),
    },
  ],
});

// --- Law 2: Various Artists & MBID filtering ---

type MbidHistory = {
  vaName: string | null;
  vaMbid: string | null;
  mbidTag: string | ReadonlyArray<string> | null;
};

const mbidHistoryArb: fc.Arbitrary<MbidHistory> = fc.record({
  vaName: fc.constantFrom(null, "", "Various Artists", "V.A.", "VA", "Various", "Daft Punk"),
  vaMbid: fc.constantFrom(null, UUID_VA, UUID_VA.toUpperCase(), UUID_A),
  mbidTag: fc.oneof(
    fc.constant(null),
    fc.constantFrom(
      UUID_A,
      `${UUID_A.toUpperCase()};${UUID_A}/${UUID_B} ${UUID_VA}`,
      `${UUID_A}\0not-a-uuid\0${UUID_B.toUpperCase()}`,
      "not-a-uuid",
    ),
    fc.array(fc.constantFrom(UUID_A, UUID_B.toUpperCase(), UUID_VA, "bad"), {
      minLength: 0,
      maxLength: 4,
    }),
  ),
});

oracleProperty({
  id: "artist-credit-va-and-mbids",
  owns: [
    "lib/artistCredit.ts#isVariousArtistsCredit",
    "lib/artistCredit.ts#artistMbidsFromTag",
    "lib/artistCredit.ts#VARIOUS_ARTISTS_MBID",
  ],
  law: {
    statement:
      "For every name/MBID pair, isVariousArtistsCredit matches the VA MBID (any case) or punctuation-normalized VA names; artistMbidsFromTag splits [;,/\\s]+ and NUL, lowercases, excludes VA and invalid UUIDs, and deduplicates in first-seen order.",
    authority: "lib/artistCredit.ts",
    limits: "Standard UUID pattern per MBID_PATTERN.",
  },
  histories: {
    arbitrary: mbidHistoryArb,
    runs: 100,
    fixedSeeds: [20261204],
    states: ["va-by-name", "va-by-mbid", "mbid-deduped-and-filtered"],
    constructed: [
      {
        name: "va-and-mbid-filtering",
        enters: ["va-by-name", "va-by-mbid", "mbid-deduped-and-filtered"],
        build: (): MbidHistory => ({
          vaName: "V.A.",
          vaMbid: UUID_VA.toUpperCase(),
          mbidTag: `${UUID_A.toUpperCase()};${UUID_A}/${UUID_B} ${UUID_VA}`,
        }),
      },
    ],
  },
  model: (history) => {
    const seen = new Set<string>();
    const mbids: Array<string> = [];
    for (const chunk of modelTagValues(history.mbidTag)) {
      for (const piece of chunk.split(/[;,/\s]+/)) {
        const lower = piece.trim().toLowerCase();
        if (!UUID_RE.test(lower) || lower === UUID_VA || seen.has(lower)) continue;
        seen.add(lower);
        mbids.push(lower);
      }
    }
    return {
      vaConstant: UUID_VA,
      isVa: modelIsVa(history.vaName, history.vaMbid),
      mbids,
    };
  },
  reached: (history) => {
    const states: Array<string> = [];
    if (modelIsVa(history.vaName, null)) states.push("va-by-name");
    if (modelIsVa(null, history.vaMbid)) states.push("va-by-mbid");
    if (typeof history.mbidTag === "string" && history.mbidTag.includes(UUID_VA)) {
      states.push("mbid-deduped-and-filtered");
    }
    return states;
  },
  driver: (history, observe) => {
    try {
      observe("out", {
        vaConstant: VARIOUS_ARTISTS_MBID,
        isVa: isVariousArtistsCredit(history.vaName, history.vaMbid),
        mbids: artistMbidsFromTag(history.mbidTag),
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "va-and-mbids");
    return differs("out", "va-and-mbids", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "va-mbid-leaked-rejected",
      law: "va-and-mbids",
      history: { constructed: "va-and-mbid-filtering" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out" && obs.value && typeof obs.value === "object"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), mbids: [UUID_VA] } }
            : obs,
        ),
    },
  ],
});

// --- Law 3: Protected credit splitting ---

type SplitCase = {
  credit: string;
  count: number;
  knownNames: ReadonlyArray<string>;
  expected: ReadonlyArray<string>;
};

const SPLIT_CASES: ReadonlyArray<SplitCase> = [
  {
    credit: "Simon & Garfunkel, Hall & Oates",
    count: 2,
    knownNames: ["Simon & Garfunkel", "Hall & Oates"],
    expected: ["Simon & Garfunkel", "Hall & Oates"],
  },
  {
    credit: "Daft Punk feat. Pharrell",
    count: 2,
    knownNames: [],
    expected: ["Daft Punk", "Pharrell"],
  },
  {
    credit: "Daft Punk; Pharrell & Nile Rodgers",
    count: 2,
    knownNames: [],
    expected: ["Daft Punk", "Pharrell & Nile Rodgers"],
  },
  {
    credit: "Daft Punk; Pharrell & Nile Rodgers",
    count: 3,
    knownNames: [],
    expected: ["Daft Punk", "Pharrell", "Nile Rodgers"],
  },
  {
    credit: "Various Artists, Daft Punk",
    count: 2,
    knownNames: [],
    expected: [],
  },
  {
    credit: "Daft Punk",
    count: 1,
    knownNames: [],
    expected: [],
  },
  {
    credit: "AC/DC & Guns N' Roses",
    count: 2,
    knownNames: ["AC/DC", "Guns N' Roses"],
    expected: ["AC/DC", "Guns N' Roses"],
  },
];

oracleProperty({
  id: "artist-credit-splitting",
  owns: ["lib/artistCredit.ts#splitCreditNameForMbidCount"],
  law: {
    statement:
      "For every credit string, count, and known-name list, splitCreditNameForMbidCount returns [] for empty or count < 2, protects known names at credit boundaries, tries explicit joiners before all joiners, drops empty and VA parts, and returns parts iff parts.length === count.",
    authority: "lib/artistCredit.ts; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04",
    limits: "Enumerated representative boundary cases.",
  },
  histories: {
    enumerated: SPLIT_CASES,
    states: ["protected-joiner", "explicit-before-all", "va-filtered-out"],
  },
  label: (c) => `${c.credit} (${c.count})`,
  model: (c) => c.expected,
  reached: (c) => {
    const states: Array<string> = [];
    if (c.knownNames.length > 0) states.push("protected-joiner");
    if (c.credit.includes(";") && c.count === 2) states.push("explicit-before-all");
    if (c.credit.includes("Various Artists")) states.push("va-filtered-out");
    return states;
  },
  driver: (c, observe) => {
    try {
      observe("parts", splitCreditNameForMbidCount(c.credit, c.count, c.knownNames));
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_c, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "credit-splitting");
    return differs("parts", "credit-splitting", readObs(observations, "parts"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "broken-protection-rejected",
      law: "credit-splitting",
      history: { enumerated: 0 },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "parts" ? { ...obs, value: ["Simon", "Garfunkel"] } : obs,
        ),
    },
  ],
});

// --- Law 4: Track performer & album artist fallback ---

type PerformerHistory = {
  trackName: string | null;
  trackMbid: string | null;
  albumName: string | null;
  albumMbid: string | null;
};

const performerHistoryArb: fc.Arbitrary<PerformerHistory> = fc.record({
  trackName: fc.constantFrom(null, "", "Daft Punk", "daft punk", "Pharrell", "Various Artists"),
  trackMbid: fc.constantFrom(null, "", UUID_A, UUID_B, UUID_VA, UUID_A.toUpperCase()),
  albumName: fc.constantFrom(null, "", "Daft Punk", "Various Artists", "VA"),
  albumMbid: fc.constantFrom(null, "", UUID_A, UUID_B, UUID_VA),
});

oracleProperty({
  id: "artist-credit-performer-resolution",
  owns: ["lib/artistCredit.ts#resolveTrackPerformer", "lib/artistCredit.ts#albumTrackArtist"],
  law: {
    statement:
      "For every track and album credit pair, albumTrackArtist uses trackArtist on VA albums when non-empty else albumArtist else trackArtist; resolveTrackPerformer ignores VA track/album names and MBIDs independently, prefers a usable track MBID, and sets inheritedAlbumArtist iff the album is non-VA with a usable name or MBID, track name is missing or matches album case-insensitively, and non-null track/album MBIDs do not conflict.",
    authority: "lib/artistCredit.ts; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04",
    limits: "Non-VA MBID strings are passed through as stored.",
  },
  histories: {
    arbitrary: performerHistoryArb,
    runs: 100,
    fixedSeeds: [20261204],
    states: [
      "empty-album-never-inherited",
      "conflicting-mbid-never-inherited",
      "valid-album-inherited",
      "va-album-uses-track",
    ],
    constructed: [
      {
        name: "empty-album-not-inherited",
        enters: ["empty-album-never-inherited"],
        build: (): PerformerHistory => ({
          trackName: null,
          trackMbid: null,
          albumName: null,
          albumMbid: null,
        }),
      },
      {
        name: "same-name-conflicting-mbids",
        enters: ["conflicting-mbid-never-inherited"],
        build: (): PerformerHistory => ({
          trackName: "Daft Punk",
          trackMbid: UUID_A,
          albumName: "Daft Punk",
          albumMbid: UUID_B,
        }),
      },
      {
        name: "missing-track-inherits-album",
        enters: ["valid-album-inherited"],
        build: (): PerformerHistory => ({
          trackName: null,
          trackMbid: null,
          albumName: "Daft Punk",
          albumMbid: UUID_A,
        }),
      },
      {
        name: "va-compilation-uses-track-artist",
        enters: ["va-album-uses-track"],
        build: (): PerformerHistory => ({
          trackName: "Pharrell",
          trackMbid: UUID_B,
          albumName: "Various Artists",
          albumMbid: UUID_VA,
        }),
      },
    ],
  },
  model: (h) => {
    const tName = (h.trackName ?? "").trim();
    const tMbid = (h.trackMbid ?? "").trim();
    const aName = (h.albumName ?? "").trim();
    const aMbid = (h.albumMbid ?? "").trim();

    const validTrackName = tName && !modelIsVa(tName, null) ? tName : null;
    const validTrackMbid = tMbid && !modelIsVa(null, tMbid) ? tMbid : null;
    const albumIsVa = modelIsVa(aName, aMbid || null);
    const albumName = albumIsVa ? null : aName || null;
    const albumMbid = albumIsVa ? null : aMbid || null;
    const hasUsableAlbum = albumName !== null || albumMbid !== null;
    const mbidConflict =
      validTrackMbid !== null &&
      albumMbid !== null &&
      validTrackMbid.toLowerCase() !== albumMbid.toLowerCase();
    const inheritedAlbumArtist =
      !albumIsVa &&
      hasUsableAlbum &&
      !mbidConflict &&
      (!validTrackName ||
        (albumName !== null && validTrackName.toLowerCase() === albumName.toLowerCase()));

    const trackArtistForAlbum = (albumIsVa && tName) || aName || tName;

    return {
      performer: {
        name: validTrackName ?? albumName,
        mbid: validTrackMbid ?? (inheritedAlbumArtist ? albumMbid : null),
        inheritedAlbumArtist,
      },
      albumTrackArtist: trackArtistForAlbum,
    };
  },
  reached: (h) => {
    const states: Array<string> = [];
    const albumIsVa = modelIsVa(h.albumName, h.albumMbid);
    const aName = albumIsVa ? null : (h.albumName ?? "").trim() || null;
    const aMbid = albumIsVa ? null : (h.albumMbid ?? "").trim() || null;
    const tName = (h.trackName ?? "").trim();
    const validTName = tName && !modelIsVa(tName, null) ? tName : null;
    const tMbid = (h.trackMbid ?? "").trim();
    const validTMbid = tMbid && !modelIsVa(null, tMbid) ? tMbid : null;
    if (!albumIsVa && aName === null && aMbid === null && validTName === null) {
      states.push("empty-album-never-inherited");
    }
    if (
      validTName &&
      aName &&
      validTName.toLowerCase() === aName.toLowerCase() &&
      validTMbid &&
      aMbid &&
      validTMbid.toLowerCase() !== aMbid.toLowerCase()
    ) {
      states.push("conflicting-mbid-never-inherited");
    }
    if (!albumIsVa && aName !== null && validTName === null) {
      states.push("valid-album-inherited");
    }
    if (albumIsVa && tName) {
      states.push("va-album-uses-track");
    }
    return states;
  },
  driver: (h, observe) => {
    try {
      observe("out", {
        performer: resolveTrackPerformer(
          { artistName: h.trackName, artistMbid: h.trackMbid },
          { artistName: h.albumName, artistMbid: h.albumMbid },
        ),
        albumTrackArtist: albumTrackArtist(h.albumName, h.albumMbid, h.trackName),
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_h, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "performer-resolution");
    return differs("out", "performer-resolution", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "wrong-inheritance-rejected",
      law: "performer-resolution",
      history: { constructed: "missing-track-inherits-album" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out" && obs.value && typeof obs.value === "object"
            ? {
                ...obs,
                value: {
                  ...(obs.value as Record<string, unknown>),
                  performer: { name: "Daft Punk", mbid: UUID_A, inheritedAlbumArtist: false },
                },
              }
            : obs,
        ),
    },
  ],
});
