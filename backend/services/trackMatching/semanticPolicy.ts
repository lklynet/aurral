import { getPathParts } from "./candidateNormalizer.ts";
import { foldDiacritics, hasNonAscii } from "../providers/metadataRanking.ts";
import { coreAlbumTitle, discFolderNumber, isReleaseNoiseWord } from "./titleText.ts";

// Aurral-owned semantic variant policy.
//
// Variant contradictions are non-overridable: positive title evidence must
// never outweigh them.
//
// Variant detection is intentionally conservative: it only fires on explicit
// descriptors, never on words that commonly appear inside real titles
// (e.g. "Live and Let Die", "Demon Days").

const MIX_VARIANT_PATTERNS = [
  { value: "radio_edit", pattern: /\bradio\s+edit\b/ },
  { value: "single_edit", pattern: /\bsingle\s+edit\b/ },
  {
    value: "extended",
    pattern: /\b(?:extended(?:\s+mix)?|full\s+length|long(?:\s+version)?|extended\s+version)\b/,
  },
  { value: "club_mix", pattern: /\b(?:club\s+mix|club\s+edit)\b/ },
  {
    value: "remix",
    pattern:
      /\b(?:remix|rework(?:ed)?|bootleg|vip\s?(?:mix|edit)|mash\s?-?\s?up|workout\s+mix|mix\s?(?:2024|20\d\d))\b/,
  },
  {
    value: "alternate_mix",
    pattern: /\b(?:alternat(?:e|ive)\s+(?:mix(?:es)?|versions?|takes?)|stereo\s+mix(?:es)?)\b/,
  },
];

const VARIANT_PATTERNS = [
  {
    value: "live",
    pattern:
      /\(\s*live\b[^)]*\)|\[\s*live\b[^\]]*\]|\b(?:live at|live from|live version|live recording|live session)\b|(?:\s-|\s–)\s*live\b/i,
  },
  { value: "concert", pattern: /\b(?:concert|in\s+concert)\b/i },
  { value: "acoustic", pattern: /\b(?:acoustic(?:\s+version)?|unplugged)\b/i },
  { value: "instrumental", pattern: /\binstrumental\b/i },
  { value: "karaoke", pattern: /\bkaraoke(?:\s+version)?\b/i },
  { value: "demo", pattern: /\bdemo(?:\s+version|s)?\b|\bouttake/i },
  {
    value: "cover",
    pattern: /\b(?:cover|covered\s+by|tribute(?:\s+(?:band|album))?|rerecorded|re-recorded)\b/i,
  },
  { value: "sped_up", pattern: /\bsped\s*up\b/i },
  { value: "slowed", pattern: /\bslowed(?:\s*(?:\+|and|&|n)\s*reverb)?\b|\breverb\s*slowed\b/i },
  { value: "nightcore", pattern: /\bnightcore\b/i },
  { value: "eight_d", pattern: /\b8d\s*audio\b/i },
  { value: "remaster", pattern: /\b(?:re-?master(?:ed)?|20\d\d\s*re-?master)\b/i },
  { value: "rehearsal", pattern: /\brehearsal\b/i },
] as const;

type VariantFlag = (typeof VARIANT_PATTERNS)[number]["value"] | "remix";
type VariantFlags = Record<Exclude<VariantFlag, "concert" | "rehearsal">, boolean> &
  Partial<Record<"concert" | "rehearsal", boolean>>;

const NOISE_PATTERNS = [
  { value: "reaction", pattern: /\breaction\b/i },
  { value: "tutorial", pattern: /\b(?:tutorial|lesson|how\s+to\s+play)\b/i },
  { value: "full_album", pattern: /\bfull\s+album\b/i },
  { value: "discography", pattern: /\bdiscography\b/i },
  { value: "fan_made", pattern: /\bfan.?made\b/i },
  { value: "loop", pattern: /\b(?:10\s*hour|10hr|hours?\s+long|1\s*hour\s+version)\b/i },
];

// "Dub Mix" or "Larry Levan Mix" is another mix of the song, while
// "Original Mix" and "Album Mix" are the song itself.
const ORIGINAL_MIX_WORDS = new Set(["original", "album", "main", "mono", "stereo"]);

function isNamedMix(group: string) {
  const words = group.split(" ");
  return (
    words.length > 1 &&
    words.at(-1) === "mix" &&
    words.slice(0, -1).some((word) => !ORIGINAL_MIX_WORDS.has(word))
  );
}

function readMix(groups: string[], versionGroups: string[]) {
  for (const { value, pattern } of MIX_VARIANT_PATTERNS) {
    const group = groups.find((entry) => pattern.test(entry));
    if (group) return { value, group };
  }
  const group = versionGroups.find(isNamedMix);
  return group ? { value: "remix", group } : null;
}

const MIX_CREDIT_FILLER = new Set([
  "mix",
  "remix",
  "rework",
  "reworked",
  "bootleg",
  "mashup",
  "vip",
  "edit",
  "by",
  "and",
  "x",
  "vs",
  "s",
]);

// Who made a remix, so "Avalon Remix" and "Laughing Buddha Remix" are two
// remixes. A title read with its file name or video title can carry stray
// words, so credits that share a word name the same remixer.
function mixCredit(group: string) {
  const words = foldDiacritics(group)
    .split(" ")
    .filter((word) => word && !MIX_CREDIT_FILLER.has(word));
  return words.length ? words : null;
}

export function sameMixCredit(left: string[] | null, right: string[] | null) {
  return !left || !right || left.some((word) => right.includes(word));
}

function normalizeVariantText(value: string | null | undefined) {
  const str = String(value || "");
  if (!str) return "";
  if (!hasNonAscii(str)) {
    return str
      .toLowerCase()
      .replace(/&/g, " and ")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }
  return str
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function readMonoStereo(text: string): "mono" | "stereo" | null {
  if (/\bmono\b/.test(text)) return "mono";
  if (/\bstereo\b/.test(text)) return "stereo";
  return null;
}

function readContentRating(text: string): "clean" | "explicit" | null {
  if (/\b(?:clean|edited|censored)\b/.test(text)) return "clean";
  if (/\bexplicit\b/.test(text)) return "explicit";
  return null;
}

const ANY_EXTRACT_VARIANT_HINT =
  /live|concert|acoustic|unplugged|instrumental|karaoke|demo|outtake|cover|tribute|re-?recorded|sped|slowed|reverb|nightcore|8d|master|rehearsal|edit|extended|full|long|mix|rework|bootleg|vip|mash|alternat|mono|stereo|clean|censored|explicit/i;

function createEmptyVariantFlags(): VariantFlags {
  return {
    live: false,
    acoustic: false,
    instrumental: false,
    karaoke: false,
    demo: false,
    cover: false,
    sped_up: false,
    slowed: false,
    nightcore: false,
    eight_d: false,
    remaster: false,
    remix: false,
  };
}

function applyVariantPatterns(variants: VariantFlags, rawText: string, text: string) {
  for (const { value: name, pattern } of VARIANT_PATTERNS) {
    if (pattern.test(rawText) || pattern.test(text)) variants[name] = true;
  }
}

export function extractVariants(value: string | null | undefined) {
  const rawText = String(value || "");
  const variants = createEmptyVariantFlags();
  if (!rawText || !ANY_EXTRACT_VARIANT_HINT.test(rawText)) {
    return {
      ...variants,
      mixVariant: null,
      mixCredit: null,
      monoStereo: null,
      contentRating: null,
    };
  }
  const text = normalizeVariantText(rawText);
  applyVariantPatterns(variants, rawText, text);
  // "(Original Mix) [2013]" is not a "Mix 2013". The first group is the
  // song's own name, so only the groups after it can end in a version.
  const groups = rawText.split(/[()[\]{}]|\s[-–—]+\s/u).map(normalizeVariantText);
  const versionGroups = groups.slice(1);
  if (versionGroups.some((group) => /(?:^| )live$/u.test(group))) variants.live = true;
  const mix = readMix(groups, versionGroups);
  if (mix?.value === "remix") variants.remix = true;
  return {
    ...variants,
    mixVariant: mix?.value ?? null,
    mixCredit: mix?.value === "remix" ? mixCredit(mix.group) : null,
    monoStereo: readMonoStereo(text),
    contentRating: readContentRating(text),
  };
}

export function detectNoise(value: string | null | undefined) {
  const text = normalizeVariantText(value);
  if (!text) return [];
  return NOISE_PATTERNS.filter((entry) => entry.pattern.test(text)).map((entry) => entry.value);
}

// Variants where ANY difference between the requested and offered version is
// a hard contradiction (mirrors the Soulseek matcher's hardMismatch set, so
// the shared layer never loosens existing behavior).
const CONTRADICTION_VARIANTS: readonly VariantFlag[] = [
  "live",
  "concert",
  "acoustic",
  "demo",
  "instrumental",
  "karaoke",
  "cover",
  "sped_up",
  "slowed",
  "nightcore",
  "eight_d",
];

// At its place on a release a file is that release's mix, whatever its
// title calls it, so only a request's candidates are held to these.
export const RELEASE_MIX_VARIANTS = new Set(["alternate_mix", "mono", "stereo"]);

type VariantProfile = ReturnType<typeof extractVariants>;

function scoreMixVariantDelta(
  expected: VariantProfile,
  actual: VariantProfile,
  allowed: Set<string> | null,
  contradictions: string[],
) {
  if (expected.mixVariant && actual.mixVariant) {
    if (
      expected.mixVariant === actual.mixVariant &&
      sameMixCredit(expected.mixCredit, actual.mixCredit)
    ) {
      return 10;
    }
    contradictions.push(actual.mixVariant);
    return -90;
  }
  // A remix album's tracks are remixes, and a stereo mix album's are
  // stereo mixes.
  if (actual.mixVariant && allowed?.has(actual.mixVariant)) return 0;
  if (actual.mixVariant) {
    contradictions.push(actual.mixVariant);
    return -90;
  }
  return expected.mixVariant ? -20 : 0;
}

function scoreMonoStereoDelta(
  expected: VariantProfile,
  actual: VariantProfile,
  contradictions: string[],
) {
  // Album titles rarely say which mix they are, so an unrequested "Mono"
  // is soft: the 1960s catalogs label their own album tracks so.
  if (expected.monoStereo && actual.monoStereo) {
    if (expected.monoStereo === actual.monoStereo) return 6;
    contradictions.push(actual.monoStereo);
    return -80;
  }
  return expected.monoStereo || actual.monoStereo ? -6 : 0;
}

function scoreContentRatingDelta(
  expected: VariantProfile,
  actual: VariantProfile,
  contradictions: string[],
) {
  // A requested rating contradicts a differently rated candidate. An
  // unqualified request is the release version: an "explicit" label is soft
  // evidence, but a clean or edited copy is censored audio.
  if (expected.contentRating && actual.contentRating) {
    if (expected.contentRating === actual.contentRating) return 4;
    contradictions.push(`content-rating-${actual.contentRating}`);
    return -80;
  }
  if (expected.contentRating && !actual.contentRating) return -10;
  if (actual.contentRating === "clean") {
    contradictions.push("content-rating-clean");
    return -80;
  }
  return actual.contentRating ? -6 : 0;
}

// `allowed` names versions the request's artist or album carries, such as a
// live album: an offered title may say so without the requested title saying
// it too.
export function compareVariantProfiles(
  expected: VariantProfile,
  actual: VariantProfile,
  allowed: Set<string> | null = null,
) {
  const contradictions: string[] = [];
  let score = 0;

  for (const name of CONTRADICTION_VARIANTS) {
    if (expected[name] && actual[name]) {
      score += 12;
    } else if (actual[name] && allowed?.has(name)) {
      continue;
    } else if (Boolean(expected[name]) !== Boolean(actual[name])) {
      contradictions.push(name);
      score -= 80;
    }
  }

  score += scoreMixVariantDelta(expected, actual, allowed, contradictions);
  score += scoreMonoStereoDelta(expected, actual, contradictions);
  score += scoreContentRatingDelta(expected, actual, contradictions);

  return { score, contradictions };
}

const MERGEABLE_VARIANT_KEYS: (keyof VariantProfile)[] = [
  ...CONTRADICTION_VARIANTS,
  "remaster",
  "mixVariant",
  "mixCredit",
  "monoStereo",
  "contentRating",
];

function setVariant<Key extends keyof VariantProfile>(
  profile: VariantProfile,
  key: Key,
  value: VariantProfile[Key],
) {
  profile[key] = value;
}

function mergeVariantProfiles(primary: VariantProfile, secondary: Partial<VariantProfile> | null) {
  if (!secondary) return primary;
  const merged = { ...primary };
  for (const key of MERGEABLE_VARIANT_KEYS) {
    if (secondary[key]) setVariant(merged, key, secondary[key]);
  }
  return merged;
}

export type NameList = string | (string | null | undefined)[] | null | undefined;

export type ReleaseTrack = { title?: string | null; discNumber?: number | null };

type VariantRequest = {
  trackName?: string | null;
  title?: NameList;
  albumName?: NameList;
  album?: NameList;
  artistName?: NameList;
  artist?: NameList;
  artists?: NameList;
  artistAliases?: NameList;
  secondaryTypes?: NameList;
  releaseTracks?: ReleaseTrack[] | null;
  variants?: Partial<VariantProfile> | null;
};

type VariantCandidate = {
  title?: string | null;
  filename?: string | null;
  album?: NameList;
  artist?: NameList;
  artists?: NameList;
  path?: string | null;
  directoryPath?: string | null;
  variants?: Partial<VariantProfile> | null;
};

type RequestedNames = ReturnType<typeof requestedNames>;

type PreparedVariantRequest = {
  requested: RequestedNames;
  expected: VariantProfile;
  allowed: Set<string>;
  labelAllowed: Set<string>;
  labelNames: LabelName[] | null;
};

// A requested variant profile is built from the requested track name plus any
// explicit variant hints carried by the request context.
function buildRequestVariantProfile(request: VariantRequest | null) {
  const fromTitle = extractVariants(request?.trackName);
  const requested = request?.variants;
  if (!requested || typeof requested !== "object") return fromTitle;
  const merged = { ...fromTitle };
  for (const key of MERGEABLE_VARIANT_KEYS) {
    if (requested[key] != null) setVariant(merged, key, requested[key]);
  }
  return merged;
}

// Versions no one files an original recording under, even in a share's top
// folder.
const NEVER_ORIGINAL_VARIANTS = new Set(["karaoke", "sped_up", "slowed", "nightcore", "eight_d"]);

// Version words in a release, folder, or credit name, wherever they stand.
// "Covers" alone names artwork ("[FLAC+Covers]", "Covers-Album Art") or a
// label ("Run for Cover Records"), and "bonus" or "deluxe" an edition, not a
// version.
const LABEL_VERSIONS: [string, RegExp][] = [
  ["live", / live /u],
  ["concert", / concert /u],
  ["acoustic", / (?:acoustic|unplugged) /u],
  ["instrumental", / instrumentals? /u],
  ["karaoke", / karaoke /u],
  ["demo", / (?:demos?|outtakes?) /u],
  [
    "cover",
    / (?:tribute|covers? (?:versions?|albums?(?! (?:art|artwork|scans?|covers?) ))|covered by|re ?recorded) /u,
  ],
  ["sped_up", / sped ?up /u],
  ["slowed", / slowed /u],
  ["nightcore", / nightcore /u],
  ["eight_d", / 8d ?audio /u],
  [
    "remix",
    / (?:remix(?:es|ed)?|rework(?:ed)?|bootleg|mash ?ups?|vip (?:mix|edit)|workout mix(?:es)?|mix 20\d\d) /u,
  ],
  ["clean", /(?<! re) (?:clean|edited|censored) /u],
];

const ANY_LABEL_VERSION = new RegExp(
  LABEL_VERSIONS.map(([, pattern]) => pattern.source).join("|"),
  "u",
);

function spacedWords(folded: string) {
  if (!folded) return " ";
  const words = !hasNonAscii(folded)
    ? folded
        .replace(/&/g, " and ")
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
    : folded
        .replace(/&/gu, " and ")
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
  return words ? ` ${words} ` : " ";
}

// The words of a label: scene names separate words with "_" or ".".
function labelWords(value: string | null | undefined) {
  const str = String(value || "");
  if (!str) return " ";
  return spacedWords(hasNonAscii(str) ? foldDiacritics(str).toLowerCase() : str.toLowerCase());
}

// The groups of a label that names a version, read once for every request
// that checks it. Brackets, slashes, and a spaced dash end a group, while a
// hyphen joins words inside one ("Sped-Up", scene names), so each group keeps
// its dash pieces for names that stand alone. Taking names out only removes
// words, so a label without a version word names none.
function readLabel(label: string | null | undefined) {
  const str = String(label || "");
  if (!str) return null;
  const folded = hasNonAscii(str) ? foldDiacritics(str).toLowerCase() : str.toLowerCase();
  if (!ANY_LABEL_VERSION.test(spacedWords(folded))) return null;
  return folded
    .replace(/_/gu, " ")
    .split(/[\\/()[\]{}]|\s[-–—]+\s/u)
    .map((group) => group.split(/[-–—]/u).map(spacedWords));
}

// The versions a label names once the requested names are taken out:
// "Album (Instrumentals & Bonus)" is an instrumental album. A one-word name
// such as the band Live is spelled like the version word, so it is taken out
// only where it stands alone between dashes, as in "Live - Throwing Copper",
// and "Live at the Paradiso" is still a live album. Each group is read on its
// own, so "[Covers] [Album Art]" is not a covers album, though a name such as
// "Live - The Album" is taken out across groups.
type LabelName = { text: string; oneWord: boolean; pattern: RegExp };

function labelVersions(labelGroups: string[][], names: LabelName[]) {
  const groups = labelGroups.map((pieces) => [...pieces]);
  for (const name of names.filter((entry) => entry.oneWord)) {
    const pieces = groups.find((entry) => entry.includes(name.text));
    pieces?.splice(pieces.indexOf(name.text), 1);
  }
  let rest = ` ${groups
    .map((pieces) => pieces.join(" "))
    .join("|")
    .replace(/ +/gu, " ")
    .trim()} `;
  for (const name of names.filter((entry) => !entry.oneWord))
    rest = rest.replace(name.pattern, " ");
  return LABEL_VERSIONS.filter(([, pattern]) => pattern.test(rest)).map(([variant]) => variant);
}

function labelNames(prepared: PreparedVariantRequest) {
  prepared.labelNames ??= [
    ...new Set(prepared.requested.names.map(labelWords).filter((name) => name.trim())),
  ]
    .sort((left, right) => right.length - left.length)
    .map((text) => {
      const words = text.trim().split(" ");
      return {
        text,
        oneWord: words.length === 1,
        pattern: new RegExp(` ${words.map(escapeRegExp).join(" (?:\\| )*")} `, "u"),
      };
    });
  return prepared.labelNames;
}

function groupsContradictions(
  labelGroups: string[][] | null | undefined,
  prepared: PreparedVariantRequest,
) {
  if (!labelGroups) return [];
  return labelVersions(labelGroups, labelNames(prepared)).filter(
    (variant) => !prepared.labelAllowed.has(variant),
  );
}

// The versions a release, folder, or credit name claims that the request
// does not ask for.
export function labelContradictions(
  label: string | null | undefined,
  prepared: PreparedVariantRequest,
) {
  return groupsContradictions(readLabel(label), prepared);
}

// What a requested name asks for: "Alive! (Live)", "MTV Unplugged", or
// "Live in Paris" name a version, while the band Live and the album "Live
// Through This" do not.
const CONTEXT_VARIANT_PATTERNS = [
  {
    value: "live",
    pattern: /[-–—([]\s*live\s+(?:in|on)\b|\blive\s*@|\blive\s+(?:album|ep|set|bootleg)s?\b/iu,
  },
  { value: "instrumental", pattern: /\binstrumentals\b/iu },
  {
    value: "cover",
    pattern: /\b(?:tribute|covers?\s+(?:album|version)s?|covered\s+by|re-?recorded)\b/iu,
  },
  { value: "remix", pattern: /\bremix(?:es|ed)?\b/iu },
];

// MusicBrainz release-group types that make every track that version.
const SECONDARY_TYPE_VARIANTS = new Map([
  ["live", "live"],
  ["remix", "remix"],
  ["demo", "demo"],
]);

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function asList(value: unknown) {
  return (Array.isArray(value) ? value : [value])
    .map((entry) => String(entry || "").trim())
    .filter(Boolean);
}

const namePatterns = new Map<string, { first: string; pattern: RegExp } | null>();

function namePattern(name: string) {
  if (!namePatterns.has(name)) {
    const words = normalizeVariantText(name).split(" ").filter(Boolean);
    if (namePatterns.size >= 4096) namePatterns.clear();
    namePatterns.set(
      name,
      words[0]
        ? {
            first: words[0],
            pattern: new RegExp(
              `(?<![\\p{L}\\p{N}])${words.map(escapeRegExp).join("[^\\p{L}\\p{N}]+")}(?![\\p{L}\\p{N}])`,
              "iu",
            ),
          }
        : null,
    );
  }
  return namePatterns.get(name);
}

// A requested name such as "Live Through This" or "Acoustic Alchemy" is a
// name, not a version, so its first appearance is taken out of the offered
// text before looking for versions. A second "Live" is still a version.
function withoutNames(text: string | null | undefined, names: string[]) {
  let rest = String(text || "");
  let lower = rest.toLowerCase();
  for (const name of names) {
    const entry = namePattern(name);
    if (!entry || !lower.includes(entry.first)) continue;
    const next = rest.replace(entry.pattern, " ");
    if (next !== rest) {
      rest = next;
      lower = rest.toLowerCase();
    }
  }
  return rest;
}

function profileNames(profile: VariantProfile) {
  const names: string[] = CONTRADICTION_VARIANTS.filter((name) => profile[name]);
  if (profile.remix) names.push("remix");
  if (profile.mixVariant) names.push(profile.mixVariant);
  if (profile.contentRating === "clean") names.push("clean");
  return names;
}

function isBareLive(text: string) {
  const words = normalizeVariantText(text)
    .split(" ")
    .filter((word) => word && !isReleaseNoiseWord(word));
  return words.length === 1 && words[0] === "live";
}

function startsWithLiveVenue(text: string) {
  const words = normalizeVariantText(text).split(" ").filter(Boolean);
  const start = words.findIndex((word) => !isReleaseNoiseWord(word));
  return (
    start >= 0 &&
    words[start] === "live" &&
    ["in", "at", "from", "on"].includes(words[start + 1] ?? "")
  );
}

// Versions a requested artist, album, or track name asks for. `release` marks
// an album name, where "Live" alone or "Live in Paris" names a live album; an
// artist can be called Live.
function contextVariants(text: string, { release = false }: { release?: boolean } = {}) {
  const found = new Set(profileNames(extractVariants(text)).filter((name) => name !== "cover"));
  for (const { value, pattern } of CONTEXT_VARIANT_PATTERNS) {
    if (pattern.test(text)) found.add(value);
  }
  if (release && (isBareLive(text) || startsWithLiveVenue(text))) found.add("live");
  return found;
}

function collectRequestArtistNames(request: VariantRequest | null) {
  if (!request) return [];
  return [
    ...asList(request.artistName ?? request.artist),
    ...asList(request.artists),
    ...asList(request.artistAliases),
  ];
}

function requestedNames(request: VariantRequest | null) {
  const trackName = request?.trackName ?? request?.title;
  const albumName = request?.albumName ?? request?.album;
  const artists = collectRequestArtistNames(request);
  // A single named after its track, such as "Song (Live)", names nothing but
  // the track, so it must not take the track's own version out of its title.
  const trackTitles = new Set(
    asList(trackName).map((name) => normalizeVariantText(getCoreTitle(name))),
  );
  const albumNames = asList(albumName);
  const names = [
    ...[...albumNames, ...albumNames.map(coreAlbumTitle)].filter(
      (name) => !trackTitles.has(normalizeVariantText(getCoreTitle(name))),
    ),
    ...asList(trackName).map(getCoreTitle),
    ...artists,
  ];
  return {
    trackName: asList(trackName),
    albumName: albumNames,
    artists,
    releaseTypes: asList(request?.secondaryTypes),
    releaseTracks: Array.isArray(request?.releaseTracks) ? request.releaseTracks : [],
    names: [...new Set(names)].sort((left, right) => right.length - left.length),
  };
}

// Versions the request asks for: those its track title names, and those its
// artist, album, or release-group type names, such as every track of a live
// album. Another track of the release naming a version does not ask for it.
function allowedVariants(expected: VariantProfile, requested: RequestedNames) {
  const allowed = new Set(profileNames(expected));
  for (const name of requested.trackName) {
    for (const variant of contextVariants(withoutNames(name, requested.names)))
      allowed.add(variant);
  }
  for (const name of requested.albumName) {
    for (const variant of contextVariants(name, { release: true })) allowed.add(variant);
  }
  // Only an artist named for a version no original is filed under, such as
  // Karaoke Kings, or a tribute act makes every track that version. Acoustic
  // Alchemy's songs are not acoustic versions.
  for (const name of requested.artists) {
    for (const variant of contextVariants(name)) {
      if (NEVER_ORIGINAL_VARIANTS.has(variant) || variant === "cover") allowed.add(variant);
    }
  }
  for (const type of requested.releaseTypes) {
    const variant = SECONDARY_TYPE_VARIANTS.get(type.toLowerCase());
    if (variant) allowed.add(variant);
  }
  // "Song (Clean)" asks for a clean copy, and the band The Clean or the album
  // "Clean" is only named so. A label may say it for any of them.
  const names = [...requested.trackName, ...requested.albumName, ...requested.artists];
  if (extractVariants(names.join(" ")).contentRating === "clean") allowed.add("clean");
  return allowed;
}

// A release, folder, or credit name may also name the versions the requested
// release's own tracks are, where they make up at least half of a disc that
// holds at least a quarter of the release: the live disc of a pinned deluxe
// edition, or a single of a song's remix, demo, and instrumental. One live
// bonus track, alone or on its own disc, does not make the album live, and a
// track's title still may not name another track's version.
function labelAllowedVariants(allowed: Set<string>, requested: RequestedNames) {
  const labelAllowed = new Set(allowed);
  for (const disc of Map.groupBy(
    requested.releaseTracks,
    (track) => track.discNumber ?? 1,
  ).values()) {
    if (disc.length * 4 < requested.releaseTracks.length) continue;
    const versions = disc.map((track) =>
      contextVariants(withoutNames(track.title, requested.names)),
    );
    if (versions.filter((found) => found.size > 0).length * 2 < disc.length) continue;
    for (const found of versions) for (const variant of found) labelAllowed.add(variant);
  }
  return labelAllowed;
}

function candidateFolders(candidate: VariantCandidate | null | undefined, album: string) {
  const parts = candidate?.directoryPath
    ? getPathParts(candidate.directoryPath)
    : getPathParts(candidate?.path).slice(0, -1);
  // A disc folder belongs to the release folder above it.
  const releaseDepth = parts.length > 1 && discFolderNumber(parts.at(-1), { album }) ? 2 : 1;
  return { release: parts.slice(-releaseDepth), above: parts.slice(0, -releaseDepth) };
}

// The offered artist, album, and release folder describe the file too: a
// track in "Album (Acoustic)" or by "Karaoke Kings" is that version. Folders
// above the release folder only sort a share ("Music/Live", "Live Albums"),
// so they count only for versions that are never the original. `labels`
// remembers each name read for this request, since one release shares its
// folder and album names across many files.
function contextContradictions(
  candidate: VariantCandidate | null | undefined,
  prepared: PreparedVariantRequest,
  labels: Map<string, string[][] | null>,
) {
  const found: { field: string; variant: string }[] = [];
  const check = (field: string, text: string, neverOriginalOnly = false) => {
    if (!labels.has(text)) labels.set(text, readLabel(text));
    for (const variant of groupsContradictions(labels.get(text), prepared)) {
      if (!neverOriginalOnly || NEVER_ORIGINAL_VARIANTS.has(variant))
        found.push({ field, variant });
    }
  };
  for (const artist of asList(candidate?.artists ?? candidate?.artist)) check("artist", artist);
  for (const album of asList(candidate?.album)) check("album", album);
  const folders = candidateFolders(candidate, prepared.requested.albumName[0] ?? "");
  for (const folder of folders.release) check("folder", folder);
  for (const folder of folders.above) check("folder", folder, true);
  return found;
}

// The request side of a variant check, worked out once for every candidate
// compared with it.
export function prepareVariantRequest(request: VariantRequest | null): PreparedVariantRequest {
  const requested = requestedNames(request);
  // Snot's song "Unplugged" is a name on both sides, not a version.
  const expected = buildRequestVariantProfile({
    ...request,
    trackName: requested.trackName.map((name) => withoutNames(name, requested.names)).join(" "),
  });
  const allowed = allowedVariants(expected, requested);
  return {
    requested,
    expected,
    allowed,
    labelAllowed: labelAllowedVariants(allowed, requested),
    labelNames: null,
  };
}

export function checkVariantCompatibility(
  request: VariantRequest | null,
  candidate: VariantCandidate | null | undefined,
  prepared: PreparedVariantRequest = prepareVariantRequest(request),
  labels: Map<string, string[][] | null> = new Map(),
) {
  const { requested, expected, allowed } = prepared;
  const candidateText = [candidate?.title, candidate?.filename]
    .filter(Boolean)
    .map((text) => withoutNames(text, requested.names))
    .join(" ");
  const actual = mergeVariantProfiles(
    extractVariants(candidateText),
    candidate?.variants && typeof candidate.variants === "object" ? candidate.variants : null,
  );
  const compared = compareVariantProfiles(expected, actual, allowed);
  const context = contextContradictions(candidate, prepared, labels);
  const contradictions = [
    ...new Set([...compared.contradictions, ...context.map((entry) => entry.variant)]),
  ];
  return {
    compatible: contradictions.length === 0,
    contradictions,
    contextContradictions: context,
    variantScore: compared.score - 80 * context.length,
    expectedVariants: expected,
    candidateVariants: actual,
  };
}

// Words inside a parenthesized/bracketed group that mark the group as a
// version descriptor rather than part of the work's title.
const DESCRIPTOR_GROUP_WORDS = new Set([
  "live",
  "concert",
  "acoustic",
  "instrumental",
  "karaoke",
  "demo",
  "cover",
  "sped",
  "up",
  "slowed",
  "reverb",
  "nightcore",
  "8d",
  "remaster",
  "remastered",
  "remix",
  "rework",
  "bootleg",
  "mashup",
  "radio",
  "single",
  "extended",
  "club",
  "mono",
  "stereo",
  "rehearsal",
  "version",
  "edit",
  "mix",
]);

// Groups that carry no identity information at all (uploader/label noise).
const PROMO_GROUP_WORDS = new Set([
  "official",
  "audio",
  "music",
  "video",
  "lyric",
  "lyrics",
  "visualizer",
  "hd",
  "hq",
  "4k",
  "mv",
  "topic",
  "oficial",
  "officiel",
  "letra",
  "letras",
  "explicit",
  "360",
]);

function groupWords(inner: string) {
  return normalizeVariantText(inner).split(" ").filter(Boolean);
}

function isDescriptorGroup(inner: string) {
  // "Live at Wembley" or "2011 Remaster" carry extra words next to the
  // descriptor, so a single descriptor word is enough to classify the group.
  const words = groupWords(inner);
  return words.some((word) => DESCRIPTOR_GROUP_WORDS.has(word));
}

export function isPromoGroup(inner: string) {
  const words = groupWords(inner);
  return words.length > 0 && words.every((word) => PROMO_GROUP_WORDS.has(word));
}

// Version descriptors move a lot in file and video titles. Identity scoring
// compares core titles after variant compatibility is checked.
export function stripPromoDescriptors(value: string | null | undefined) {
  let text = String(value || "").trim();
  text = text.replace(/[([]([^)\]]*)[)\]]/g, (group: string, inner: string) =>
    isPromoGroup(inner) ? " " : group,
  );
  return text.replace(/\s+/g, " ").trim();
}

export function getCoreTitle(value: string | null | undefined) {
  let text = String(value || "").trim();
  text = stripPromoDescriptors(text);
  // Leading track numbers ("07. Song", "01 - Song"). A bare space after the
  // number is not enough, so numeric artist names ("50 Cent") survive.
  text = text.replace(/^\d{1,3}(?:\s*[-._)\]]|\s+-\s+)\s*/, "");
  text = text.replace(/[([]([^)\]]*)[)\]]/g, (group: string, inner: string) =>
    isDescriptorGroup(inner) ? " " : group,
  );
  // Trailing dash-separated descriptors: "Song - Live at Wembley",
  // "Song - Radio Edit", "Song - 2011 Remaster".
  text = text.replace(/\s+(?:-|–|—)\s+[^-–—]*$/, (suffix) =>
    isDescriptorGroup(suffix.replace(/\s+(?:-|–|—)\s+/, "")) ? " " : suffix,
  );
  return text.replace(/\s+/g, " ").trim() || String(value || "").trim();
}
