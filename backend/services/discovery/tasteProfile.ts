import {
  artistMatchKeys,
  matchesArtistKeys,
  type ArtistMatchFields,
} from "../../../lib/artistMatch.ts";
import type { DiscoveryBasedOn } from "../../db/helpers/discovery.ts";
import { discoveryWeights, tasteWeight, type TasteArtist } from "../../../lib/tasteMap.ts";
import { getLibraryArtistNames } from "../libraryQueryService.ts";
import { getTopPlayedArtists } from "../playEventService.ts";
import { getTopSpotifyImportArtists } from "../spotify/spotifyImport.ts";
import { getTopFavoriteArtists } from "./favoriteArtists.ts";
import { buildWeightedTopList, canInheritTagsFromSeeds, getSeedTagMapKey } from "./helpers.ts";
import { getArtistTagLists } from "../musicDataSource/index.ts";
import { isKnownGenre } from "../musicGenres.ts";
import {
  applyHydratedCandidateTags,
  hasPersonalSeeds,
  type DiscoveryRecommendation,
  type DiscoverySeed,
} from "./recommendationPipeline.ts";

export type SourceHealth = { success: number; failure: number };
type ArtistTag = { name: string; count: number };

const TAGS_PER_ARTIST = 15;

const toArtistRef = (artist: ArtistMatchFields) => ({
  mbid: artist.mbid || artist.id || null,
  name: String(artist.artistName || artist.name || "").trim(),
});

const toGenreTags = (tags: ArtistTag[]) =>
  tags
    .map((tag) => ({ name: tag.name.replace(/-/g, " "), count: tag.count }))
    .filter((tag) => tag.name && isKnownGenre(tag.name))
    .slice(0, TAGS_PER_ARTIST);

export const fetchArtistGenreTags = async (
  artists: ArtistMatchFields[],
  sourceHealth: SourceHealth,
) => (await getArtistTagLists(artists.map(toArtistRef), { health: sourceHealth })).map(toGenreTags);

export const collectSeedTags = async (seeds: DiscoverySeed[], sourceHealth: SourceHealth) => {
  const tagWeights = new Map<string, number>();
  const tagMap = new Map<string, string[]>();
  const tagLists = await fetchArtistGenreTags(seeds, sourceHealth);

  seeds.forEach((seed, index) => {
    const tags = tagLists[index] ?? [];
    const tagMapKey = getSeedTagMapKey(seed);
    if (tagMapKey)
      tagMap.set(
        tagMapKey,
        tags.map((tag) => tag.name),
      );
    for (const tag of tags) {
      tagWeights.set(
        tag.name,
        (tagWeights.get(tag.name) || 0) + tag.count * Math.max(0.5, seed.weight || 1),
      );
    }
  });

  return { tagMap, tagWeights };
};

export const buildTagProfile = (tagWeights: Map<string, number> = new Map()) => {
  const profileTagWeights = new Map<string, number>();
  for (const [tag, weight] of tagWeights.entries()) {
    const normalized = String(tag || "")
      .trim()
      .toLowerCase();
    if (!normalized) continue;
    profileTagWeights.set(normalized, Number(weight || 0));
  }
  return {
    profileTagWeights,
    topGenres: buildWeightedTopList(tagWeights, 24),
  };
};

export const hydrateRecommendationCandidateTags = async ({
  recommendations = [],
  sourceHealth,
  profileTagWeights,
  limit,
  depth = 1,
}: {
  recommendations?: DiscoveryRecommendation[];
  sourceHealth: SourceHealth;
  profileTagWeights: Map<string, number>;
  limit: number;
  depth?: number;
}) => {
  const items: DiscoveryRecommendation[] = Array.isArray(recommendations)
    ? [...recommendations]
    : [];
  const hydrationLimit = Math.min(items.length, Math.max(0, Number(limit) || 0));
  const options = { tagAffinityMultiplier: depth >= 2 ? 0.55 : 1 };
  const pending: { index: number; item: DiscoveryRecommendation }[] = [];

  for (const [index, item] of items.slice(0, hydrationLimit).entries()) {
    if (canInheritTagsFromSeeds(item)) {
      items[index] = applyHydratedCandidateTags(item, item.tags, profileTagWeights, {
        ...options,
        source: "inherited",
      });
    } else {
      pending.push({ index, item });
    }
  }

  const tagLists = await fetchArtistGenreTags(
    pending.map(({ item }) => item),
    sourceHealth,
  );
  pending.forEach(({ index, item }, listIndex) => {
    items[index] = applyHydratedCandidateTags(
      item,
      (tagLists[listIndex] ?? []).map((tag) => tag.name),
      profileTagWeights,
      options,
    );
  });

  return items;
};

const TASTE_ARTISTS = 10_000;
const RECENT_MS = 30 * 24 * 60 * 60 * 1000;
const KNOWN_PLAYS = 3;
// A favorite or a liked pick shapes taste about as much as this many plays.
const FAVORITE_PLAYS = 20;
const LIKED_PLAYS = 5;

export type TasteListening = {
  artistName: string;
  mbid: string | null;
  playcount: number;
  source: string;
};

type StoredTaste = {
  externalHistory: TasteListening[];
  allTimeHistory: TasteListening[];
  likedArtists: { artistName: string | null; mbid: string | null }[];
  excludedKeys: ReadonlySet<string>;
};

function weighArtists(
  userId: number,
  { externalHistory, allTimeHistory, likedArtists, excludedKeys }: StoredTaste,
  recentShare = false,
): TasteArtist[] {
  const artists = new Map<
    string,
    Omit<TasteArtist, "weight"> & { plays: number; recent: number }
  >();
  const add = (
    source: string,
    list: { artistName: string; mbid?: string | null; playcount: number }[],
    counts: (playcount: number) => { plays: number; recent: number },
  ) => {
    for (const { artistName, mbid = null, playcount } of list) {
      if (!artistName || matchesArtistKeys({ artistName, mbid }, excludedKeys)) continue;
      const key = (mbid || artistName).toLowerCase();
      const { plays, recent } = counts(playcount);
      const current = artists.get(key) ?? { artistName, mbid, source, plays: 0, recent: 0 };
      current.plays = Math.max(current.plays, plays);
      current.recent = Math.max(current.recent, recent);
      artists.set(key, current);
    }
  };
  const allTime = (plays: number) => ({ plays, recent: 0 });
  const thisMonth = (plays: number) => ({ plays, recent: plays });
  add(
    "local",
    getTopPlayedArtists(userId, { limit: TASTE_ARTISTS, since: Date.now() - RECENT_MS }),
    thisMonth,
  );
  add("local", getTopPlayedArtists(userId, { limit: TASTE_ARTISTS }), allTime);
  for (const listen of externalHistory) add(listen.source, [listen], thisMonth);
  for (const listen of allTimeHistory) add(listen.source, [listen], allTime);
  add("spotify", getTopSpotifyImportArtists(userId, TASTE_ARTISTS), allTime);
  add("favorites", getTopFavoriteArtists(userId, TASTE_ARTISTS), (count) =>
    allTime(count * FAVORITE_PLAYS),
  );
  add(
    "feedback",
    likedArtists.map(({ artistName, mbid }) => ({
      artistName: artistName ?? "",
      mbid,
      playcount: LIKED_PLAYS,
    })),
    thisMonth,
  );
  const entries = [...artists.values()];
  const weights = recentShare ? discoveryWeights(entries) : null;
  return entries.map(({ plays, recent, ...artist }, i) => ({
    ...artist,
    weight: weights?.[i] ?? tasteWeight(plays, recent),
  }));
}

/** Everything that says what someone likes, and the artists they already know. */
export function collectTasteArtists(
  userId: number,
  {
    seeds,
    recentShare,
    ...stored
  }: StoredTaste & { seeds: DiscoverySeed[]; recentShare?: boolean },
) {
  if (!hasPersonalSeeds(seeds)) {
    const owned = seeds.some(({ source }) => source === "library") ? getLibraryArtistNames() : [];
    const artists: TasteArtist[] = [
      ...seeds,
      ...owned.map(({ name, mbid }) => ({ artistName: name, mbid, source: "library" })),
    ]
      .filter((artist) => !matchesArtistKeys(artist, stored.excludedKeys))
      .map(({ artistName, mbid, source }) => ({ artistName, mbid, source, weight: 1 }));
    return { artists, known: artists };
  }
  return {
    artists: weighArtists(userId, stored, recentShare),
    known: [
      ...seeds,
      ...stored.externalHistory,
      ...stored.allTimeHistory.filter(({ playcount }) => playcount >= KNOWN_PLAYS),
    ],
  };
}

/** The artists someone listens to and how much, from what this server has stored. */
export function getListeningArtists(userId: number, basedOn: DiscoveryBasedOn[]): TasteArtist[] {
  // Stands in for plays on a linked account, whose saved history is too big to read every time.
  const externalHistory = basedOn.flatMap(({ name, artistName = name, id = null, source = "" }) =>
    artistName && hasPersonalSeeds([{ source }])
      ? [{ artistName, mbid: id, source, playcount: LIKED_PLAYS }]
      : [],
  );
  return weighArtists(userId, {
    externalHistory,
    allTimeHistory: [],
    likedArtists: [],
    excludedKeys: new Set(),
  });
}

/** The same, by match key. */
export function getListeningWeights(userId: number, basedOn: DiscoveryBasedOn[]) {
  const weights = new Map<string, number>();
  for (const { artistName, mbid, weight } of getListeningArtists(userId, basedOn)) {
    for (const key of artistMatchKeys({ artistName, mbid })) {
      weights.set(key, Math.max(weight, weights.get(key) ?? 0));
    }
  }
  return weights;
}
