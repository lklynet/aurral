import { genreKey } from "./genreKey.ts";
import { decadeLabel } from "./browsePlaylists.ts";
import type { EditorialEntry, EditorialIndex, PlaylistEdition } from "./metadataMappers.ts";
import type { EditorialProfile } from "./editorialScoring.ts";
import {
  clockHeading,
  labelForMoment,
  labelForMood,
  ROTATING_SHELF_TEMPLATES,
  selectDailyShelfTemplates,
  type ScoredEditorial,
} from "./editorialScoring.ts";

type Card = {
  provider: "discovery";
  id: string;
  name: string;
  description: string | null;
  curator: string;
  artworkUrl: string;
  trackCount: number;
};
type EditorialSelection = {
  index: EditorialIndex;
  profile: EditorialProfile;
  scored: ScoredEditorial[];
  day: number;
  now: number;
  card: (entry: EditorialEntry) => Card;
  edition: (entry: EditorialEntry) => Promise<{ relatedIds: string[] } | null>;
  recordShown?: (userId: number, playlistIds: readonly string[], now: number) => void;
};
export const RAIL_SIZE = 16;
type Section = {
  id: string;
  name: string;
  total: number;
  playlists: Card[];
};

type Topic = { id: string; name: string; image: string | null };
type DecadeTopic = Topic & { year: number };
export function varied<T extends { image: string | null }>(entries: T[]) {
  const used = new Set<string>();
  const repeats: T[] = [];
  const first: T[] = [];
  for (const entry of entries) {
    if (entry.image && used.has(entry.image)) repeats.push(entry);
    else first.push(entry);
    if (entry.image) used.add(entry.image);
  }
  return [...first, ...repeats];
}

export function yearDecade(entry: Pick<PlaylistEdition, "year" | "genres">) {
  return entry.year && !entry.genres.length ? Math.floor(entry.year / 10) * 10 : null;
}

export function editionDecade(entry: Pick<PlaylistEdition, "decade" | "year" | "genres">) {
  return entry.decade ?? yearDecade(entry);
}

export function decadeTopics<
  T extends { decade?: number; year?: number; genres: string[]; image: string | null },
>(available: T[], toCard: (entry: T) => Card): DecadeTopic[] {
  const eras = new Map<number, T>();
  for (const entry of available) {
    const era = editionDecade(entry);
    if (era && !eras.has(era)) eras.set(era, entry);
  }
  return [...eras]
    .sort(([a], [b]) => b - a)
    .map(([year, pick]) => ({
      id: "decade-" + decadeLabel(year),
      name: decadeLabel(year),
      year,
      image: toCard(pick).artworkUrl,
    }));
}

function editorialTopics(v2: EditorialSelection) {
  const rankedChannels = [...v2.index.channels].sort(
    (a, b) =>
      (v2.profile.channelWeights.get(b.key) ?? 0) - (v2.profile.channelWeights.get(a.key) ?? 0) ||
      a.name.localeCompare(b.name),
  );
  const channelTopics: Topic[] = rankedChannels.map((ch) => {
    const pick = v2.scored.find(
      ({ entry }) => entry.channels.includes(ch.key) && entry.tier <= 2,
    )?.entry;
    return {
      id: "channel-" + ch.key,
      name: ch.name,
      image: pick ? v2.card(pick).artworkUrl : null,
    };
  });

  const moodTopics: Topic[] = [
    ...v2.index.moments.map((m) => {
      const pick = v2.scored.find(({ entry }) => entry.moments.includes(m))?.entry;
      return {
        id: "moment-" + m,
        name: labelForMoment(m),
        image: pick ? v2.card(pick).artworkUrl : null,
      };
    }),
    ...v2.index.moods
      .filter((m) => !v2.index.moments.includes(m))
      .map((m) => {
        const pick = v2.scored.find(({ entry }) => entry.moods.includes(m))?.entry;
        return {
          id: "mood-" + m,
          name: labelForMood(m),
          image: pick ? v2.card(pick).artworkUrl : null,
        };
      }),
  ].filter((t) => t.image);

  const sceneTopics: Topic[] = v2.scored
    .filter(({ entry }) => entry.archetype === "scene" || entry.archetype === "city")
    .slice(0, 6)
    .map(({ entry }) => ({
      id: "scenes",
      name: entry.name,
      image: v2.card(entry).artworkUrl,
    }));

  const labelTopics: Topic[] = v2.scored
    .filter(({ entry }) => entry.archetype === "label")
    .slice(0, 6)
    .map(({ entry }) => ({
      id: "labels",
      name: entry.name,
      image: v2.card(entry).artworkUrl,
    }));

  return { channelTopics, moodTopics, sceneTopics, labelTopics };
}

function pickEntries(
  scored: ScoredEditorial[],
  predicate: (item: ScoredEditorial) => boolean,
  usedHomeIds?: Set<string>,
) {
  const entries = scored
    .filter((item) => predicate(item) && (!usedHomeIds || !usedHomeIds.has(item.entry.id)))
    .map(({ entry }) => entry);
  return varied(entries);
}

type EditorialChannelResult = {
  name: string;
  genres: Topic[];
  genre?: string;
  decade?: number;
  sample?: EditorialEntry;
};

type EditorialExploreContext = {
  v2: EditorialSelection;
  userId: number;
  section?: string;
  decades: ReturnType<typeof decadeTopics>;
  channelTopics: Topic[];
  moodTopics: Topic[];
  sections: Section[];
  add: (id: string, name: string, entries: EditorialEntry[], dedupeHome?: Set<string>) => void;
};

function buildEditorialHome(ctx: EditorialExploreContext): EditorialChannelResult {
  const { scored, profile, day, now } = ctx.v2;
  const usedHome = new Set<string>();
  ctx.add(
    "now-moment",
    clockHeading(profile.clockPeriod),
    pickEntries(
      scored,
      ({ entry, ring }) =>
        (entry.archetype === "moment" || entry.archetype === "mood") &&
        entry.tier <= 2 &&
        (ring === "core" || ring === "adjacent"),
      usedHome,
    ),
    usedHome,
  );
  ctx.add(
    "fresh",
    "Fresh in your world",
    pickEntries(
      scored,
      ({ entry, ring }) =>
        (entry.archetype === "fresh" ||
          entry.archetype === "now" ||
          entry.archetype === "rising") &&
        (!entry.channels.length || ring === "core" || ring === "adjacent"),
      usedHome,
    ),
    usedHome,
  );
  ctx.add(
    "seasonal",
    "In season",
    pickEntries(
      scored,
      ({ entry }) => entry.archetype === "seasonal" && Boolean(entry.spotlight),
      usedHome,
    ),
    usedHome,
  );
  const yearPicks = pickEntries(
    scored,
    ({ entry }) => entry.archetype === "year" && Boolean(entry.spotlight),
    usedHome,
  );
  if (yearPicks.length) ctx.add("year", `Best of ${yearPicks[0]?.year}`, yearPicks, usedHome);

  const templates = ctx.section
    ? ROTATING_SHELF_TEMPLATES
    : selectDailyShelfTemplates(ctx.userId, day, 6);
  for (const template of templates) {
    const picks = pickEntries(
      scored,
      ({ entry, ring }) =>
        template.archetypes.includes(entry.archetype) &&
        entry.tier <= template.maxTier &&
        template.rings.includes(ring),
      ctx.section ? undefined : usedHome,
    );
    if (picks.length >= 2 || ctx.section === template.id) {
      ctx.add(template.id, template.title, picks, usedHome);
    }
  }
  ctx.add(
    "outside",
    profile.hasTaste ? "Step outside your rotation" : "Something different",
    pickEntries(
      scored,
      ({ entry, ring }) =>
        entry.tier === 1 &&
        ring === "stretch" &&
        entry.archetype !== "seasonal" &&
        entry.archetype !== "year",
      ctx.section ? undefined : usedHome,
    ),
  );
  if (!ctx.section) {
    const topVisible = ctx.sections
      .slice(0, 3)
      .flatMap((s) => s.playlists.slice(0, 4).map((p) => p.id));
    ctx.v2.recordShown?.(ctx.userId, topVisible, now);
  }
  return { name: "Explore", genres: ctx.channelTopics };
}

function buildEditorialMoodsHub(ctx: EditorialExploreContext): EditorialChannelResult {
  const { scored, profile } = ctx.v2;
  ctx.add(
    "for-right-now",
    clockHeading(profile.clockPeriod),
    pickEntries(scored, ({ entry }) => entry.archetype === "moment" || entry.archetype === "mood"),
  );
  ctx.add(
    "chill-focus",
    "Chill, focus & unwind",
    pickEntries(scored, ({ entry }) =>
      entry.moods.some((m) => ["chill", "calm", "focus", "sleep", "dreamy", "warm"].includes(m)),
    ),
  );
  ctx.add(
    "energy-party",
    "Energy, workout & party",
    pickEntries(scored, ({ entry }) =>
      entry.moods.some((m) =>
        ["upbeat", "feel-good", "party", "energetic", "aggressive", "euphoric"].includes(m),
      ),
    ),
  );
  ctx.add(
    "after-dark",
    "After dark & moody",
    pickEntries(scored, ({ entry }) =>
      entry.moods.some((m) => ["dark", "nocturnal", "sad", "melancholic", "hypnotic"].includes(m)),
    ),
  );
  ctx.add(
    "seasonal",
    "Seasonal collections",
    pickEntries(scored, ({ entry }) => entry.archetype === "seasonal"),
  );
  return { name: "Moods & Moments", genres: ctx.moodTopics };
}

function buildEditorialMoodOrMoment(
  ctx: EditorialExploreContext,
  category: string,
): EditorialChannelResult | null {
  const isMood = category.startsWith("mood-");
  const key = isMood ? category.slice(5) : category.slice(7);
  const matches = pickEntries(ctx.v2.scored, ({ entry }) =>
    isMood ? entry.moods.includes(key) : entry.moments.includes(key),
  );
  if (!matches.length) return null;
  const name = isMood ? labelForMood(key) : labelForMoment(key);
  ctx.add("picks", isMood ? `${name} for you` : `${name} playlists`, matches);
  return {
    name,
    genres: ctx.moodTopics.filter((t) => t.id !== category).slice(0, 10),
    sample: matches[0],
  };
}

function buildEditorialScenesHub(ctx: EditorialExploreContext): EditorialChannelResult {
  const { scored } = ctx.v2;
  ctx.add(
    "micro-worlds",
    "Scenes & micro-worlds",
    pickEntries(scored, ({ entry }) => entry.archetype === "scene"),
  );
  ctx.add(
    "cities",
    "Cities & local scenes",
    pickEntries(scored, ({ entry }) => entry.archetype === "city"),
  );
  ctx.add(
    "movements",
    "Cultural movements & eras",
    pickEntries(scored, ({ entry }) => entry.archetype === "movement"),
  );
  ctx.add(
    "producers",
    "Behind the glass",
    pickEntries(scored, ({ entry }) => entry.archetype === "producer"),
  );
  ctx.add(
    "craft",
    "Instruments, screen & craft",
    pickEntries(scored, ({ entry }) => entry.archetype === "craft"),
  );
  ctx.add(
    "voices",
    "Voices & icons",
    pickEntries(scored, ({ entry }) => entry.archetype === "voices"),
  );
  return { name: "Scenes & Places", genres: ctx.channelTopics.slice(0, 10) };
}

function buildEditorialChannelPage(
  ctx: EditorialExploreContext,
  category: string,
): EditorialChannelResult | null {
  const chKey = category.slice(8);
  const ch = ctx.v2.index.channels.find((c) => c.key === chKey);
  if (!ch) return null;
  const inCh = ctx.v2.scored.filter(({ entry }) => entry.channels.includes(chKey));
  ctx.add(
    "picks",
    `${ch.name} scenes & moods`,
    pickEntries(
      inCh,
      ({ entry }) =>
        entry.tier <= 2 && ["scene", "mood", "moment", "voices", "craft"].includes(entry.archetype),
    ),
  );
  ctx.add(
    "fresh",
    `Fresh & trending in ${ch.name}`,
    pickEntries(inCh, ({ entry }) => ["fresh", "now", "rising"].includes(entry.archetype)),
  );
  ctx.add(
    "labels",
    `${ch.name} labels & producers`,
    pickEntries(inCh, ({ entry }) => entry.archetype === "label" || entry.archetype === "producer"),
  );
  ctx.add(
    "movements",
    `${ch.name} movements & cities`,
    pickEntries(inCh, ({ entry }) => entry.archetype === "movement" || entry.archetype === "city"),
  );
  ctx.add(
    "vault",
    `${ch.name} essentials & decades`,
    pickEntries(inCh, ({ entry }) => entry.tier === 3),
  );
  return {
    name: ch.name,
    genre: chKey,
    genres: ctx.channelTopics.filter((t) => t.id !== category).slice(0, 10),
    sample: inCh[0]?.entry,
  };
}

function buildEditorialGenrePage(
  ctx: EditorialExploreContext,
  gKey: string,
): EditorialChannelResult | null {
  const normalized = genreKey(gKey);
  const inGenre = ctx.v2.scored.filter(
    ({ entry }) =>
      entry.genres.some((g) => g === gKey || genreKey(g) === normalized) ||
      entry.channels.includes(gKey),
  );
  if (!inGenre.length) return null;
  const chMatch = ctx.v2.index.channels.find((c) => c.key === gKey);
  const name = chMatch?.name ?? gKey.replaceAll("-", " ").replace(/\b\w/g, (c) => c.toUpperCase());
  ctx.add(
    "picks",
    `${name} curated`,
    pickEntries(inGenre, ({ entry }) => entry.tier <= 2),
  );
  ctx.add(
    "decades",
    `${name} through the years`,
    pickEntries(inGenre, ({ entry }) => Boolean(entry.decade || entry.archetype === "movement")),
  );
  ctx.add(
    "vault",
    `${name} essentials & deep cuts`,
    pickEntries(
      inGenre,
      ({ entry }) => entry.archetype === "essentials" || entry.archetype === "deep-cuts",
    ),
  );
  return { name, genre: gKey, genres: ctx.channelTopics.slice(0, 10), sample: inGenre[0]?.entry };
}

function buildEditorialDecadesHub(ctx: EditorialExploreContext): EditorialChannelResult {
  for (const d of ctx.decades) {
    const picks = pickEntries(
      ctx.v2.scored,
      ({ entry }) =>
        entry.decade === d.year ||
        Boolean(
          entry.era &&
          entry.era[0] <= d.year + 9 &&
          entry.era[1] >= d.year &&
          entry.archetype === "movement",
        ),
    );
    ctx.add(d.id, "The " + d.name, picks);
  }
  return { name: "Decades", genres: [] };
}

function buildEditorialDecadePage(
  ctx: EditorialExploreContext,
  category: string,
): EditorialChannelResult | null {
  const d = ctx.decades.find((item) => item.id === category);
  if (!d) return null;
  const movements = pickEntries(
    ctx.v2.scored,
    ({ entry }) =>
      entry.archetype === "movement" &&
      Boolean(entry.era && entry.era[0] <= d.year + 9 && entry.era[1] >= d.year),
  );
  ctx.add("movements", `${d.name} movements & scenes`, movements);
  const byGenre = pickEntries(ctx.v2.scored, ({ entry }) => entry.decade === d.year);
  ctx.add("picks", `${d.name} by genre`, byGenre);
  const years = pickEntries(ctx.v2.scored, ({ entry }) => yearDecade(entry) === d.year).sort(
    (a, b) => (a.year ?? 0) - (b.year ?? 0),
  );
  ctx.add("years", "Pick a year", years);
  return {
    name: "The " + d.name,
    decade: d.year,
    genres: [],
    sample: movements[0] ?? byGenre[0] ?? years[0],
  };
}

async function buildEditorialPlaylistPage(
  ctx: EditorialExploreContext,
  pid: string,
): Promise<EditorialChannelResult | null> {
  const entry = ctx.v2.index.get(pid);
  if (!entry) return null;
  const loaded = await ctx.v2.edition(entry).catch(() => null);
  const relatedEntries = (loaded?.relatedIds ?? [])
    .map((rid) => ctx.v2.index.get(rid))
    .filter((e): e is EditorialEntry => e !== undefined && e.id !== entry.id);
  if (relatedEntries.length) ctx.add("related", "Keep listening", relatedEntries);

  const channelPeers = pickEntries(
    ctx.v2.scored,
    ({ entry: other }) =>
      other.id !== entry.id &&
      !relatedEntries.some((r) => r.id === other.id) &&
      (other.channels.some((ch) => entry.channels.includes(ch)) ||
        other.moods.some((m) => entry.moods.includes(m))),
  );
  if (channelPeers.length) ctx.add("more", "More in this world", channelPeers.slice(0, 16));

  const genres = [
    ...entry.moods
      .map((m) => ctx.moodTopics.find((t) => t.id === `mood-${m}`))
      .filter((t): t is Topic => t !== undefined),
    ...entry.channels
      .map((ch) => ctx.channelTopics.find((t) => t.id === `channel-${ch}`))
      .filter((t): t is Topic => t !== undefined),
  ].slice(0, 6);
  return { name: entry.name, decade: entry.decade, genres };
}

const EXACT_EDITORIAL_RESOLVERS: Record<
  string,
  (ctx: EditorialExploreContext) => EditorialChannelResult
> = {
  home: buildEditorialHome,
  "for-you": () => ({ name: "Playlists for you", genres: [] }),
  moods: buildEditorialMoodsHub,
  scenes: buildEditorialScenesHub,
  labels: (ctx) => {
    const labels = pickEntries(ctx.v2.scored, ({ entry }) => entry.archetype === "label");
    ctx.add("picks", "Sound of the label", labels);
    return { name: "Record Labels", genres: ctx.channelTopics.slice(0, 10), sample: labels[0] };
  },
  decades: buildEditorialDecadesHub,
};

async function resolveEditorialCategory(
  ctx: EditorialExploreContext,
  category: string,
): Promise<EditorialChannelResult | null> {
  const exact = EXACT_EDITORIAL_RESOLVERS[category];
  if (exact) return exact(ctx);
  if (category.startsWith("mood-") || category.startsWith("moment-"))
    return buildEditorialMoodOrMoment(ctx, category);
  if (category.startsWith("channel-")) return buildEditorialChannelPage(ctx, category);
  if (category.startsWith("genre-")) return buildEditorialGenrePage(ctx, category.slice(6));
  if (category.startsWith("decade-")) return buildEditorialDecadePage(ctx, category);
  if (category.startsWith("playlist-")) return buildEditorialPlaylistPage(ctx, category.slice(9));
  return null;
}

export async function editorialLayout(
  v2: EditorialSelection,
  userId: number,
  category: string,
  section?: string,
) {
  const editorialCard = v2.card;
  const available = v2.scored.map(({ entry }) => entry);
  const decades = decadeTopics(available, editorialCard);
  const { channelTopics, moodTopics, sceneTopics, labelTopics } = editorialTopics(v2);
  const sections: Section[] = [];
  const add = (id: string, name: string, entries: EditorialEntry[], dedupeHome?: Set<string>) => {
    if ((section && section !== id) || !entries.length) return;
    const shown = section ? entries : entries.slice(0, RAIL_SIZE);
    if (dedupeHome && !section) {
      for (const e of shown.slice(0, 6)) dedupeHome.add(e.id);
    }
    sections.push({ id, name, total: entries.length, playlists: shown.map(editorialCard) });
  };
  const ctx: EditorialExploreContext = {
    v2,
    userId,
    section,
    decades,
    channelTopics,
    moodTopics,
    sections,
    add,
  };
  const resolved = await resolveEditorialCategory(ctx, category);
  if (!resolved) return null;

  return {
    name: resolved.name,
    genres: resolved.genres,
    ...(resolved.genre && { genre: resolved.genre }),
    ...(resolved.decade && { decade: resolved.decade }),
    sample: resolved.sample,
    genreCount: v2.index.channels.length,
    decades,
    moods: moodTopics,
    scenes: sceneTopics,
    labels: labelTopics,
    hasEditorialCatalog: true,
    sections,
  };
}
