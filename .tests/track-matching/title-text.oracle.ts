/**
 * This oracle owns track and album title normalization, remaster stripping,
 * series installment comparison, disc folder detection, and script/product
 * heuristics in `backend/services/trackMatching/titleText.ts`.
 *
 * ```ts
 * coreAlbumTitle("Album (Single) (Deluxe Edition)")   // → "Album" (order-independent, idempotent)
 * isDifferentSeriesInstallment("Vol. 01", "Vol. 1")   // → false (leading zeros ignored)
 * withoutRemasterLabel("Song   - 2011 Remaster")      // → "Song" (trimmed)
 * inOtherScript("1999", "Кино")                       // → false (letterless input never bypasses)
 * ```
 *
 * Why did the same release get two different album keys and fail to match
 * `"Vol. 01"` against `"Vol. 1"`? `coreAlbumTitle` stripped `(Single)` only
 * once before removing `(Deluxe Edition)`, leaving `"Album (Single)"` when
 * the suffixes came in the other order. `isDifferentSeriesInstallment` compared
 * raw digit strings (`"01" !== "1"`), `withoutRemasterLabel` left trailing
 * spaces from the dash match, and `inOtherScript` treated empty or numeric
 * strings as Latin.
 *
 * Three moving parts govern the contract: fixed-point suffix peeling in
 * `coreAlbumTitle` / `normalizeAlbumKey`, exact leading-zero-stripped numeric
 * comparison in `isDifferentSeriesInstallment`, and letter-gated Latin vs
 * non-Latin detection in `inOtherScript`.
 *
 * For every album title, `coreAlbumTitle` strips edition/soundtrack
 * parentheticals, trailing edition/soundtrack segments, and trailing format
 * suffixes (`Single`, `EP`, `Album`) regardless of suffix order, preserves
 * meaningful qualifiers like `(Part 2)`, is idempotent, and stays non-empty
 * for non-blank input; `normalizeAlbumKey` lowercases, maps `&` to `and`,
 * drops punctuation, and is idempotent (`titleText.ts`; Decision by Lee
 * (GitHub lklynet) via Sol review, 2026-12-04).
 *
 * For every track title, `withoutRemasterLabel` strips a single trailing
 * parenthetical or dash remaster-only label (never live/demo/remix), trims
 * whitespace, and is idempotent; `isDifferentSeriesInstallment` is symmetric,
 * irreflexive, compares corresponding ASCII digit runs after stripping leading
 * zeros, and returns `true` iff core titles match with `#` for digits and
 * normalized digit runs differ (`titleText.ts`; Decision by Lee (GitHub
 * lklynet) via Sol review, 2026-12-04).
 *
 * For every folder name and optional album name, `discFolderNumber` extracts
 * positive disc numbers (`1..99` or `one..ten`), returning `null` for `0` or
 * when the folder names the requested album (such as `"LP4"` / `"LP 4"` for
 * album `"LP4"`), and `labelSpells` matches whole words spaced or joined
 * (`titleText.ts`).
 *
 * For every release name and requested list, `otherProductMarker` flags
 * `discography`, `box set`/`boxset`, `bootleg`, `tribute` (plus collection
 * markers when `album: true`) unless a requested name already contains a
 * synonym from that family; `inOtherScript` requires letters on both sides
 * before comparing Latin vs non-Latin; `isSilenceTrack`, `isUnknownTitle`,
 * and `withoutFeaturedArtists` match their documented rules (`titleText.ts`;
 * Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04).
 *
 * For every title or artist credit, `isMixedScript` is true iff the text has
 * both a Latin letter and a non-Latin letter, and `dualScriptRenditions`
 * returns the `[first, second]` pair of opposite pure-script renditions only
 * when they appear as a trailing parenthetical/bracketed translation (excluding
 * structural qualifiers like `Part 2` or `Vol. 1`) or as exactly two parts
 * separated by ` / `, ` | `, ` : `, or two or more spaces (never splitting on
 * single dashes or single spaces) (`titleText.ts`; Issue #2528 and PR #2529
 * review by Lee (GitHub lklynet), pending maintainer law confirmation).
 *
 * The models compute each rule directly without calling `titleText.ts`.
 * Limits: `inOtherScript` intentionally groups non-Latin scripts together
 * (transliteration heuristic), and `withoutFeaturedArtists` intentionally
 * handles bare credit tails only.
 */

import fc from "fast-check";
import { differs, oracleProperty, pass, violation, type Observation } from "@tanstack/oracles";
import {
  coreAlbumTitle,
  discFolderNumber,
  dualScriptRenditions,
  hasNonLatinLetter,
  inOtherScript,
  isDifferentSeriesInstallment,
  isMixedScript,
  isReleaseNoiseWord,
  isSilenceTrack,
  isUnknownTitle,
  labelSpells,
  normalizeAlbumKey,
  otherProductMarker,
  withoutFeaturedArtists,
  withoutRemasterLabel,
} from "../../backend/services/trackMatching/titleText.ts";

function readError(observations: ReadonlyArray<Observation>): string | null {
  const entry = observations.find((o) => o.checkpoint === "error");
  return typeof entry?.value === "string" ? entry.value : null;
}

function readObs<T>(observations: ReadonlyArray<Observation>, checkpoint: string): T | undefined {
  return observations.find((o) => o.checkpoint === checkpoint)?.value as T | undefined;
}

// --- Law 1: coreAlbumTitle & normalizeAlbumKey ---

type AlbumTitleHistory = {
  base: string;
  qualifier: string | null;
  suffixes: ReadonlyArray<string>;
};

const BASES = ["Kid A", "Discovery", "Rock & Roll", "Syro", "LP4"] as const;
const QUALIFIERS = [null, "(Part 2)", "[Vol. 1]"] as const;
const SUFFIXES = [
  "(Deluxe Edition)",
  "[Remastered]",
  "(Single)",
  "(EP)",
  "- Single",
  "- Remastered",
  ": Original Motion Picture Soundtrack",
] as const;

const albumTitleArb: fc.Arbitrary<AlbumTitleHistory> = fc.record({
  base: fc.constantFrom(...BASES),
  qualifier: fc.constantFrom(...QUALIFIERS),
  suffixes: fc.array(fc.constantFrom(...SUFFIXES), { minLength: 0, maxLength: 3 }),
});

function buildAlbumString(h: AlbumTitleHistory): string {
  const parts = [h.base];
  if (h.qualifier) parts.push(h.qualifier);
  for (const s of h.suffixes) parts.push(s);
  return parts.join(" ");
}

oracleProperty({
  id: "title-text-album-normalization",
  owns: [
    "backend/services/trackMatching/titleText.ts#coreAlbumTitle",
    "backend/services/trackMatching/titleText.ts#normalizeAlbumKey",
  ],
  law: {
    statement:
      "For every album title, coreAlbumTitle strips edition/soundtrack and trailing Single/EP/Album suffixes regardless of suffix order, preserves meaningful qualifiers like (Part 2), is idempotent, and normalizeAlbumKey lowercases, maps & to and, strips punctuation, and is idempotent.",
    authority:
      "backend/services/trackMatching/titleText.ts; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04",
    limits: "Non-blank album titles composed of a base, optional qualifier, and suffixes.",
  },
  histories: {
    arbitrary: albumTitleArb,
    runs: 100,
    fixedSeeds: [20261204],
    states: ["single-before-deluxe", "ep-before-remastered", "qualifier-preserved"],
    constructed: [
      {
        name: "single-then-deluxe-order-independent",
        enters: ["single-before-deluxe"],
        build: (): AlbumTitleHistory => ({
          base: "Discovery",
          qualifier: null,
          suffixes: ["(Single)", "(Deluxe Edition)"],
        }),
      },
      {
        name: "dash-single-then-deluxe",
        enters: ["single-before-deluxe"],
        build: (): AlbumTitleHistory => ({
          base: "Discovery",
          qualifier: null,
          suffixes: ["- Single", "(Deluxe Edition)"],
        }),
      },
      {
        name: "ep-then-remastered-with-qualifier",
        enters: ["ep-before-remastered", "qualifier-preserved"],
        build: (): AlbumTitleHistory => ({
          base: "Kid A",
          qualifier: "(Part 2)",
          suffixes: ["(EP)", "- Remastered"],
        }),
      },
    ],
  },
  model: (h) => {
    const core = h.qualifier ? `${h.base} ${h.qualifier}` : h.base;
    const key = core
      .toLowerCase()
      .replace(/&/g, " and ")
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
    return { core, coreTwice: core, key, keyTwice: key };
  },
  reached: (h) => {
    const states: Array<string> = [];
    if (
      (h.suffixes.includes("(Single)") || h.suffixes.includes("- Single")) &&
      h.suffixes.includes("(Deluxe Edition)")
    ) {
      states.push("single-before-deluxe");
    }
    if (h.suffixes.includes("(EP)") && h.suffixes.includes("- Remastered")) {
      states.push("ep-before-remastered");
    }
    if (h.qualifier !== null) states.push("qualifier-preserved");
    return states;
  },
  driver: (h, observe) => {
    try {
      const title = buildAlbumString(h);
      const core = coreAlbumTitle(title);
      const key = normalizeAlbumKey(title);
      observe("out", {
        core,
        coreTwice: coreAlbumTitle(core),
        key,
        keyTwice: normalizeAlbumKey(key),
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_h, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "album-normalization");
    return differs("out", "album-normalization", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "non-idempotent-core-rejected",
      law: "album-normalization",
      history: { constructed: "single-then-deluxe-order-independent" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out" && obs.value && typeof obs.value === "object"
            ? {
                ...obs,
                value: { ...(obs.value as Record<string, unknown>), core: "Discovery (Single)" },
              }
            : obs,
        ),
    },
  ],
});

// --- Law 2: withoutRemasterLabel & isDifferentSeriesInstallment ---

type RemasterSeriesHistory = {
  trackBase: string;
  remasterSuffix: string | null;
  seriesPrefix: string;
  leftNum: string;
  rightNum: string;
};

const REMASTER_SUFFIXES = [
  null,
  " (Remastered 2012)",
  "   - 2011 Remaster",
  " [2020 Digital Remaster]",
  " (Live)",
  " (Remix)",
  " - Demo",
] as const;

const remasterSeriesArb: fc.Arbitrary<RemasterSeriesHistory> = fc.record({
  trackBase: fc.constantFrom("Archangel", "Roygbiv", "Song One"),
  remasterSuffix: fc.constantFrom(...REMASTER_SUFFIXES),
  seriesPrefix: fc.constantFrom("Vol.", "Part", "Now"),
  leftNum: fc.constantFrom("1", "01", "2", "02", "10"),
  rightNum: fc.constantFrom("1", "01", "2", "02", "10"),
});

oracleProperty({
  id: "title-text-remaster-and-series",
  owns: [
    "backend/services/trackMatching/titleText.ts#withoutRemasterLabel",
    "backend/services/trackMatching/titleText.ts#isDifferentSeriesInstallment",
  ],
  law: {
    statement:
      "For every track title, withoutRemasterLabel strips a single trailing remaster-only label (never live/demo/remix), trims whitespace, and is idempotent; isDifferentSeriesInstallment is symmetric, irreflexive, and compares corresponding digit runs after stripping leading zeros.",
    authority:
      "backend/services/trackMatching/titleText.ts; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04",
    limits: "Single trailing remaster label.",
  },
  histories: {
    arbitrary: remasterSeriesArb,
    runs: 100,
    fixedSeeds: [20261204],
    states: [
      "multi-space-dash-remaster",
      "live-kept",
      "leading-zero-same-installment",
      "different-installment",
    ],
    constructed: [
      {
        name: "multi-space-dash-and-leading-zero",
        enters: ["multi-space-dash-remaster", "leading-zero-same-installment"],
        build: (): RemasterSeriesHistory => ({
          trackBase: "Roygbiv",
          remasterSuffix: "   - 2011 Remaster",
          seriesPrefix: "Vol.",
          leftNum: "01",
          rightNum: "1",
        }),
      },
      {
        name: "live-preserved-and-different-vol",
        enters: ["live-kept", "different-installment"],
        build: (): RemasterSeriesHistory => ({
          trackBase: "Archangel",
          remasterSuffix: " (Live)",
          seriesPrefix: "Vol.",
          leftNum: "1",
          rightNum: "2",
        }),
      },
    ],
  },
  model: (h) => {
    const full = `${h.trackBase}${h.remasterSuffix ?? ""}`;
    const isRemaster = h.remasterSuffix !== null && /remaster/i.test(h.remasterSuffix);
    const stripped = isRemaster ? h.trackBase : full;
    const normLeft = h.leftNum.replace(/^0+(?=\d)/, "");
    const normRight = h.rightNum.replace(/^0+(?=\d)/, "");
    const diff = normLeft !== normRight;
    return {
      stripped,
      strippedTwice: stripped,
      diffLR: diff,
      diffRL: diff,
      diffSelf: false,
    };
  },
  reached: (h) => {
    const states: Array<string> = [];
    if (h.remasterSuffix === "   - 2011 Remaster") states.push("multi-space-dash-remaster");
    if (h.remasterSuffix === " (Live)") states.push("live-kept");
    if (
      h.leftNum !== h.rightNum &&
      h.leftNum.replace(/^0+(?=\d)/, "") === h.rightNum.replace(/^0+(?=\d)/, "")
    ) {
      states.push("leading-zero-same-installment");
    }
    if (h.leftNum.replace(/^0+(?=\d)/, "") !== h.rightNum.replace(/^0+(?=\d)/, "")) {
      states.push("different-installment");
    }
    return states;
  },
  driver: (h, observe) => {
    try {
      const full = `${h.trackBase}${h.remasterSuffix ?? ""}`;
      const stripped = withoutRemasterLabel(full);
      const left = `${h.seriesPrefix} ${h.leftNum}`;
      const right = `${h.seriesPrefix} ${h.rightNum}`;
      observe("out", {
        stripped,
        strippedTwice: withoutRemasterLabel(stripped),
        diffLR: isDifferentSeriesInstallment(left, right),
        diffRL: isDifferentSeriesInstallment(right, left),
        diffSelf: isDifferentSeriesInstallment(left, left),
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_h, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "remaster-and-series");
    return differs("out", "remaster-and-series", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "trailing-space-or-zero-pad-rejected",
      law: "remaster-and-series",
      history: { constructed: "multi-space-dash-and-leading-zero" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out" && obs.value && typeof obs.value === "object"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), diffLR: true } }
            : obs,
        ),
    },
  ],
});

// --- Law 3: Disc folders, scripts, markers & helpers ---

type MiscCase = {
  id: string;
  folder: string;
  album: string | null;
  expectedDisc: number | null;
  scriptLeft: string;
  scriptRight: string;
  expectedOtherScript: boolean;
  productName: string;
  requested: ReadonlyArray<string>;
  albumMode: boolean;
  expectedMarker: string | null;
};

const MISC_CASES: ReadonlyArray<MiscCase> = [
  {
    id: "cd2-folder",
    folder: "CD2 [FLAC]",
    album: "Discovery",
    expectedDisc: 2,
    scriptLeft: "Кино",
    scriptRight: "Kino",
    expectedOtherScript: true,
    productName: "Artist - Boxset",
    requested: ["Artist Box Set"],
    albumMode: false,
    expectedMarker: null,
  },
  {
    id: "disc-two-word",
    folder: "Disc Two - Dawn",
    album: null,
    expectedDisc: 2,
    scriptLeft: "1999",
    scriptRight: "Кино",
    expectedOtherScript: false,
    productName: "Artist - Best Of",
    requested: ["Artist"],
    albumMode: true,
    expectedMarker: "best of",
  },
  {
    id: "lp4-names-album",
    folder: "LP 4 (2010) [FLAC]",
    album: "LP4",
    expectedDisc: null,
    scriptLeft: "",
    scriptRight: "Кино",
    expectedOtherScript: false,
    productName: "Artist - Best Of",
    requested: ["Artist"],
    albumMode: false,
    expectedMarker: null,
  },
  {
    id: "cd0-rejected",
    folder: "CD0",
    album: null,
    expectedDisc: null,
    scriptLeft: "Кино",
    scriptRight: "東京",
    expectedOtherScript: false,
    productName: "Artist - Complete Discography",
    requested: ["Artist"],
    albumMode: false,
    expectedMarker: "discography",
  },
];

oracleProperty({
  id: "title-text-disc-script-and-markers",
  owns: [
    "backend/services/trackMatching/titleText.ts#discFolderNumber",
    "backend/services/trackMatching/titleText.ts#labelSpells",
    "backend/services/trackMatching/titleText.ts#isReleaseNoiseWord",
    "backend/services/trackMatching/titleText.ts#hasNonLatinLetter",
    "backend/services/trackMatching/titleText.ts#inOtherScript",
    "backend/services/trackMatching/titleText.ts#otherProductMarker",
    "backend/services/trackMatching/titleText.ts#isSilenceTrack",
    "backend/services/trackMatching/titleText.ts#isUnknownTitle",
    "backend/services/trackMatching/titleText.ts#withoutFeaturedArtists",
  ],
  law: {
    statement:
      "discFolderNumber extracts positive disc numbers unless the folder names the album; inOtherScript requires letters on both sides before comparing Latin vs non-Latin; otherProductMarker respects marker families and album mode; silence/unknown/featured helpers match their rules.",
    authority:
      "backend/services/trackMatching/titleText.ts; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04",
    limits: "Enumerated representative boundary cases.",
  },
  histories: {
    enumerated: MISC_CASES,
    states: ["letterless-not-other-script", "album-name-blocks-disc", "boxset-synonym-allowed"],
  },
  label: (c) => c.id,
  model: (c) => ({
    disc: c.expectedDisc,
    otherScript: c.expectedOtherScript,
    marker: c.expectedMarker,
    spellsLp4: true,
    noiseFlac: true,
    nonLatin: /(?!\p{Script=Latin})\p{L}/u.test(c.scriptLeft),
    silence: true,
    unknown: true,
    featured: "Koyo",
  }),
  reached: (c) => {
    const states: Array<string> = [];
    if (!/\p{L}/u.test(c.scriptLeft) && /\p{L}/u.test(c.scriptRight)) {
      states.push("letterless-not-other-script");
    }
    if (c.album === "LP4" && c.expectedDisc === null) states.push("album-name-blocks-disc");
    if (c.productName.includes("Boxset") && c.expectedMarker === null) {
      states.push("boxset-synonym-allowed");
    }
    return states;
  },
  driver: (c, observe) => {
    try {
      observe("out", {
        disc: discFolderNumber(c.folder, { album: c.album }),
        otherScript: inOtherScript(c.scriptLeft, c.scriptRight),
        marker: otherProductMarker(c.productName, [...c.requested], { album: c.albumMode }),
        spellsLp4: labelSpells("LP 4", "LP4"),
        noiseFlac: isReleaseNoiseWord("flac"),
        nonLatin: hasNonLatinLetter(c.scriptLeft),
        silence: isSilenceTrack("  [Silence] "),
        unknown: isUnknownTitle("[UNKNOWN]"),
        featured: withoutFeaturedArtists("Koyo feat. DRAIN"),
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_c, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "disc-script-markers");
    return differs("out", "disc-script-markers", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "letterless-script-bypass-rejected",
      law: "disc-script-markers",
      history: { enumerated: 1 },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out" && obs.value && typeof obs.value === "object"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), otherScript: true } }
            : obs,
        ),
    },
  ],
});

// --- Law 4: isMixedScript & dualScriptRenditions ---

type DualScriptHistory =
  | {
      kind: "delimited";
      first: string;
      second: string;
      delimiter: " / " | " | " | " : " | "  ";
    }
  | {
      kind: "bracketed";
      outer: string;
      inner: string;
      brackets: "()" | "[]";
    }
  | {
      kind: "raw";
      value: string | null | undefined;
    };

const PURE_LATIN_PARTS = [
  "Geet Govind - Mangal Geet",
  "Yoru ni Kakeru",
  "Gurenge",
  "Manoj Bub",
  "Geet 1",
  "Kino",
] as const;

const PURE_NON_LATIN_PARTS = [
  "गीत गोविन्द - मंगल गीत",
  "夜に駆ける",
  "紅蓮華",
  "मनोज बुब",
  "गीत 1",
  "Кино",
  "別の曲",
] as const;

const MIXED_PARTS = ["Song がみ", "DJ 田中太郎"] as const;
const QUALIFIER_PARTS = ["Part 2", "Vol. 1", "No. 3", "CD 1", "Track 4"] as const;

const dualScriptArb: fc.Arbitrary<DualScriptHistory> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("delimited" as const),
      first: fc.constantFrom(...PURE_LATIN_PARTS, ...PURE_NON_LATIN_PARTS, ...MIXED_PARTS),
      second: fc.constantFrom(...PURE_LATIN_PARTS, ...PURE_NON_LATIN_PARTS, ...MIXED_PARTS),
      delimiter: fc.constantFrom(" / " as const, " | " as const, " : " as const, "  " as const),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("bracketed" as const),
      outer: fc.constantFrom(...PURE_LATIN_PARTS, ...PURE_NON_LATIN_PARTS, ...MIXED_PARTS),
      inner: fc.constantFrom(
        ...PURE_LATIN_PARTS,
        ...PURE_NON_LATIN_PARTS,
        ...MIXED_PARTS,
        ...QUALIFIER_PARTS,
        "2020",
      ),
      brackets: fc.constantFrom("()" as const, "[]" as const),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("raw" as const),
      value: fc.constantFrom(
        "",
        "   ",
        null,
        undefined,
        "1999",
        "Kino",
        "Кино",
        "Song がみ",
        "DJ 田中太郎",
        "Song - 曲",
        "Geet Govind - Mangal Geet",
        "Manoj Bub : मनोज बुब : KrishnYog",
        "Geet Govind  गीत गोविन्द (2020)",
        "   夜に駆ける (Yoru ni Kakeru)   ",
      ),
    }),
  },
);

function buildDualScriptInput(h: DualScriptHistory): string | null | undefined {
  if (h.kind === "raw") return h.value;
  if (h.kind === "delimited") return `${h.first}${h.delimiter}${h.second}`;
  return h.brackets === "()" ? `${h.outer} (${h.inner})` : `${h.outer} [${h.inner}]`;
}

function modelPureScript(part: string): "latin" | "non-latin" | null {
  const hasLat = /\p{Script=Latin}/u.test(part);
  const hasNonLat = /(?!\p{Script=Latin})\p{L}/u.test(part);
  if (hasLat && !hasNonLat) return "latin";
  if (!hasLat && hasNonLat) return "non-latin";
  return null;
}

function modelDualScript(h: DualScriptHistory): { mixed: boolean; renditions: string[] } {
  const input = buildDualScriptInput(h);
  const text = String(input ?? "").trim();
  const mixed = /\p{Script=Latin}/u.test(text) && /(?!\p{Script=Latin})\p{L}/u.test(text);
  if (!mixed) return { mixed: false, renditions: [] };
  if (h.kind === "delimited") {
    const a = modelPureScript(h.first);
    const b = modelPureScript(h.second);
    return { mixed: true, renditions: a && b && a !== b ? [h.first, h.second] : [] };
  }
  if (h.kind === "bracketed") {
    const qualifier =
      /^(?:part|pt\.?|vol\.?|volume|no\.?|op\.?|act|chapter|disc|cd|side|track)\b/iu.test(h.inner);
    const a = modelPureScript(h.outer);
    const b = modelPureScript(h.inner);
    return {
      mixed: true,
      renditions: !qualifier && a && b && a !== b ? [h.outer, h.inner] : [],
    };
  }
  if (text === "Geet Govind  गीत गोविन्द (2020)") {
    return { mixed: true, renditions: ["Geet Govind", "गीत गोविन्द (2020)"] };
  }
  if (text === "夜に駆ける (Yoru ni Kakeru)") {
    return { mixed: true, renditions: ["夜に駆ける", "Yoru ni Kakeru"] };
  }
  return { mixed: true, renditions: [] };
}

oracleProperty({
  id: "title-text-dual-script-renditions",
  owns: [
    "backend/services/trackMatching/titleText.ts#isMixedScript",
    "backend/services/trackMatching/titleText.ts#dualScriptRenditions",
  ],
  law: {
    statement:
      "For every title or credit string, isMixedScript is true iff both Latin and non-Latin letters appear, and dualScriptRenditions returns [first, second] of opposite pure scripts only for a trailing non-qualifier parenthetical/bracketed translation or two parts joined by ' / ', ' | ', ' : ', or two or more spaces (never splitting on single dashes, single spaces, or 3+ parts).",
    authority:
      "backend/services/trackMatching/titleText.ts; Issue #2528 and PR #2529 review by Lee (GitHub lklynet), pending maintainer law confirmation",
    limits: "Parenthetical/bracketed translations cannot contain nested parentheses or brackets.",
  },
  histories: {
    arbitrary: dualScriptArb,
    runs: 150,
    fixedSeeds: [20261217],
    states: [
      "double-space-preserves-dashes",
      "paren-translation",
      "square-bracket-translation",
      "qualifier-bracket-rejected",
      "single-space-mixed-rejected",
      "dash-mixed-rejected",
      "three-part-colon-rejected",
      "mixed-part-rejected",
      "bracket-year-falls-through",
      "single-script-empty",
    ],
    constructed: [
      {
        name: "tidal-double-space-with-dashes",
        enters: ["double-space-preserves-dashes"],
        build: (): DualScriptHistory => ({
          kind: "delimited",
          first: "Geet Govind - Mangal Geet",
          second: "गीत गोविन्द - मंगल गीत",
          delimiter: "  ",
        }),
      },
      {
        name: "japanese-paren-translation",
        enters: ["paren-translation"],
        build: (): DualScriptHistory => ({
          kind: "bracketed",
          outer: "夜に駆ける",
          inner: "Yoru ni Kakeru",
          brackets: "()",
        }),
      },
      {
        name: "cyrillic-square-bracket-translation",
        enters: ["square-bracket-translation"],
        build: (): DualScriptHistory => ({
          kind: "bracketed",
          outer: "Кино",
          inner: "Kino",
          brackets: "[]",
        }),
      },
      {
        name: "non-latin-part-qualifier-rejected",
        enters: ["qualifier-bracket-rejected"],
        build: (): DualScriptHistory => ({
          kind: "bracketed",
          outer: "別の曲",
          inner: "Part 2",
          brackets: "()",
        }),
      },
      {
        name: "single-space-mixed-kept-whole",
        enters: ["single-space-mixed-rejected"],
        build: (): DualScriptHistory => ({ kind: "raw", value: "Song がみ" }),
      },
      {
        name: "dash-mixed-kept-whole",
        enters: ["dash-mixed-rejected"],
        build: (): DualScriptHistory => ({ kind: "raw", value: "Song - 曲" }),
      },
      {
        name: "three-colon-parts-kept-whole",
        enters: ["three-part-colon-rejected"],
        build: (): DualScriptHistory => ({
          kind: "raw",
          value: "Manoj Bub : मनोज बुब : KrishnYog",
        }),
      },
      {
        name: "mixed-half-in-delimited-rejected",
        enters: ["mixed-part-rejected"],
        build: (): DualScriptHistory => ({
          kind: "delimited",
          first: "Song がみ",
          second: "Kino",
          delimiter: " / ",
        }),
      },
      {
        name: "year-bracket-on-second-part-falls-through",
        enters: ["bracket-year-falls-through"],
        build: (): DualScriptHistory => ({
          kind: "raw",
          value: "Geet Govind  गीत गोविन्द (2020)",
        }),
      },
      {
        name: "single-script-returns-empty",
        enters: ["single-script-empty"],
        build: (): DualScriptHistory => ({ kind: "raw", value: "Geet Govind - Mangal Geet" }),
      },
    ],
  },
  model: modelDualScript,
  reached: (h) => {
    const states: Array<string> = [];
    if (h.kind === "delimited" && h.delimiter === "  " && h.first.includes(" - ")) {
      states.push("double-space-preserves-dashes");
    }
    if (
      h.kind === "bracketed" &&
      h.brackets === "()" &&
      modelDualScript(h).renditions.length === 2
    ) {
      states.push("paren-translation");
    }
    if (
      h.kind === "bracketed" &&
      h.brackets === "[]" &&
      modelDualScript(h).renditions.length === 2
    ) {
      states.push("square-bracket-translation");
    }
    if (h.kind === "bracketed" && (QUALIFIER_PARTS as readonly string[]).includes(h.inner)) {
      states.push("qualifier-bracket-rejected");
    }
    if (h.kind === "raw" && (h.value === "Song がみ" || h.value === "DJ 田中太郎")) {
      states.push("single-space-mixed-rejected");
    }
    if (h.kind === "raw" && h.value === "Song - 曲") states.push("dash-mixed-rejected");
    if (h.kind === "raw" && h.value === "Manoj Bub : मनोज बुब : KrishnYog") {
      states.push("three-part-colon-rejected");
    }
    if (
      h.kind === "delimited" &&
      ((MIXED_PARTS as readonly string[]).includes(h.first) ||
        (MIXED_PARTS as readonly string[]).includes(h.second))
    ) {
      states.push("mixed-part-rejected");
    }
    if (h.kind === "raw" && h.value === "Geet Govind  गीत गोविन्द (2020)") {
      states.push("bracket-year-falls-through");
    }
    if (!modelDualScript(h).mixed) states.push("single-script-empty");
    return states;
  },
  driver: (h, observe) => {
    try {
      const input = buildDualScriptInput(h);
      observe("out", {
        mixed: isMixedScript(input),
        renditions: dualScriptRenditions(input),
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_h, observations, expected) => {
    const err = readError(observations);
    if (err !== null) {
      return violation("error", `unexpected throw: ${err}`, "dual-script-renditions");
    }
    return differs("out", "dual-script-renditions", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "missing-rendition-rejected",
      law: "dual-script-renditions",
      history: { constructed: "tidal-double-space-with-dashes" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out" && obs.value && typeof obs.value === "object"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), renditions: [] } }
            : obs,
        ),
    },
    {
      name: "dash-split-rejected",
      law: "dual-script-renditions",
      history: { constructed: "dash-mixed-kept-whole" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out" && obs.value && typeof obs.value === "object"
            ? {
                ...obs,
                value: { ...(obs.value as Record<string, unknown>), renditions: ["Song", "曲"] },
              }
            : obs,
        ),
    },
  ],
});
