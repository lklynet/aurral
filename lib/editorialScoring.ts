import { genreKey } from "./genreKey.ts";
import { playlistTasteKey } from "./tasteProfile.ts";
import { listeningClock } from "./browsePlaylists.ts";
import { seededRandom } from "./shuffle.ts";
import type { EditorialArchetype, EditorialEntry, EditorialIndex } from "./metadataMappers.ts";

export type EditorialImpression = {
  lastShownAt: number;
  shownCount: number;
  lastOpenedAt: number;
  lastPlayedAt: number;
};

type Taste = {
  artistWeights: ReadonlyMap<string, number>;
  seeds: Iterable<string>;
  blocked: ReadonlySet<string>;
  genres: ReadonlyMap<string, number>;
  eras: { decade: number }[];
};

const encoder = new TextEncoder();

export function fnv1a32(text: string): number {
  let h = 0x811c9dc5;
  for (const byte of encoder.encode(text)) {
    h = Math.imul(h ^ byte, 0x01000193) >>> 0;
  }
  return h;
}

const CHANNEL_GENRES: Record<string, readonly string[]> = {
  pop: [
    "pop",
    "dance-pop",
    "electropop",
    "synth-pop",
    "art-pop",
    "indie-pop",
    "teen-pop",
    "k-pop",
    "j-pop",
    "alt-pop",
    "alternative-pop",
  ],
  rock: [
    "rock",
    "classic-rock",
    "hard-rock",
    "pop-rock",
    "soft-rock",
    "blues-rock",
    "psychedelic-rock",
    "progressive-rock",
    "garage-rock",
    "glam-rock",
    "southern-rock",
    "heartland-rock",
    "arena-rock",
  ],
  "indie-alternative": [
    "indie-rock",
    "alternative-rock",
    "indie-pop",
    "post-punk",
    "shoegaze",
    "dream-pop",
    "britpop",
    "grunge",
    "emo",
    "midwest-emo",
    "post-punk-revival",
    "neo-psychedelia",
    "math-rock",
    "noise-pop",
    "bedroom-pop",
    "post-rock",
    "lo-fi-indie",
    "chamber-pop",
  ],
  "hip-hop": [
    "hip-hop",
    "pop-rap",
    "trap",
    "east-coast-hip-hop",
    "west-coast-hip-hop",
    "boom-bap",
    "hardcore-hip-hop",
    "gangsta-rap",
    "alternative-hip-hop",
    "southern-hip-hop",
    "conscious-hip-hop",
    "jazz-rap",
    "abstract-hip-hop",
    "uk-hip-hop",
    "drill",
    "grime",
  ],
  "r-b": [
    "r-b",
    "contemporary-r-b",
    "alternative-r-b",
    "neo-soul",
    "quiet-storm",
    "new-jack-swing",
  ],
  "soul-funk": [
    "soul",
    "funk",
    "neo-soul",
    "motown",
    "pop-soul",
    "psychedelic-soul",
    "disco",
    "p-funk",
    "deep-soul",
    "northern-soul",
    "boogie",
    "jazz-funk",
  ],
  electronic: [
    "electronic",
    "electronica",
    "idm",
    "downtempo",
    "trip-hop",
    "synthwave",
    "ambient-techno",
    "breakbeat",
    "electro",
    "indietronica",
    "glitch",
    "uk-garage",
    "dubstep",
    "future-garage",
    "chillwave",
    "vaporwave",
  ],
  "dance-club": [
    "dance",
    "house",
    "deep-house",
    "tech-house",
    "techno",
    "melodic-techno",
    "hard-techno",
    "drum-and-bass",
    "jungle",
    "trance",
    "edm",
    "club",
    "nu-disco",
    "french-house",
    "eurodance",
    "afro-house",
    "acid-house",
    "progressive-house",
    "garage-house",
  ],
  jazz: [
    "jazz",
    "cool-jazz",
    "hard-bop",
    "bebop",
    "post-bop",
    "modal-jazz",
    "jazz-fusion",
    "smooth-jazz",
    "acid-jazz",
    "nu-jazz",
    "vocal-jazz",
    "contemporary-jazz",
    "spiritual-jazz",
    "big-band",
    "swing",
    "bossa-nova",
    "latin-jazz",
    "free-jazz",
  ],
  "folk-acoustic": [
    "folk",
    "indie-folk",
    "contemporary-folk",
    "folk-rock",
    "folk-pop",
    "singer-songwriter",
    "chamber-folk",
    "americana",
    "bluegrass",
    "traditional-folk",
    "celtic-folk",
    "acoustic-rock",
  ],
  metal: [
    "metal",
    "heavy-metal",
    "thrash-metal",
    "death-metal",
    "black-metal",
    "doom-metal",
    "progressive-metal",
    "metalcore",
    "nu-metal",
    "alternative-metal",
    "power-metal",
    "stoner-metal",
    "sludge-metal",
    "symphonic-metal",
    "folk-metal",
    "post-metal",
    "deathcore",
  ],
  "punk-hardcore": [
    "punk",
    "punk-rock",
    "pop-punk",
    "hardcore-punk",
    "post-hardcore",
    "skate-punk",
    "ska-punk",
    "melodic-hardcore",
    "garage-punk",
    "celtic-punk",
    "anarcho-punk",
    "noise-rock",
  ],
  "country-americana": [
    "country",
    "americana",
    "alternative-country",
    "country-rock",
    "outlaw-country",
    "bluegrass",
    "country-pop",
    "honky-tonk",
    "contemporary-country",
    "alt-country",
  ],
  blues: [
    "blues",
    "blues-rock",
    "chicago-blues",
    "electric-blues",
    "delta-blues",
    "acoustic-blues",
    "soul-blues",
    "rhythm-and-blues",
  ],
  classical: [
    "classical",
    "modern-classical",
    "contemporary-classical",
    "baroque",
    "romantic",
    "minimalism",
    "orchestral",
    "opera",
    "chamber-music",
    "neoclassical",
  ],
  latin: [
    "latin",
    "reggaeton",
    "salsa",
    "cumbia",
    "latin-pop",
    "latin-rock",
    "bachata",
    "mpb",
    "bossa-nova",
    "samba",
    "corridos",
    "bolero",
    "latin-alternative",
    "tango",
    "merengue",
  ],
  "afro-global": [
    "afrobeats",
    "afrobeat",
    "amapiano",
    "afropop",
    "highlife",
    "desert-blues",
    "mbalax",
    "soukous",
    "ethio-jazz",
    "bhangra",
    "flamenco",
    "fado",
    "rai",
  ],
  "reggae-dub": ["reggae", "dub", "roots-reggae", "dancehall", "ska", "rocksteady", "lovers-rock"],
  ambient: [
    "ambient",
    "drone",
    "new-age",
    "ambient-pop",
    "dark-ambient",
    "space-ambient",
    "chillout",
    "lo-fi-hip-hop",
    "downtempo",
  ],
  soundtracks: ["soundtrack", "film-score", "video-game-music", "anime", "musical"],
};

const GENRE_TO_CHANNELS = new Map<string, string[]>();
for (const [channel, genres] of Object.entries(CHANNEL_GENRES)) {
  for (const genre of genres) {
    const normalized = genreKey(genre);
    const existing = GENRE_TO_CHANNELS.get(normalized);
    if (existing) existing.push(channel);
    else GENRE_TO_CHANNELS.set(normalized, [channel]);
  }
}

const MOOD_LABELS: Record<string, string> = {
  chill: "Chill",
  sad: "Sad & Melancholic",
  melancholic: "Melancholic",
  "feel-good": "Feel Good",
  upbeat: "Upbeat",
  warm: "Warm",
  nocturnal: "After Dark",
  dark: "Dark & Moody",
  focus: "Focus",
  calm: "Calm",
  sleep: "Sleep",
  euphoric: "Euphoric",
  nostalgic: "Nostalgic",
  aggressive: "Heavy & Aggressive",
  energetic: "Energetic",
  dreamy: "Dreamy",
  romantic: "Romantic",
  sensual: "Sensual",
  cathartic: "Cathartic",
  acoustic: "Acoustic",
  hypnotic: "Hypnotic",
  atmospheric: "Atmospheric",
  peaceful: "Peaceful",
  raw: "Raw",
  party: "Party",
  cinematic: "Cinematic",
};

const MOMENT_LABELS: Record<string, string> = {
  morning: "Morning",
  coffeehouse: "Coffeehouse",
  focus: "Deep Focus",
  "late-night": "Late Night",
  chill: "Unwind",
  "road-trip": "Road Trip",
  sleep: "Sleep",
  party: "Party",
  dinner: "Dinner",
  workout: "Workout",
  rage: "Let It Out",
  romance: "Date Night",
  "feel-good": "Good Vibes",
};

export function labelForMood(key: string) {
  return MOOD_LABELS[key] ?? key.replaceAll("-", " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export function labelForMoment(key: string) {
  return MOMENT_LABELS[key] ?? key.replaceAll("-", " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

type TasteRing = "core" | "adjacent" | "stretch";

export type EditorialProfile = {
  userId: number;
  hasTaste: boolean;
  directHashes: Map<number, number>;
  similarHashes: Set<number>;
  blockedHashes: Set<number>;
  blockedTags: Set<string>;
  excludedPlaylists: Set<string>;
  engagedPlaylists: Set<string>;
  genreWeights: Map<string, number>;
  channelWeights: Map<string, number>;
  preferredDecades: Set<number>;
  impressions: Map<string, EditorialImpression>;
  clockPeriod: "morning" | "afternoon" | "evening" | "night";
  isWeekendEvening: boolean;
};

export type ScoredEditorial = {
  entry: EditorialEntry;
  score: number;
  ring: TasteRing;
  engaged: boolean;
};

export function safeClock(now: number, timeZone?: string) {
  try {
    return listeningClock(now, timeZone || "UTC");
  } catch {
    return listeningClock(now, "UTC");
  }
}

export function collectArtistSignals(taste: Taste | null) {
  const directHashes = new Map<number, number>();
  const blockedHashes = new Set<number>();
  if (!taste) return { directHashes, blockedHashes };
  for (const [key, weight] of taste.artistWeights) {
    if (key.startsWith("mbid:")) {
      directHashes.set(fnv1a32(key.slice(5)), Math.log1p(weight));
    }
  }
  for (const seed of taste.seeds) {
    const h = fnv1a32(seed.toLowerCase());
    directHashes.set(h, Math.max(directHashes.get(h) ?? 0, 1.5));
  }
  for (const key of taste.blocked) {
    if (key.startsWith("mbid:")) blockedHashes.add(fnv1a32(key.slice(5)));
  }
  return { directHashes, blockedHashes };
}

export function collectGenreSignals(taste: Taste | null) {
  const genreWeights = new Map<string, number>();
  const channelWeights = new Map<string, number>();
  const preferredDecades = new Set<number>();
  if (!taste) return { genreWeights, channelWeights, preferredDecades };
  for (const [rawKey, weight] of taste.genres) {
    const g = genreKey(rawKey);
    if (!g) continue;
    const w = Math.log1p(weight);
    genreWeights.set(g, Math.max(genreWeights.get(g) ?? 0, w));
    for (const ch of GENRE_TO_CHANNELS.get(g) ?? []) {
      channelWeights.set(ch, (channelWeights.get(ch) ?? 0) + w);
    }
  }
  for (const era of taste.eras) preferredDecades.add(era.decade);
  return { genreWeights, channelWeights, preferredDecades };
}

type ClockRule = {
  boost: readonly string[];
  boostWeight: number;
  weekendBoost?: readonly string[];
  weekendWeight?: number;
  penalty: readonly string[];
  penaltyWeight: number;
};

const CLOCK_RULES: Record<EditorialProfile["clockPeriod"], ClockRule> = {
  morning: {
    boost: ["morning", "coffeehouse", "warm", "feel-good"],
    boostWeight: 2.2,
    penalty: ["late-night", "sleep", "dark"],
    penaltyWeight: 1.0,
  },
  afternoon: {
    boost: ["focus", "upbeat", "workout", "road-trip", "energetic"],
    boostWeight: 1.8,
    penalty: ["sleep"],
    penaltyWeight: 1.2,
  },
  evening: {
    boost: ["dinner", "chill", "warm", "nocturnal"],
    boostWeight: 1.5,
    weekendBoost: ["party", "upbeat", "euphoric"],
    weekendWeight: 2.2,
    penalty: ["morning"],
    penaltyWeight: 0.8,
  },
  night: {
    boost: ["late-night", "sleep", "nocturnal", "chill", "romance", "dreamy", "calm"],
    boostWeight: 2.4,
    weekendBoost: ["party", "dark", "hypnotic"],
    weekendWeight: 1.2,
    penalty: ["morning", "coffeehouse"],
    penaltyWeight: 1.2,
  },
};

function clockAffinity(entry: EditorialEntry, profile: EditorialProfile): number {
  const tags = new Set([...entry.moods, ...entry.moments]);
  const has = (keys: readonly string[]) => keys.some((k) => tags.has(k));
  const rule = CLOCK_RULES[profile.clockPeriod];
  let score = 0;
  if (has(rule.boost)) score += rule.boostWeight;
  if (profile.isWeekendEvening && rule.weekendBoost && has(rule.weekendBoost)) {
    score += rule.weekendWeight ?? 0;
  }
  if (has(rule.penalty)) score -= rule.penaltyWeight;
  return score;
}

// Playlists drop blocked artists' songs when they open, so one blocked artist isn't
// a reason to hide the rest.
export const isMostlyBlocked = (entry: EditorialEntry, blockedHashes: ReadonlySet<number>) =>
  blockedHashes.size > 0 &&
  entry.sigArtists.filter((hash) => blockedHashes.has(hash)).length * 2 > entry.sigArtists.length;

export function isEditorialAllowed(entry: EditorialEntry, profile: EditorialProfile): boolean {
  if (profile.excludedPlaylists.has(entry.id)) return false;
  if (
    profile.excludedPlaylists.has(
      playlistTasteKey({ type: "discovery-playlist", id: entry.id }) ?? "",
    )
  )
    return false;
  if (
    profile.blockedTags.size > 0 &&
    entry.genres.some((g) => profile.blockedTags.has(genreKey(g)))
  )
    return false;
  return !isMostlyBlocked(entry, profile.blockedHashes);
}

function tierBonus(tier: number) {
  if (tier === 1) return 1.4;
  if (tier === 2) return 0.5;
  return -2.5;
}

function scoreEraAffinity(entry: EditorialEntry, profile: EditorialProfile) {
  if (!entry.era || profile.preferredDecades.size === 0) return 0;
  const [start, end] = entry.era;
  for (const dec of profile.preferredDecades) {
    if (start <= dec + 9 && end >= dec) return 1.0;
  }
  return 0;
}

function scoreArtistAndFacetAffinity(entry: EditorialEntry, profile: EditorialProfile) {
  let directScore = 0;
  let similarHits = 0;
  for (const h of entry.sigArtists) {
    const w = profile.directHashes.get(h);
    if (w) directScore += w * 2.2;
    else if (profile.similarHashes.has(h)) similarHits += 1;
  }
  const similarScore = Math.min(similarHits, 4) * 1.6;

  let genreScore = 0;
  for (const g of entry.genres) {
    const w = profile.genreWeights.get(genreKey(g));
    if (w) genreScore += w * 1.2;
  }
  genreScore = Math.min(genreScore, 6.0);

  let channelScore = 0;
  for (const ch of entry.channels) {
    const w = profile.channelWeights.get(ch);
    if (w) channelScore = Math.max(channelScore, Math.min(w, 4.0));
  }

  return {
    directScore,
    similarScore,
    genreScore,
    channelScore,
    eraScore: scoreEraAffinity(entry, profile),
  };
}

function classifyTasteRing(
  entry: EditorialEntry,
  profile: EditorialProfile,
  parts: ReturnType<typeof scoreArtistAndFacetAffinity>,
): TasteRing {
  if (!profile.hasTaste) return entry.tier <= 2 ? "core" : "stretch";
  if (parts.directScore > 0 || parts.similarScore > 0 || parts.genreScore > 0) return "core";
  if (parts.channelScore > 0 || (parts.eraScore > 0 && entry.tier === 1)) return "adjacent";
  return "stretch";
}

function applyImpressionCooldown(score: number, imp: EditorialImpression | undefined, now: number) {
  if (!imp) return score;
  const dayMs = 86_400_000;
  const shownWithoutAction =
    imp.lastShownAt > 0 && imp.lastOpenedAt < imp.lastShownAt && imp.lastPlayedAt < imp.lastShownAt;
  if (shownWithoutAction) {
    const daysSince = Math.max(0, (now - imp.lastShownAt) / dayMs);
    return daysSince < 7 ? score * (0.25 + 0.75 * (daysSince / 7)) : score;
  }
  if (imp.lastOpenedAt > 0 && now - imp.lastOpenedAt < dayMs) {
    return score * 0.45;
  }
  return score;
}

export function scoreEditorialEntry(
  entry: EditorialEntry,
  profile: EditorialProfile,
  now: number,
  day: number,
): ScoredEditorial | null {
  if (!isEditorialAllowed(entry, profile)) return null;
  const parts = scoreArtistAndFacetAffinity(entry, profile);
  const ring = classifyTasteRing(entry, profile, parts);
  let score =
    parts.directScore +
    parts.similarScore +
    parts.genreScore +
    parts.channelScore * 0.9 +
    parts.eraScore +
    clockAffinity(entry, profile) +
    tierBonus(entry.tier) +
    (entry.spotlight ? 1.8 : 0) +
    seededRandom(`ed:${profile.userId}:${day}:${entry.id}`)() * 0.65;

  const engaged = profile.engagedPlaylists.has(entry.id);
  if (engaged) score *= 0.15;
  score = applyImpressionCooldown(score, profile.impressions.get(entry.id), now);
  return { entry, score, ring, engaged };
}

export function clockHeading(period: EditorialProfile["clockPeriod"]): string {
  switch (period) {
    case "morning":
      return "For your morning";
    case "afternoon":
      return "For your afternoon";
    case "evening":
      return "For your evening";
    case "night":
      return "For tonight";
  }
}

type ShelfTemplate = {
  id: string;
  title: string;
  archetypes: readonly EditorialArchetype[];
  maxTier: number;
  rings: readonly TasteRing[];
};

export const ROTATING_SHELF_TEMPLATES: readonly ShelfTemplate[] = [
  {
    id: "scenes",
    title: "Scenes & micro-worlds",
    archetypes: ["scene"],
    maxTier: 2,
    rings: ["core", "adjacent"],
  },
  {
    id: "labels",
    title: "Iconic record labels",
    archetypes: ["label"],
    maxTier: 2,
    rings: ["core", "adjacent"],
  },
  {
    id: "moods",
    title: "Moods that fit your taste",
    archetypes: ["mood", "moment"],
    maxTier: 2,
    rings: ["core", "adjacent"],
  },
  {
    id: "cities",
    title: "Cities & local scenes",
    archetypes: ["city"],
    maxTier: 2,
    rings: ["core", "adjacent"],
  },
  {
    id: "producers",
    title: "Behind the glass",
    archetypes: ["producer"],
    maxTier: 2,
    rings: ["core", "adjacent"],
  },
  {
    id: "movements",
    title: "Moments in music history",
    archetypes: ["movement"],
    maxTier: 2,
    rings: ["core", "adjacent"],
  },
  {
    id: "voices",
    title: "Women in your rotation",
    archetypes: ["voices"],
    maxTier: 2,
    rings: ["core", "adjacent"],
  },
  {
    id: "craft",
    title: "Instruments, screen & craft",
    archetypes: ["craft"],
    maxTier: 2,
    rings: ["core", "adjacent"],
  },
];

export function selectDailyShelfTemplates(userId: number, day: number, count = 6): ShelfTemplate[] {
  const rng = seededRandom(`shelves:${userId}:${day}`);
  return [...ROTATING_SHELF_TEMPLATES]
    .map((template) => ({ template, order: rng() }))
    .sort((a, b) => a.order - b.order)
    .slice(0, count)
    .map(({ template }) => template);
}

export function rankEditorial(index: EditorialIndex, profile: EditorialProfile, now: number) {
  const day = Math.floor(now / 86_400_000);
  const scored: ScoredEditorial[] = [];
  for (const entry of index.playlists) {
    const result = scoreEditorialEntry(entry, profile, now, day);
    if (result) scored.push(result);
  }
  scored.sort((a, b) => b.score - a.score);
  return { day, scored };
}
