/**
 * This oracle owns audio quality profile normalization, measured audio
 * classification, upgrade eligibility, and advertised candidate ordering in
 * `backend/services/qualityProfileModel.ts` and `lib/qualityTiers.ts`.
 *
 * ```ts
 * normalizeQualityProfile(normalizeQualityProfile(x)) // → identical to normalizeQualityProfile(x)
 * classifyAudioQuality(parsed, "track.flac")          // → flac-hires (>16-bit or >48kHz), flac-standard, or null
 * getQualityState({ tier }, profile)                  // → "preferred" | "upgrade" | "below-floor"
 * isQualityUpgrade({ tier }, currentTier, profile)    // → strict rank improvement (or <= cutoff from null/unknown)
 * orderAdvertisedQualityCandidates(entries, opts)     // → eligible entries sorted by rank, stable on ties
 * ```
 *
 * Why did missing FLAC headers or 96 kbps MP3s slip past the quality gate?
 * In JavaScript `Number(null)` is `0`, which passes `Number.isFinite(0)` and
 * stamps a headerless FLAC as `flac-standard` (`0 Hz / 0-bit`) and turns
 * `intervalDays: null` or `""` into `1` day instead of the `2`-day default.
 * Meanwhile, an explicit `< 128 kbps` MP3 returns `tier: null` and fell into the
 * same fallback as an unknown-bitrate MP3, admitting files that can never meet
 * a tier.
 *
 * Three moving parts govern the contract: the normalized 10-tier profile
 * (`order`, non-empty `enabled`, `cutoff` inside `enabled`, integer
 * `intervalDays` in `[1, 365]`), the tier classifier (positive finite FLAC
 * metrics and rounded lossy kbps thresholds `>= 128`), and the prefilter
 * boundary (rejecting never-tiered extensions and explicit `< 128 kbps` lossy
 * candidates while keeping unknown-codec and unknown-bitrate candidates when
 * an eligible tier exists).
 *
 * For every raw profile input, `normalizeQualityProfile` returns a permutation
 * of all 10 known tier IDs in `order`, a non-empty deduplicated subset of known
 * tiers in `enabled`, a `cutoff` inside `enabled`, and an integer
 * `intervalDays` in `[1, 365]` (using `fallback` for missing, `null`, empty, or
 * non-numeric values), is idempotent, and `qualityPresetOf` matches
 * `"lossless"` or `"smaller"` iff `order`, enabled set, and `cutoff` match
 * (`.tests/download/quality-profile.test.ts`; Decision by Lee (GitHub lklynet)
 * via Sol review, 2026-12-04).
 *
 * For every parsed audio object and file path, `classifyAudioQuality` requires
 * positive finite `sampleRate` and `bitDepth` for FLAC (`> 16` or `> 48000`
 * gives `"flac-hires"`, else `"flac-standard"`, `null` when `lossless ===
 * false` or either metric is missing or `<= 0`), returns `null` for non-FLAC
 * lossless (`lossless === true` or ALAC), and classifies MP3 and M4A/AAC by
 * rounded kbps thresholds (`>= 320 / 256 / 192 / 128`, `< 128` gives `null`)
 * (`.tests/download/quality-profile.test.ts`; Decision by Lee (GitHub lklynet)
 * via Sol review, 2026-12-04).
 *
 * For every normalized profile and tier, `getQualityState` returns
 * `"below-floor"` when missing or disabled, `"preferred"` when enabled with
 * `rank <= cutoffRank`, and `"upgrade"` when enabled with `rank > cutoffRank`,
 * with `getPreferredQualityTiers` matching `"preferred"` in `order`.
 * `isQualityUpgrade` returns `false` for missing or disabled candidates,
 * requires `rank <= cutoffRank` when `currentTier` is `null` or unrecognized,
 * returns `true` when `currentTier` is a recognized disabled tier, and checks
 * strict rank improvement (`rank < currentRank`) for enabled `currentTier`
 * (`.tests/download/quality-profile.test.ts`; Decision by Lee (GitHub lklynet)
 * via Sol review, 2026-12-04).
 *
 * For every advertised candidate and profile, `isAdvertisedQualityEligible`
 * rejects never-tiered extensions, rejects disabled or non-upgrade known tiers,
 * rejects explicit `< 128 kbps` lossy candidates, admits unknown-bitrate lossy
 * candidates iff at least one enabled (and upgrade-eligible) tier exists in
 * that family, and admits candidates with no codec evidence
 * (`.tests/download/quality-profile.test.ts`; Decision by Lee (GitHub lklynet)
 * via Sol review, 2026-12-04).
 *
 * For every list of candidates and profile, `orderAdvertisedQualityCandidates`
 * keeps the exact eligible subset, orders monotonically by
 * `getAdvertisedQualityRank` (unknowns last at `Number.MAX_SAFE_INTEGER`), and
 * preserves original input order on ties
 * (`.tests/download/quality-profile.test.ts`).
 *
 * The models compute each rule directly from the 10-tier table without calling
 * production helpers. Limits: conflicting multi-codec filenames (e.g.
 * `.flac.mp3`) are outside this oracle's domain.
 */

import fc from "fast-check";
import { differs, oracleProperty, pass, violation, type Observation } from "@tanstack/oracles";
import {
  classifyAdvertisedQuality,
  classifyAudioQuality,
  createDefaultQualityProfile,
  getAdvertisedQualityRank,
  getPreferredQualityTiers,
  getQualityState,
  getQualityTier,
  isAdvertisedQualityEligible,
  isQualityUpgrade,
  normalizeIntervalDays,
  normalizeQualityProfile,
  orderAdvertisedQualityCandidates,
  splitGluedSourceCodec,
} from "../../backend/services/qualityProfileModel.ts";
import { qualityPresetOf } from "../../lib/qualityTiers.ts";

const ALL_TIERS = [
  "flac-hires",
  "flac-standard",
  "mp3-320",
  "m4a-320",
  "mp3-256",
  "m4a-256",
  "mp3-192",
  "m4a-192",
  "mp3-128",
  "m4a-128",
] as const;

const ALL_TIER_SET = new Set<string>(ALL_TIERS);

const SMALLER_ORDER = [
  "mp3-320",
  "m4a-320",
  "mp3-256",
  "m4a-256",
  "mp3-192",
  "m4a-192",
  "mp3-128",
  "m4a-128",
  "flac-hires",
  "flac-standard",
] as const;

function readError(observations: ReadonlyArray<Observation>): string | null {
  const entry = observations.find((o) => o.checkpoint === "error");
  return typeof entry?.value === "string" ? entry.value : null;
}

function readObs<T>(observations: ReadonlyArray<Observation>, checkpoint: string): T | undefined {
  return observations.find((o) => o.checkpoint === checkpoint)?.value as T | undefined;
}

// --- Pure reference model helpers (no production imports used) ---

function modelIntervalDays(value: unknown, fallback: number): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? Math.min(365, Math.max(1, Math.round(value))) : fallback;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.min(365, Math.max(1, Math.round(parsed))) : fallback;
  }
  return fallback;
}

function modelNormalizeProfile(
  raw: {
    order: ReadonlyArray<string> | null;
    enabled: ReadonlyArray<string> | null;
    cutoff: string | null;
    automaticUpgrades: boolean | null;
    intervalDays: string | number | boolean | null;
  },
  slskdPreferred: "flac" | "mp3" | null,
  slskdStrict: boolean,
) {
  const isMp3 = slskdPreferred === "mp3";
  const defaultOrder = isMp3 ? [...SMALLER_ORDER] : [...ALL_TIERS];
  const defaultEnabled = slskdStrict
    ? ALL_TIERS.filter((t) => t.startsWith(isMp3 ? "mp3-" : "flac-"))
    : [...ALL_TIERS];
  const defaultCutoff = isMp3 ? "mp3-320" : "flac-standard";

  const order: Array<string> = [];
  for (const id of raw.order ?? defaultOrder) {
    const trimmed = id.trim();
    if (ALL_TIER_SET.has(trimmed) && !order.includes(trimmed)) order.push(trimmed);
  }
  for (const id of ALL_TIERS) {
    if (!order.includes(id)) order.push(id);
  }

  const enabled: Array<string> = [];
  for (const id of raw.enabled ?? defaultEnabled) {
    const trimmed = id.trim();
    if (ALL_TIER_SET.has(trimmed) && !enabled.includes(trimmed)) enabled.push(trimmed);
  }
  if (enabled.length === 0) enabled.push(order[0]!);

  const requestedCutoff = (raw.cutoff || defaultCutoff).trim();
  const cutoff = enabled.includes(requestedCutoff)
    ? requestedCutoff
    : order.find((id) => enabled.includes(id))!;

  return {
    order,
    enabled,
    cutoff,
    automaticUpgrades: raw.automaticUpgrades === true,
    intervalDays: modelIntervalDays(raw.intervalDays, 2),
  };
}

function modelPresetOf(profile: {
  order: ReadonlyArray<string>;
  enabled: ReadonlyArray<string>;
  cutoff: string;
}): "lossless" | "smaller" | null {
  const same = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
    a.length === b.length && a.every((v, i) => v === b[i]);
  const enabledSet = new Set(profile.enabled);
  const allEnabled = ALL_TIERS.every((t) => enabledSet.has(t));
  if (!allEnabled) return null;
  if (profile.cutoff === "flac-standard" && same(profile.order, ALL_TIERS)) return "lossless";
  if (profile.cutoff === "mp3-320" && same(profile.order, SMALLER_ORDER)) return "smaller";
  return null;
}

// --- Law 1: Profile normalization & presets ---

type ProfileHistory = {
  order: ReadonlyArray<string> | null;
  enabled: ReadonlyArray<string> | null;
  cutoff: string | null;
  automaticUpgrades: boolean | null;
  intervalDays: string | number | boolean | null;
  slskdPreferred: "flac" | "mp3" | null;
  slskdStrict: boolean;
};

const tierOrBogusArb = fc.constantFrom(...ALL_TIERS, "bogus", "", "  mp3-320  ");

const profileHistoryArb: fc.Arbitrary<ProfileHistory> = fc.record({
  order: fc.oneof(fc.constant(null), fc.array(tierOrBogusArb, { minLength: 0, maxLength: 12 })),
  enabled: fc.oneof(fc.constant(null), fc.array(tierOrBogusArb, { minLength: 0, maxLength: 12 })),
  cutoff: fc.oneof(fc.constant(null), tierOrBogusArb),
  automaticUpgrades: fc.constantFrom(true, false, null),
  intervalDays: fc.oneof(
    fc.constantFrom(null, "", "  ", "abc", true, false, "7", " 14 "),
    fc.integer({ min: -10, max: 450 }),
  ),
  slskdPreferred: fc.constantFrom("flac" as const, "mp3" as const, null),
  slskdStrict: fc.boolean(),
});

oracleProperty({
  id: "quality-profile-normalization",
  owns: [
    "backend/services/qualityProfileModel.ts#normalizeQualityProfile",
    "backend/services/qualityProfileModel.ts#normalizeIntervalDays",
    "backend/services/qualityProfileModel.ts#createDefaultQualityProfile",
    "backend/services/qualityProfileModel.ts#getQualityTier",
    "lib/qualityTiers.ts#qualityPresetOf",
  ],
  law: {
    statement:
      "For every profile input, normalizeQualityProfile returns a permutation of all 10 known tier IDs in order, a non-empty deduplicated subset of known tiers in enabled, a cutoff inside enabled, an integer intervalDays in [1, 365] using fallback for null/empty/non-numeric values, is idempotent, and qualityPresetOf matches lossless or smaller iff order, enabled set, and cutoff match.",
    authority:
      ".tests/download/quality-profile.test.ts; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04",
    limits: "Object inputs and primitive intervalDays values.",
  },
  histories: {
    arbitrary: profileHistoryArb,
    runs: 100,
    fixedSeeds: [20261204],
    states: [
      "interval-null-fallback",
      "interval-empty-string-fallback",
      "interval-boolean-fallback",
      "preset-lossless",
      "preset-smaller",
      "strict-slskd-default",
    ],
    constructed: [
      {
        name: "null-and-empty-interval-fallback",
        enters: ["interval-null-fallback", "preset-lossless"],
        build: (): ProfileHistory => ({
          order: null,
          enabled: null,
          cutoff: null,
          automaticUpgrades: false,
          intervalDays: null,
          slskdPreferred: "flac",
          slskdStrict: false,
        }),
      },
      {
        name: "empty-string-interval-fallback",
        enters: ["interval-empty-string-fallback", "preset-smaller"],
        build: (): ProfileHistory => ({
          order: null,
          enabled: null,
          cutoff: null,
          automaticUpgrades: true,
          intervalDays: "  ",
          slskdPreferred: "mp3",
          slskdStrict: false,
        }),
      },
      {
        name: "boolean-interval-and-strict-slskd",
        enters: ["interval-boolean-fallback", "strict-slskd-default"],
        build: (): ProfileHistory => ({
          order: null,
          enabled: null,
          cutoff: null,
          automaticUpgrades: null,
          intervalDays: false,
          slskdPreferred: "mp3",
          slskdStrict: true,
        }),
      },
    ],
  },
  model: (history) => {
    const normalized = modelNormalizeProfile(history, history.slskdPreferred, history.slskdStrict);
    const defaultProfile = modelNormalizeProfile(
      { order: null, enabled: null, cutoff: null, automaticUpgrades: false, intervalDays: 2 },
      history.slskdPreferred,
      history.slskdStrict,
    );
    const preset = modelPresetOf(normalized);
    return {
      defaultProfile,
      normalized,
      twice: normalized,
      preset,
      intervalDirect: modelIntervalDays(history.intervalDays, 2),
      cutoffLookupExists: true,
      unknownTierLookup: null,
    };
  },
  reached: (history, _trace, expected) => {
    const states: Array<string> = [];
    if (history.intervalDays === null) states.push("interval-null-fallback");
    if (typeof history.intervalDays === "string" && history.intervalDays.trim() === "")
      states.push("interval-empty-string-fallback");
    if (typeof history.intervalDays === "boolean") states.push("interval-boolean-fallback");
    if (expected.preset === "lossless") states.push("preset-lossless");
    if (expected.preset === "smaller") states.push("preset-smaller");
    if (history.slskdStrict) states.push("strict-slskd-default");
    return states;
  },
  driver: (history, observe) => {
    try {
      const slskd = {
        ...(history.slskdPreferred !== null && { preferredFormat: history.slskdPreferred }),
        preferredFormatStrict: history.slskdStrict,
      };
      const raw = {
        ...(history.order !== null && { order: [...history.order] }),
        ...(history.enabled !== null && { enabled: [...history.enabled] }),
        ...(history.cutoff !== null && { cutoff: history.cutoff }),
        ...(history.automaticUpgrades !== null && {
          automaticUpgrades: history.automaticUpgrades,
        }),
        intervalDays: history.intervalDays,
      };
      const defaultProfile = createDefaultQualityProfile(slskd);
      const normalized = normalizeQualityProfile(raw, slskd);
      const twice = normalizeQualityProfile(normalized, slskd);
      observe("out", {
        defaultProfile,
        normalized,
        twice,
        preset: qualityPresetOf(normalized),
        intervalDirect: normalizeIntervalDays(history.intervalDays, 2),
        cutoffLookupExists: getQualityTier(normalized.cutoff) !== null,
        unknownTierLookup: getQualityTier("not-a-tier"),
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "normalization");
    return differs("out", "normalization", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "wrong-interval-rejected",
      law: "normalization",
      history: { constructed: "null-and-empty-interval-fallback" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out" && obs.value && typeof obs.value === "object"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), intervalDirect: 999 } }
            : obs,
        ),
    },
  ],
});

// --- Law 2: Measured audio classification ---

type AudioHistory = {
  family: "flac" | "mp3" | "m4a" | "alac" | "ogg";
  lossless: boolean | null;
  sampleRate: number | null | undefined;
  bitsPerSample: number | null | undefined;
  bitrate: number | null | undefined;
};

const audioHistoryArb: fc.Arbitrary<AudioHistory> = fc.record({
  family: fc.constantFrom(
    "flac" as const,
    "mp3" as const,
    "m4a" as const,
    "alac" as const,
    "ogg" as const,
  ),
  lossless: fc.constantFrom(true, false, null),
  sampleRate: fc.oneof(
    fc.constantFrom(null, undefined, 0, -44100, 44100, 48000, 48001, 96000),
    fc.integer({ min: 8000, max: 192000 }),
  ),
  bitsPerSample: fc.oneof(
    fc.constantFrom(null, undefined, 0, -16, 16, 17, 24),
    fc.integer({ min: 8, max: 32 }),
  ),
  bitrate: fc.oneof(
    fc.constantFrom(null, undefined, 0, 127499, 127500, 191500, 255500, 319500),
    fc.integer({ min: 32000, max: 1_500_000 }),
  ),
});

function audioInputFor(h: AudioHistory) {
  if (h.family === "flac") {
    return {
      filePath: "track.flac",
      parsed: {
        format: {
          container: "FLAC",
          codec: "FLAC",
          ...(h.lossless !== null && { lossless: h.lossless }),
          sampleRate: h.sampleRate,
          bitsPerSample: h.bitsPerSample,
          bitrate: h.bitrate,
        },
      },
    };
  }
  if (h.family === "mp3") {
    return {
      filePath: "track.mp3",
      parsed: {
        format: {
          container: "MPEG",
          codec: "MP3",
          lossless: false,
          sampleRate: h.sampleRate,
          bitsPerSample: h.bitsPerSample,
          bitrate: h.bitrate,
        },
      },
    };
  }
  if (h.family === "m4a") {
    return {
      filePath: "track.m4a",
      parsed: {
        format: {
          container: "MP4",
          codec: "AAC",
          lossless: false,
          sampleRate: h.sampleRate,
          bitsPerSample: h.bitsPerSample,
          bitrate: h.bitrate,
        },
      },
    };
  }
  if (h.family === "alac") {
    return {
      filePath: "track.m4a",
      parsed: {
        format: {
          container: "MP4",
          codec: "ALAC",
          lossless: true,
          sampleRate: h.sampleRate,
          bitsPerSample: h.bitsPerSample,
          bitrate: h.bitrate,
        },
      },
    };
  }
  return {
    filePath: "track.ogg",
    parsed: {
      format: {
        container: "OGG",
        codec: "Vorbis",
        lossless: false,
        sampleRate: h.sampleRate,
        bitsPerSample: h.bitsPerSample,
        bitrate: h.bitrate,
      },
    },
  };
}

function modelClassifyAudio(h: AudioHistory) {
  const format =
    h.family === "flac"
      ? h.lossless === false
        ? null
        : "flac"
      : h.family === "mp3" || h.family === "m4a"
        ? h.family
        : null;
  const sampleRate =
    typeof h.sampleRate === "number" && Number.isFinite(h.sampleRate) && h.sampleRate > 0
      ? Math.round(h.sampleRate)
      : null;
  const bitDepth =
    typeof h.bitsPerSample === "number" && Number.isFinite(h.bitsPerSample) && h.bitsPerSample > 0
      ? Math.round(h.bitsPerSample)
      : null;
  const bitrateKbps =
    typeof h.bitrate === "number" && Number.isFinite(h.bitrate) && h.bitrate > 0
      ? Math.round(h.bitrate / 1000)
      : null;

  let tier: string | null = null;
  if (format === "flac" && sampleRate !== null && bitDepth !== null) {
    tier = bitDepth > 16 || sampleRate > 48000 ? "flac-hires" : "flac-standard";
  } else if ((format === "mp3" || format === "m4a") && bitrateKbps !== null && bitrateKbps >= 128) {
    if (bitrateKbps >= 320) tier = `${format}-320`;
    else if (bitrateKbps >= 256) tier = `${format}-256`;
    else if (bitrateKbps >= 192) tier = `${format}-192`;
    else tier = `${format}-128`;
  }
  return { tier, format, bitrateKbps, sampleRate, bitDepth };
}

oracleProperty({
  id: "quality-audio-classification",
  owns: ["backend/services/qualityProfileModel.ts#classifyAudioQuality"],
  law: {
    statement:
      "For every parsed audio object and file path, FLAC requires positive finite sampleRate and bitDepth (>16 or >48000 -> flac-hires, else flac-standard, null when lossless === false or either metric is missing/null/<=0); non-FLAC lossless (ALAC) returns null; MP3 and M4A classify by rounded kbps thresholds (>=320/256/192/128, <128 -> null).",
    authority:
      ".tests/download/quality-profile.test.ts; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04",
    limits: "Consistent codec, container, and extension per family.",
  },
  histories: {
    arbitrary: audioHistoryArb,
    runs: 100,
    fixedSeeds: [20261204],
    states: [
      "flac-null-metrics",
      "flac-zero-metrics",
      "flac-hires",
      "flac-standard",
      "mp3-128-boundary-below",
      "mp3-128-boundary-at",
      "alac-rejected",
    ],
    constructed: [
      {
        name: "flac-null-headers",
        enters: ["flac-null-metrics"],
        build: (): AudioHistory => ({
          family: "flac",
          lossless: true,
          sampleRate: null,
          bitsPerSample: null,
          bitrate: 900000,
        }),
      },
      {
        name: "flac-zero-headers",
        enters: ["flac-zero-metrics"],
        build: (): AudioHistory => ({
          family: "flac",
          lossless: true,
          sampleRate: 0,
          bitsPerSample: 0,
          bitrate: 900000,
        }),
      },
      {
        name: "flac-hires-boundary",
        enters: ["flac-hires"],
        build: (): AudioHistory => ({
          family: "flac",
          lossless: true,
          sampleRate: 48001,
          bitsPerSample: 16,
          bitrate: 1200000,
        }),
      },
      {
        name: "flac-standard-boundary",
        enters: ["flac-standard"],
        build: (): AudioHistory => ({
          family: "flac",
          lossless: true,
          sampleRate: 48000,
          bitsPerSample: 16,
          bitrate: 900000,
        }),
      },
      {
        name: "mp3-just-below-128",
        enters: ["mp3-128-boundary-below"],
        build: (): AudioHistory => ({
          family: "mp3",
          lossless: false,
          sampleRate: 44100,
          bitsPerSample: null,
          bitrate: 127499,
        }),
      },
      {
        name: "mp3-rounds-to-128",
        enters: ["mp3-128-boundary-at"],
        build: (): AudioHistory => ({
          family: "mp3",
          lossless: false,
          sampleRate: 44100,
          bitsPerSample: null,
          bitrate: 127500,
        }),
      },
      {
        name: "alac-in-m4a",
        enters: ["alac-rejected"],
        build: (): AudioHistory => ({
          family: "alac",
          lossless: true,
          sampleRate: 44100,
          bitsPerSample: 16,
          bitrate: 900000,
        }),
      },
    ],
  },
  model: (history) => modelClassifyAudio(history),
  reached: (history, _trace, expected) => {
    const states: Array<string> = [];
    if (history.family === "flac" && history.sampleRate === null && history.bitsPerSample === null)
      states.push("flac-null-metrics");
    if (history.family === "flac" && history.sampleRate === 0 && history.bitsPerSample === 0)
      states.push("flac-zero-metrics");
    if (expected.tier === "flac-hires") states.push("flac-hires");
    if (expected.tier === "flac-standard") states.push("flac-standard");
    if (history.family === "mp3" && history.bitrate === 127499)
      states.push("mp3-128-boundary-below");
    if (history.family === "mp3" && history.bitrate === 127500) states.push("mp3-128-boundary-at");
    if (history.family === "alac") states.push("alac-rejected");
    return states;
  },
  driver: (history, observe) => {
    try {
      const { parsed, filePath } = audioInputFor(history);
      observe("out", classifyAudioQuality(parsed, filePath));
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "audio-classification");
    return differs("out", "audio-classification", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "wrong-flac-tier-rejected",
      law: "audio-classification",
      history: { constructed: "flac-hires-boundary" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out" && obs.value && typeof obs.value === "object"
            ? {
                ...obs,
                value: { ...(obs.value as Record<string, unknown>), tier: "flac-standard" },
              }
            : obs,
        ),
    },
  ],
});

// --- Law 3: Quality state & upgrade rules ---

type UpgradeHistory = {
  orderSeed: ReadonlyArray<string>;
  enabledSeed: ReadonlyArray<string>;
  cutoff: string;
  candidateTier: string | null;
  currentTier: string | null;
};

const upgradeHistoryArb: fc.Arbitrary<UpgradeHistory> = fc.record({
  orderSeed: fc.array(fc.constantFrom(...ALL_TIERS), { minLength: 1, maxLength: 10 }),
  enabledSeed: fc.array(fc.constantFrom(...ALL_TIERS), { minLength: 1, maxLength: 10 }),
  cutoff: fc.constantFrom(...ALL_TIERS),
  candidateTier: fc.constantFrom(...ALL_TIERS, null, "bogus"),
  currentTier: fc.constantFrom(...ALL_TIERS, null, "bogus"),
});

oracleProperty({
  id: "quality-state-and-upgrades",
  owns: [
    "backend/services/qualityProfileModel.ts#getQualityState",
    "backend/services/qualityProfileModel.ts#getPreferredQualityTiers",
    "backend/services/qualityProfileModel.ts#isQualityUpgrade",
  ],
  law: {
    statement:
      "For every normalized profile and tier, getQualityState returns below-floor/preferred/upgrade, getPreferredQualityTiers equals the preferred tiers in order, and isQualityUpgrade rejects disabled/missing candidates, requires rank <= cutoffRank for null or unrecognized currentTier, accepts any enabled tier when currentTier is a recognized disabled tier, and checks strict rank improvement for enabled currentTier.",
    authority:
      ".tests/download/quality-profile.test.ts; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04",
    limits: "Single normalized profile.",
  },
  histories: {
    arbitrary: upgradeHistoryArb,
    runs: 100,
    fixedSeeds: [20261204],
    states: [
      "unknown-current-tier-below-cutoff",
      "disabled-current-tier-replaced",
      "strict-rank-upgrade",
      "self-not-upgrade",
    ],
    constructed: [
      {
        name: "unknown-current-tier-requires-cutoff",
        enters: ["unknown-current-tier-below-cutoff"],
        build: (): UpgradeHistory => ({
          orderSeed: ["flac-hires", "flac-standard", "mp3-320", "mp3-128"],
          enabledSeed: ["flac-hires", "flac-standard", "mp3-320", "mp3-128"],
          cutoff: "flac-standard",
          candidateTier: "mp3-128",
          currentTier: "bogus",
        }),
      },
      {
        name: "disabled-known-tier-replaced-by-enabled",
        enters: ["disabled-current-tier-replaced"],
        build: (): UpgradeHistory => ({
          orderSeed: ["flac-standard", "mp3-320", "flac-hires", "mp3-128"],
          enabledSeed: ["flac-standard", "mp3-320", "mp3-128"],
          cutoff: "mp3-320",
          candidateTier: "mp3-128",
          currentTier: "flac-hires",
        }),
      },
      {
        name: "enabled-strict-upgrade",
        enters: ["strict-rank-upgrade"],
        build: (): UpgradeHistory => ({
          orderSeed: ["flac-standard", "mp3-320", "mp3-128"],
          enabledSeed: ["flac-standard", "mp3-320", "mp3-128"],
          cutoff: "flac-standard",
          candidateTier: "flac-standard",
          currentTier: "mp3-128",
        }),
      },
      {
        name: "same-tier-irreflexive",
        enters: ["self-not-upgrade"],
        build: (): UpgradeHistory => ({
          orderSeed: ["flac-standard", "mp3-320"],
          enabledSeed: ["flac-standard", "mp3-320"],
          cutoff: "flac-standard",
          candidateTier: "mp3-320",
          currentTier: "mp3-320",
        }),
      },
    ],
  },
  model: (history) => {
    const profile = modelNormalizeProfile(
      {
        order: history.orderSeed,
        enabled: history.enabledSeed,
        cutoff: history.cutoff,
        automaticUpgrades: false,
        intervalDays: 2,
      },
      "flac",
      false,
    );
    const enabledSet = new Set(profile.enabled);
    const cutoffRank = profile.order.indexOf(profile.cutoff);
    const preferredTiers = profile.order.slice(0, cutoffRank + 1).filter((t) => enabledSet.has(t));

    const cand = history.candidateTier ?? "";
    const state =
      !cand || !enabledSet.has(cand)
        ? "below-floor"
        : profile.order.indexOf(cand) <= cutoffRank
          ? "preferred"
          : "upgrade";

    let upgrade = false;
    if (cand && enabledSet.has(cand)) {
      const candRank = profile.order.indexOf(cand);
      const curr = history.currentTier ?? "";
      if (!curr || !ALL_TIER_SET.has(curr)) {
        upgrade = candRank <= cutoffRank;
      } else if (!enabledSet.has(curr)) {
        upgrade = true;
      } else {
        upgrade = candRank < profile.order.indexOf(curr);
      }
    }
    return { state, preferredTiers, upgrade };
  },
  reached: (history, _trace, expected) => {
    const states: Array<string> = [];
    if (history.currentTier === "bogus" && expected.state === "upgrade")
      states.push("unknown-current-tier-below-cutoff");
    if (
      history.currentTier !== null &&
      ALL_TIER_SET.has(history.currentTier) &&
      !history.enabledSeed.includes(history.currentTier) &&
      expected.upgrade
    ) {
      states.push("disabled-current-tier-replaced");
    }
    if (
      history.candidateTier !== null &&
      history.currentTier !== null &&
      history.candidateTier !== history.currentTier &&
      history.enabledSeed.includes(history.currentTier) &&
      expected.upgrade
    ) {
      states.push("strict-rank-upgrade");
    }
    if (
      history.candidateTier !== null &&
      history.candidateTier === history.currentTier &&
      !expected.upgrade
    ) {
      states.push("self-not-upgrade");
    }
    return states;
  },
  driver: (history, observe) => {
    try {
      const profile = normalizeQualityProfile({
        order: [...history.orderSeed],
        enabled: [...history.enabledSeed],
        cutoff: history.cutoff,
      });
      observe("out", {
        state: getQualityState({ tier: history.candidateTier }, profile),
        preferredTiers: getPreferredQualityTiers(profile),
        upgrade: isQualityUpgrade({ tier: history.candidateTier }, history.currentTier, profile),
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "state-and-upgrades");
    return differs("out", "state-and-upgrades", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "wrong-upgrade-rejected",
      law: "state-and-upgrades",
      history: { constructed: "same-tier-irreflexive" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out" && obs.value && typeof obs.value === "object"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), upgrade: true } }
            : obs,
        ),
    },
  ],
});

// --- Laws 4 & 5: Advertised eligibility, ranking & stable ordering ---

type CandidateId = "a" | "b" | "c" | "d" | "e" | "f";

type CandidateSpec = {
  id: CandidateId;
  fileName: string;
  bitrate: number | null;
  bitDepth: number | null;
  sampleRate: number | null;
};

type OrderingHistory = {
  orderSeed: ReadonlyArray<string>;
  enabledSeed: ReadonlyArray<string>;
  cutoff: string;
  currentTier: string | null;
  upgrade: boolean;
  candidates: ReadonlyArray<CandidateSpec>;
};

const CANDIDATE_POOL: ReadonlyArray<Omit<CandidateSpec, "id">> = [
  { fileName: "Album [FLAC] [24-96]/01.flac", bitrate: null, bitDepth: null, sampleRate: null },
  { fileName: "Album [FLAC] [24bit]/01.flac", bitrate: null, bitDepth: null, sampleRate: null },
  { fileName: "Album [FLAC] [96kHz]/01.flac", bitrate: null, bitDepth: null, sampleRate: null },
  { fileName: "Album [FLAC] [16-96]/01.flac", bitrate: null, bitDepth: null, sampleRate: null },
  { fileName: "Album [FLAC] [24-44.1]/01.flac", bitrate: null, bitDepth: null, sampleRate: null },
  { fileName: "Album [FLAC] [16-48]/01.flac", bitrate: null, bitDepth: null, sampleRate: null },
  { fileName: "Album [FLAC]/01.flac", bitrate: null, bitDepth: 16, sampleRate: 44100 },
  { fileName: "Album [FLAC]/02.flac", bitrate: null, bitDepth: 16, sampleRate: 96000 },
  { fileName: "Album [WEBFLAC]/01.flac", bitrate: null, bitDepth: 24, sampleRate: 44100 },
  { fileName: "Song 320kbps.mp3", bitrate: null, bitDepth: null, sampleRate: null },
  { fileName: "Song 192kbps.mp3", bitrate: null, bitDepth: null, sampleRate: null },
  { fileName: "Song 128kbps.mp3", bitrate: null, bitDepth: null, sampleRate: null },
  { fileName: "Song 96kbps.mp3", bitrate: null, bitDepth: null, sampleRate: null },
  { fileName: "Song 64kbps.aac", bitrate: null, bitDepth: null, sampleRate: null },
  { fileName: "Song.mp3", bitrate: 96, bitDepth: null, sampleRate: null },
  { fileName: "Song.mp3", bitrate: 256, bitDepth: null, sampleRate: null },
  { fileName: "Song.mp3", bitrate: null, bitDepth: null, sampleRate: null },
  { fileName: "Song.m4a", bitrate: null, bitDepth: null, sampleRate: null },
  { fileName: "Song.opus", bitrate: null, bitDepth: null, sampleRate: null },
  { fileName: "Song.wav", bitrate: null, bitDepth: null, sampleRate: null },
  { fileName: "Artist - Mystery Track", bitrate: null, bitDepth: null, sampleRate: null },
];

const candidateSpecArb: fc.Arbitrary<CandidateSpec> = fc
  .record({
    id: fc.constantFrom("a", "b", "c", "d", "e", "f"),
    pick: fc.constantFrom(...CANDIDATE_POOL),
  })
  .map(
    ({ id, pick }) => ({ id, ...pick }),
    (spec) => {
      if (!spec || typeof spec !== "object") throw new Error("Not a CandidateSpec");
      const s = spec as CandidateSpec;
      const matched = CANDIDATE_POOL.find(
        (c) =>
          c.fileName === s.fileName &&
          c.bitrate === s.bitrate &&
          c.bitDepth === s.bitDepth &&
          c.sampleRate === s.sampleRate,
      );
      if (!matched) throw new Error("Candidate not in pool");
      return { id: s.id, pick: matched };
    },
  );

const orderingHistoryArb: fc.Arbitrary<OrderingHistory> = fc.record({
  orderSeed: fc.array(fc.constantFrom(...ALL_TIERS), { minLength: 1, maxLength: 10 }),
  enabledSeed: fc.array(fc.constantFrom(...ALL_TIERS), { minLength: 1, maxLength: 10 }),
  cutoff: fc.constantFrom(...ALL_TIERS),
  currentTier: fc.constantFrom(...ALL_TIERS, null),
  upgrade: fc.boolean(),
  candidates: fc.array(candidateSpecArb, { minLength: 1, maxLength: 8 }),
});

function modelClassifyCandidate(c: CandidateSpec): {
  tier: string | null;
  family: "flac" | "mp3" | "m4a" | null;
  explicitLowBitrate: boolean;
  neverTiered: boolean;
} {
  if (/\.(?:opus|ogg|oga|wma|wav|aiff?|ape|mpc|ac3|dts|mka)\s*$/i.test(c.fileName.trim())) {
    return { tier: null, family: null, explicitLowBitrate: false, neverTiered: true };
  }
  const text = c.fileName
    .toLowerCase()
    .replace(/\b(web|cd|vinyl|sacd|bd|blu-?ray)(flac|alac|mp3|m4a|aac)\b/gi, "$1-$2");
  if (/\.flac\b|\bflac\b/.test(text)) {
    const hires =
      (c.bitDepth !== null && c.bitDepth > 16) ||
      (c.sampleRate !== null && c.sampleRate > 48000) ||
      /24-96|24bit|96khz|16-96|24-44\.1/.test(text);
    return {
      tier: hires ? "flac-hires" : "flac-standard",
      family: "flac",
      explicitLowBitrate: false,
      neverTiered: false,
    };
  }
  const family: "mp3" | "m4a" | null = /\.mp3\b|\bmp3\b/.test(text)
    ? "mp3"
    : /\.(?:m4a|aac)\b|\b(?:m4a|aac)\b/.test(text)
      ? "m4a"
      : null;
  if (!family) return { tier: null, family: null, explicitLowBitrate: false, neverTiered: false };
  const textMatch = /\b(\d{2,3})\s*k(?:bps|bits?(?:\/s)?|b(?:\/s)?)?\b/.exec(text);
  const parsedBitrate = textMatch?.[1]
    ? Number(textMatch[1])
    : c.bitrate !== null && c.bitrate > 0
      ? c.bitrate
      : null;
  if (parsedBitrate !== null && parsedBitrate < 128) {
    return { tier: null, family, explicitLowBitrate: true, neverTiered: false };
  }
  if (parsedBitrate === null) {
    return { tier: null, family, explicitLowBitrate: false, neverTiered: false };
  }
  const tier =
    parsedBitrate >= 320
      ? `${family}-320`
      : parsedBitrate >= 256
        ? `${family}-256`
        : parsedBitrate >= 192
          ? `${family}-192`
          : `${family}-128`;
  return { tier, family, explicitLowBitrate: false, neverTiered: false };
}

function modelIsUpgrade(
  tier: string,
  currentTier: string | null,
  profile: { order: ReadonlyArray<string>; enabled: ReadonlyArray<string>; cutoff: string },
) {
  if (!profile.enabled.includes(tier)) return false;
  const rank = profile.order.indexOf(tier);
  if (!currentTier || !ALL_TIER_SET.has(currentTier)) {
    return rank <= profile.order.indexOf(profile.cutoff);
  }
  if (!profile.enabled.includes(currentTier)) return true;
  return rank < profile.order.indexOf(currentTier);
}

oracleProperty({
  id: "quality-advertised-eligibility-and-order",
  owns: [
    "backend/services/qualityProfileModel.ts#classifyAdvertisedQuality",
    "backend/services/qualityProfileModel.ts#isAdvertisedQualityEligible",
    "backend/services/qualityProfileModel.ts#getAdvertisedQualityRank",
    "backend/services/qualityProfileModel.ts#orderAdvertisedQualityCandidates",
    "backend/services/qualityProfileModel.ts#splitGluedSourceCodec",
  ],
  law: {
    statement:
      "For every list of advertised candidates and profile, isAdvertisedQualityEligible rejects never-tiered extensions, disabled/non-upgrade known tiers, and explicit <128 kbps lossy candidates, admits unknown-bitrate lossy candidates iff an eligible tier exists in that family, and admits no-codec titles; orderAdvertisedQualityCandidates keeps the exact eligible subset, sorts monotonically by getAdvertisedQualityRank, and preserves input order on ties.",
    authority:
      ".tests/download/quality-profile.test.ts; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04",
    limits: "Unambiguous single-codec filenames.",
  },
  histories: {
    arbitrary: orderingHistoryArb,
    runs: 100,
    fixedSeeds: [20261204],
    states: [
      "low-bitrate-measured-rejected",
      "low-bitrate-tag-rejected",
      "never-tiered-rejected",
      "unknown-codec-admitted",
      "stable-tie-order",
    ],
    constructed: [
      {
        name: "low-bitrate-and-stable-ordering",
        enters: [
          "low-bitrate-measured-rejected",
          "low-bitrate-tag-rejected",
          "never-tiered-rejected",
          "unknown-codec-admitted",
          "stable-tie-order",
        ],
        build: (): OrderingHistory => ({
          orderSeed: ["flac-hires", "flac-standard", "mp3-320", "mp3-192", "mp3-128"],
          enabledSeed: ["flac-hires", "flac-standard", "mp3-320", "mp3-192", "mp3-128"],
          cutoff: "flac-standard",
          currentTier: null,
          upgrade: false,
          candidates: [
            { id: "a", ...CANDIDATE_POOL[14]! }, // Song.mp3 bitrate 96 -> rejected
            { id: "b", ...CANDIDATE_POOL[12]! }, // Song 96kbps.mp3 -> rejected
            { id: "c", ...CANDIDATE_POOL[18]! }, // Song.opus -> rejected
            { id: "d", ...CANDIDATE_POOL[10]! }, // Song 192kbps.mp3
            { id: "e", ...CANDIDATE_POOL[20]! }, // Artist - Mystery Track -> unknown admitted
            { id: "f", ...CANDIDATE_POOL[10]! }, // Song 192kbps.mp3 (tie with d)
          ],
        }),
      },
      {
        name: "flac-tag-boundaries-and-unknown-ties",
        enters: ["unknown-codec-admitted"],
        build: (): OrderingHistory => ({
          orderSeed: ["flac-hires", "flac-standard", "mp3-320"],
          enabledSeed: ["flac-hires", "flac-standard", "mp3-320"],
          cutoff: "flac-standard",
          currentTier: null,
          upgrade: false,
          candidates: [
            { id: "a", ...CANDIDATE_POOL[1]! }, // [24bit] -> hires
            { id: "b", ...CANDIDATE_POOL[2]! }, // [96kHz] -> hires
            { id: "c", ...CANDIDATE_POOL[3]! }, // [16-96] -> hires
            { id: "d", ...CANDIDATE_POOL[4]! }, // [24-44.1] -> hires
            { id: "e", ...CANDIDATE_POOL[5]! }, // [16-48] -> standard
            { id: "f", ...CANDIDATE_POOL[20]! }, // unknown
          ],
        }),
      },
    ],
  },
  model: (history) => {
    const profile = modelNormalizeProfile(
      {
        order: history.orderSeed,
        enabled: history.enabledSeed,
        cutoff: history.cutoff,
        automaticUpgrades: false,
        intervalDays: 2,
      },
      "flac",
      false,
    );
    const evaluated = history.candidates.map((c, index) => {
      const info = modelClassifyCandidate(c);
      let eligible = false;
      if (info.neverTiered || info.explicitLowBitrate) {
        eligible = false;
      } else if (info.tier !== null) {
        eligible =
          profile.enabled.includes(info.tier) &&
          (!history.upgrade || modelIsUpgrade(info.tier, history.currentTier, profile));
      } else if (info.family === null) {
        eligible = true;
      } else {
        eligible = profile.enabled.some(
          (id) =>
            id.startsWith(`${info.family}-`) &&
            (!history.upgrade || modelIsUpgrade(id, history.currentTier, profile)),
        );
      }
      const rank = info.tier === null ? Number.MAX_SAFE_INTEGER : profile.order.indexOf(info.tier);
      return { id: c.id, index, tier: info.tier, eligible, rank };
    });
    const orderedIds = evaluated
      .filter((e) => e.eligible)
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map((e) => e.id);
    return {
      tiers: evaluated.map((e) => e.tier),
      eligible: evaluated.map((e) => e.eligible),
      ranks: evaluated.map((e) => e.rank),
      orderedIds,
    };
  },
  reached: (history) => {
    const states: Array<string> = [];
    for (const c of history.candidates) {
      const info = modelClassifyCandidate(c);
      if (info.explicitLowBitrate && c.bitrate !== null && c.bitrate < 128)
        states.push("low-bitrate-measured-rejected");
      if (info.explicitLowBitrate && c.bitrate === null) states.push("low-bitrate-tag-rejected");
      if (info.neverTiered) states.push("never-tiered-rejected");
      if (!info.neverTiered && info.family === null) states.push("unknown-codec-admitted");
    }
    const tiers = history.candidates.map((c) => modelClassifyCandidate(c).tier).filter(Boolean);
    if (new Set(tiers).size < tiers.length) states.push("stable-tie-order");
    return states;
  },
  driver: (history, observe) => {
    try {
      const profile = normalizeQualityProfile({
        order: [...history.orderSeed],
        enabled: [...history.enabledSeed],
        cutoff: history.cutoff,
      });
      splitGluedSourceCodec("Album [WEBFLAC]/01.flac");
      const tiers = history.candidates.map((c) =>
        classifyAdvertisedQuality(c.fileName, c.bitrate, {
          bitDepth: c.bitDepth,
          sampleRate: c.sampleRate,
        }),
      );
      const eligible = history.candidates.map((c) =>
        isAdvertisedQualityEligible(c.fileName, c.bitrate, {
          profile,
          currentTier: history.currentTier,
          upgrade: history.upgrade,
          advertised: { bitDepth: c.bitDepth, sampleRate: c.sampleRate },
        }),
      );
      const ranks = history.candidates.map((c) =>
        getAdvertisedQualityRank(c.fileName, c.bitrate, {
          profile,
          advertised: { bitDepth: c.bitDepth, sampleRate: c.sampleRate },
        }),
      );
      const orderedIds = orderAdvertisedQualityCandidates([...history.candidates], {
        profile,
        currentTier: history.currentTier,
        upgrade: history.upgrade,
        readName: (c) => c.fileName,
        readBitrate: (c) => c.bitrate,
        readAdvertised: (c) => ({ bitDepth: c.bitDepth, sampleRate: c.sampleRate }),
      }).map((c) => c.id);
      observe("out", { tiers, eligible, ranks, orderedIds });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, expected) => {
    const err = readError(observations);
    if (err !== null)
      return violation("error", `unexpected throw: ${err}`, "advertised-eligibility");
    return differs("out", "advertised-eligibility", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "wrong-order-rejected",
      law: "advertised-eligibility",
      history: { constructed: "low-bitrate-and-stable-ordering" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out" && obs.value && typeof obs.value === "object"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), orderedIds: [] } }
            : obs,
        ),
    },
  ],
});
