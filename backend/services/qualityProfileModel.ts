import path from "path";
import type { IFormat } from "music-metadata";
import type { StoredIntegrations } from "../db/helpers/settings.ts";
import { QUALITY_PRESETS, QUALITY_TIERS } from "../../lib/qualityTiers.ts";

type SlskdSettings = StoredIntegrations["slskd"];
type ParsedAudio =
  | {
      format?: {
        [K in "container" | "codec" | "lossless" | "sampleRate" | "bitsPerSample" | "bitrate"]?:
          | IFormat[K]
          | null;
      };
    }
  | null
  | undefined;
type ProfileInput = {
  order?: unknown;
  enabled?: unknown;
  cutoff?: unknown;
  automaticUpgrades?: unknown;
  intervalDays?: unknown;
};

const TIER_BY_ID = new Map(QUALITY_TIERS.map((tier) => [tier.id, tier]));

export function createDefaultQualityProfile(slskd: SlskdSettings = {}) {
  const preferred =
    String(slskd.preferredFormat || "flac").toLowerCase() === "mp3" ? "mp3" : "flac";
  const preset = QUALITY_PRESETS[preferred === "mp3" ? "smaller" : "lossless"];
  return {
    order: preset.order,
    enabled:
      slskd.preferredFormatStrict === true
        ? QUALITY_TIERS.filter((tier) => tier.family === preferred).map((tier) => tier.id)
        : preset.enabled,
    cutoff: preset.cutoff,
    automaticUpgrades: false,
    intervalDays: 2,
  };
}

function parseNumericInput(value: unknown) {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return Number.NaN;
}

export function normalizeIntervalDays(value: unknown, fallback: number): number {
  const parsed = parseNumericInput(value);
  return Number.isFinite(parsed) ? Math.min(365, Math.max(1, Math.round(parsed))) : fallback;
}

function collectValidTierIds(source: unknown, fallback: string[]) {
  const result: string[] = [];
  for (const id of Array.isArray(source) ? source : fallback) {
    const safeId = String(id || "").trim();
    if (TIER_BY_ID.has(safeId) && !result.includes(safeId)) result.push(safeId);
  }
  return result;
}

export function normalizeQualityProfile(value: unknown, slskd: SlskdSettings = {}) {
  const fallback = createDefaultQualityProfile(slskd);
  const raw: ProfileInput =
    value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const order = collectValidTierIds(raw.order, fallback.order);
  for (const tier of QUALITY_TIERS) {
    if (!order.includes(tier.id)) order.push(tier.id);
  }
  const enabled = collectValidTierIds(raw.enabled, fallback.enabled);
  const [firstTier] = order;
  if (enabled.length === 0 && firstTier) enabled.push(firstTier);
  const requestedCutoff = String(raw.cutoff || fallback.cutoff).trim();
  const cutoff = enabled.includes(requestedCutoff)
    ? requestedCutoff
    : (order.find((id) => enabled.includes(id)) ?? fallback.cutoff);
  return {
    order,
    enabled,
    cutoff,
    automaticUpgrades: raw.automaticUpgrades === true,
    intervalDays: normalizeIntervalDays(raw.intervalDays, 2),
  };
}

function isMp3Audio(ext: string, container: string, codec: string) {
  return (
    ext === ".mp3" ||
    (container.includes("mpeg") && !container.includes("4")) ||
    codec.includes("mp3")
  );
}

function isM4aAudio(ext: string, container: string, codec: string) {
  return (
    ext === ".m4a" ||
    ext === ".aac" ||
    container.includes("mp4") ||
    container.includes("m4a") ||
    codec.includes("aac")
  );
}

const isFlacAudio = (ext: string, container: string, codec: string) =>
  ext === ".flac" || container.includes("flac") || codec.includes("flac");

const lowerString = (value: string | null | undefined) => String(value || "").toLowerCase();

function readAudioFamily(parsed: ParsedAudio, filePath: string) {
  const format = parsed?.format;
  const ext = path.extname(lowerString(filePath));
  const container = lowerString(format?.container);
  const codec = lowerString(format?.codec);
  if (isFlacAudio(ext, container, codec)) {
    return format?.lossless === false ? null : "flac";
  }
  if (format?.lossless === true || codec.includes("alac")) return null;
  if (isMp3Audio(ext, container, codec)) return "mp3";
  if (isM4aAudio(ext, container, codec)) return "m4a";
  return null;
}

function classifyLossyTier(family: "mp3" | "m4a", bitrateKbps: number | null) {
  if (bitrateKbps === null || !Number.isFinite(bitrateKbps) || bitrateKbps < 128) return null;
  if (bitrateKbps >= 320) return `${family}-320`;
  if (bitrateKbps >= 256) return `${family}-256`;
  if (bitrateKbps >= 192) return `${family}-192`;
  return `${family}-128`;
}

function classifyQualityTier(
  family: ReturnType<typeof readAudioFamily>,
  sampleRate: number | null,
  bitDepth: number | null,
  bitrateKbps: number | null,
) {
  if (family === "flac" && sampleRate !== null && bitDepth !== null) {
    return bitDepth > 16 || sampleRate > 48000 ? "flac-hires" : "flac-standard";
  }
  if (family === "mp3" || family === "m4a") {
    return classifyLossyTier(family, bitrateKbps);
  }
  return null;
}

export function classifyAudioQuality(parsed: ParsedAudio, filePath: string) {
  const family = readAudioFamily(parsed, filePath);
  const sampleRate = positiveNumber(parsed?.format?.sampleRate);
  const bitDepth = positiveNumber(parsed?.format?.bitsPerSample);
  const bitrate = positiveNumber(parsed?.format?.bitrate);
  const bitrateKbps = bitrate !== null ? Math.round(bitrate / 1000) : null;
  return {
    tier: classifyQualityTier(family, sampleRate, bitDepth, bitrateKbps),
    format: family,
    bitrateKbps,
    sampleRate: sampleRate !== null ? Math.round(sampleRate) : null,
    bitDepth: bitDepth !== null ? Math.round(bitDepth) : null,
  };
}

export type QualityState = "below-floor" | "upgrade" | "preferred" | "external";

export function getPreferredQualityTiers(profile: unknown): string[] {
  const normalized = normalizeQualityProfile(profile);
  const enabled = new Set(normalized.enabled);
  const cutoffRank = normalized.order.indexOf(normalized.cutoff);
  if (cutoffRank < 0) return [];
  return normalized.order.slice(0, cutoffRank + 1).filter((tier) => enabled.has(tier));
}

export function getQualityState(
  classification: { tier?: string | null } | null | undefined,
  profile: unknown,
): Exclude<QualityState, "external"> {
  const normalized = normalizeQualityProfile(profile);
  const tier = String(classification?.tier || "");
  const enabled = new Set(normalized.enabled);
  if (!tier || !enabled.has(tier)) return "below-floor";
  const rank = normalized.order.indexOf(tier);
  const cutoffRank = normalized.order.indexOf(normalized.cutoff);
  return rank <= cutoffRank ? "preferred" : "upgrade";
}

export function isQualityUpgrade(
  candidate: { tier?: string | null } | null | undefined,
  currentTier: string | null | undefined,
  profile: unknown,
) {
  const normalized = normalizeQualityProfile(profile);
  const enabled = new Set(normalized.enabled);
  const candidateTier = String(candidate?.tier || "");
  if (!candidateTier || !enabled.has(candidateTier)) return false;
  const rank = normalized.order.indexOf(candidateTier);
  if (!currentTier || !TIER_BY_ID.has(currentTier)) {
    return rank <= normalized.order.indexOf(normalized.cutoff);
  }
  if (!enabled.has(currentTier)) return true;
  return rank < normalized.order.indexOf(currentTier);
}

export function getQualityTier(id: unknown) {
  return TIER_BY_ID.get(String(id || "")) || null;
}

const GLUED_SOURCE_CODEC = /\b(web|cd|vinyl|sacd|bd|blu-?ray)(flac|alac|mp3|m4a|aac)\b/gi;

export function splitGluedSourceCodec(text: string) {
  return String(text || "").replace(GLUED_SOURCE_CODEC, "$1-$2");
}

function advertisedLossyFamily(text: string) {
  const normalized = splitGluedSourceCodec(String(text || "").toLowerCase());
  if (/\.mp3\b|\bmp3\b/.test(normalized)) return "mp3";
  if (/\.(?:m4a|aac)\b|\b(?:m4a|aac)\b/.test(normalized)) return "m4a";
  return null;
}

export type AdvertisedAudio = {
  bitDepth?: unknown;
  sampleRate?: unknown;
};

function positiveNumber(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

const BRACKETED_FLAC_QUALITY =
  /[[(]\s*(16|24|32)\s*(?:bit|b)?\s*[-/]\s*(44\.1|48|88\.2|96|176\.4|192|352\.8|384)\s*(?:k?hz)?\s*[\])]/;

function advertisedBitDepth(text: string) {
  const tagged = /\b(16|24|32)(?:-?\s*bit\b|b\b)/.exec(text);
  if (tagged?.[1]) return Number(tagged[1]);
  const paired = BRACKETED_FLAC_QUALITY.exec(text);
  return paired?.[1] ? Number(paired[1]) : null;
}

function advertisedSampleRate(text: string) {
  const tagged = /\b(44\.1|48|88\.2|96|176\.4|192|352\.8|384)\s*k?hz\b/.exec(text);
  if (tagged?.[1]) return Math.round(Number(tagged[1]) * 1000);
  const paired = BRACKETED_FLAC_QUALITY.exec(text);
  return paired?.[2] ? Math.round(Number(paired[2]) * 1000) : null;
}

function advertisedFlacTier(text: string, advertised: AdvertisedAudio | null) {
  const bitDepth = positiveNumber(advertised?.bitDepth) ?? advertisedBitDepth(text);
  const sampleRate = positiveNumber(advertised?.sampleRate) ?? advertisedSampleRate(text);
  return (bitDepth !== null && bitDepth > 16) || (sampleRate !== null && sampleRate > 48000)
    ? "flac-hires"
    : "flac-standard";
}

function advertisedLossyBitrate(text: string, bitrate: unknown): number | null {
  const textBitrate =
    /\b(\d{2,3})\s*k(?:bps|bits?(?:\/s)?|b(?:\/s)?)?\b|\b(?:mp3|aac|m4a)[\s._-]*(\d{2,3})\b/.exec(
      text,
    );
  const tagged = positiveNumber(textBitrate?.[1] ?? textBitrate?.[2]);
  return tagged ?? positiveNumber(bitrate);
}

export function classifyAdvertisedQuality(
  fileName: unknown,
  bitrate: unknown = null,
  advertised: AdvertisedAudio | null = null,
) {
  const text = splitGluedSourceCodec(String(fileName || "").toLowerCase());
  if (/\.flac\b|\bflac\b/.test(text)) return advertisedFlacTier(text, advertised);
  const family = advertisedLossyFamily(text);
  if (!family) return null;
  const value = advertisedLossyBitrate(text, bitrate);
  if (value === null) return null;
  if (value >= 320) return `${family}-320`;
  if (value >= 256) return `${family}-256`;
  if (value >= 192) return `${family}-192`;
  if (value >= 128) return `${family}-128`;
  return null;
}

const NEVER_TIERED_ADVERTISED_EXTENSION =
  /\.(?:opus|ogg|oga|wma|wav|aiff?|ape|mpc|ac3|dts|mka)\s*$/i;

function isUnclassifiedAdvertisedEligible(
  fileName: unknown,
  bitrate: unknown,
  normalized: ReturnType<typeof normalizeQualityProfile>,
  currentTier: string | null,
  upgrade: boolean,
) {
  const name = String(fileName || "").trim();
  if (NEVER_TIERED_ADVERTISED_EXTENSION.test(name)) return false;
  const text = splitGluedSourceCodec(name.toLowerCase());
  const family = advertisedLossyFamily(text);
  if (family && advertisedLossyBitrate(text, bitrate) !== null) return false;
  // A codec the title names but no bitrate it gives is still out when the
  // profile enables none of that codec's tiers.
  return (
    !family ||
    normalized.enabled.some(
      (id) =>
        id.startsWith(`${family}-`) &&
        (!upgrade || isQualityUpgrade({ tier: id }, currentTier, normalized)),
    )
  );
}

export function isAdvertisedQualityEligible(
  fileName: unknown,
  bitrate: unknown,
  options: {
    profile?: unknown;
    currentTier?: string | null;
    upgrade?: boolean;
    advertised?: AdvertisedAudio | null;
  } = {},
) {
  const currentTier = options.currentTier ?? null;
  const upgrade = options.upgrade ?? false;
  const normalized = normalizeQualityProfile(options.profile);
  const tier = classifyAdvertisedQuality(fileName, bitrate, options.advertised ?? null);
  if (!tier) {
    return isUnclassifiedAdvertisedEligible(fileName, bitrate, normalized, currentTier, upgrade);
  }
  return (
    normalized.enabled.includes(tier) &&
    (!upgrade || isQualityUpgrade({ tier }, currentTier, normalized))
  );
}

export function getAdvertisedQualityRank(
  fileName: unknown,
  bitrate: unknown,
  {
    profile,
    advertised = null,
  }: {
    profile?: unknown;
    advertised?: AdvertisedAudio | null;
  } = {},
) {
  const normalized = normalizeQualityProfile(profile);
  const tier = classifyAdvertisedQuality(fileName, bitrate, advertised);
  const index = tier === null ? -1 : normalized.order.indexOf(tier);
  return index === -1 ? Number.MAX_SAFE_INTEGER : index;
}

export function orderAdvertisedQualityCandidates<T>(
  entries: T[],
  {
    profile,
    currentTier = null,
    upgrade = false,
    readName,
    readBitrate,
    readAdvertised,
  }: {
    profile?: unknown;
    currentTier?: string | null;
    upgrade?: boolean;
    readName?: (entry: T) => string | null | undefined;
    readBitrate?: (entry: T) => unknown;
    readAdvertised?: (entry: T) => AdvertisedAudio | null | undefined;
  } = {},
) {
  const normalized = normalizeQualityProfile(profile);
  return (Array.isArray(entries) ? entries : [])
    .map((entry, index) => {
      const name = readName?.(entry);
      return {
        entry,
        index,
        name,
        tier: classifyAdvertisedQuality(name, readBitrate?.(entry), readAdvertised?.(entry)),
      };
    })
    .filter(({ entry, name }) => {
      const advertised = readAdvertised?.(entry) ?? null;
      return isAdvertisedQualityEligible(name, readBitrate?.(entry), {
        profile: normalized,
        currentTier,
        upgrade,
        advertised,
      });
    })
    .sort((left, right) => {
      if (!left.tier && !right.tier) return left.index - right.index;
      if (!left.tier) return 1;
      if (!right.tier) return -1;
      const rank = normalized.order.indexOf(left.tier) - normalized.order.indexOf(right.tier);
      return rank || left.index - right.index;
    })
    .map(({ entry }) => entry);
}
