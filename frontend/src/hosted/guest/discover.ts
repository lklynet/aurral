import { Hono } from "hono";
import { hiddenArtistKeys } from "../../../../lib/discoveryFeedback.ts";
import { buildArtistMatchKeySet, matchesArtistKeys } from "../../../../lib/artistMatch.ts";
import { genreKey } from "../../../../lib/genreKey.ts";
import { similarScoreToMatch, type NormalizedArtist } from "../../../../lib/metadataMappers.ts";
import { isNewRelease, isUnreleased } from "../../../../lib/releaseDate.ts";
import {
  addRecommendationCandidate,
  discoveryArtist,
  finalizeRecommendationAccumulator,
  selectDiscoverySeeds,
  serveRecommendations,
  type DiscoveryRecommendation,
  type RecommendationAccumulator,
} from "../../../../lib/recommendationPipeline.ts";
import { artist, genre } from "./catalog.ts";
import { readGuest } from "./storage.ts";

const starters = ["pop", "hip-hop", "rock", "electronic"];

export function preferences() {
  const { feedback, favorites, playlists, blockedTags } = readGuest();
  const excludedKeys = hiddenArtistKeys(feedback);
  const saved = favorites.flatMap(({ item }) => {
    if (item.kind === "artist") return [{ id: item.id, name: item.name }];
    if (item.kind === "album" && item.artistId)
      return [{ id: item.artistId, name: item.artistName }];
    return [];
  });
  const liked = feedback.flatMap(({ artistId, artistName, action }) =>
    action === "more_like_this" && artistId && artistName
      ? [{ id: String(artistId), name: artistName }]
      : [],
  );
  const tracks = playlists.flatMap((p) => p.tracks).sort((a, b) => b.addedAt - a.addedAt);
  const playlistArtists = tracks.map((t) => ({ id: t.artistMbid, name: t.artistName }));
  const seeds = selectDiscoverySeeds({
    likedArtists: [...liked, ...saved],
    getLibraryArtists: () => playlistArtists,
    getStarterArtists: () => [],
    excludedKeys,
    limit: 3,
  });
  const hidden = buildArtistMatchKeySet([...liked, ...saved]);
  for (const key of excludedKeys) hidden.add(key);
  return {
    seeds,
    savedArtists: [...saved, ...playlistArtists],
    hidden,
    tags: new Set(blockedTags.map(genreKey)),
    feedback: feedback.map((entry) => ({
      ...entry,
      artistId: entry.artistId ? String(entry.artistId) : null,
    })),
  };
}

export async function seedArtists(seeds = preferences().seeds) {
  const results = await Promise.all(
    seeds.map((s) => (s.mbid ? artist(s.mbid).catch(() => null) : null)),
  );
  return results.filter((a) => a !== null);
}

function related(artists: NormalizedArtist[], prefs: ReturnType<typeof preferences>, position = 0) {
  const candidates: RecommendationAccumulator = new Map();
  for (const seed of artists) {
    for (const other of seed.similar) {
      addRecommendationCandidate(candidates, {
        seed: { artistName: seed.name, source: "similar" },
        candidate: {
          mbid: other.id,
          name: other.name,
          image: other.image,
          match: similarScoreToMatch(other.score),
        },
        existingArtistKeys: prefs.hidden,
        sourceTags: other.genres?.length ? other.genres : seed.genres,
      });
    }
  }
  const ranked = serveRecommendations(finalizeRecommendationAccumulator(candidates), {
    feedback: prefs.feedback,
    feedPosition: position,
  });
  return ranked
    .filter((a) => !a.tags?.some((tag) => prefs.tags.has(genreKey(tag))))
    .map(discoveryArtist);
}

export async function discover(prefs = preferences()) {
  const [artists, genres] = await Promise.all([
    seedArtists(prefs.seeds),
    Promise.allSettled(starters.filter((slug) => !prefs.tags.has(genreKey(slug))).map(genre)),
  ]);
  const popular = new Map<string, DiscoveryRecommendation>();
  for (const result of genres) {
    if (result.status !== "fulfilled") continue;
    const { artists: top, name } = result.value;
    for (const a of top.slice(0, 36)) {
      if (matchesArtistKeys(a, prefs.hidden)) continue;
      const found = popular.get(a.id);
      if (found) found.tags?.push(name);
      else popular.set(a.id, { ...a, tags: [name], matchedTags: [], sourceType: "charts" });
    }
  }
  const personal = related(artists, prefs);
  const seen = new Set(personal.map((a) => a.id));
  const globalTop = [...popular.values()]
    .sort((a, b) => (b.listeners ?? 0) - (a.listeners ?? 0))
    .map(discoveryArtist);
  const recommendations = [...personal, ...globalTop.filter((a) => !seen.has(a.id))];
  if (!recommendations.length && genres.some((g) => g.status === "rejected"))
    throw new Error("Catalog unavailable");
  const topGenres = [...new Set(recommendations.flatMap((a) => a.tags))].slice(0, 12);
  return {
    recommendations,
    globalTop,
    basedOn: artists.map(({ id, name }) => ({ id, name })),
    topGenres,
    topTags: topGenres,
    configured: true,
    recommendationQuality: "enriched",
    lastUpdated: new Date().toISOString(),
    discoveryRunId: artists.map((a) => a.id).join(",") || "popular",
  };
}

async function releases(upcoming = false) {
  const seen = new Set<string>();
  const items = (await seedArtists()).flatMap((a) =>
    a.albums.flatMap((group) => {
      const date = group.firstReleaseDate;
      if (!date || seen.has(group.id) || !(upcoming ? isUnreleased(date) : isNewRelease(date)))
        return [];
      seen.add(group.id);
      return [
        {
          id: group.id,
          artistId: a.id,
          artistMbid: a.id,
          artistName: a.name,
          releaseGroupMbid: group.id,
          albumName: group.title,
          title: group.title,
          releaseDate: date,
          coverUrl: group.cover,
          albumType: group.type,
          secondaryTypes: group.secondaryTypes,
          available: false,
          requested: false,
          trackCount: group.trackCount,
        },
      ];
    }),
  );
  return items.sort((a, b) => (upcoming ? 1 : -1) * a.releaseDate.localeCompare(b.releaseDate));
}

export const discovery = new Hono()
  .get("/discover", async (c) => c.json(await discover()))
  .get("/discover/explore", async (c) => {
    const ids = (c.req.query("seeds") ?? "").split(",").filter(Boolean).slice(0, 2);
    const artists = await Promise.all(ids.map(artist));
    return c.json({
      consumed: ids,
      recommendations: related(artists, preferences(), Number(c.req.query("position")) || 0),
    });
  })
  .get("/library/recent-releases", async (c) => c.json((await releases()).slice(0, 24)))
  .get("/library/releases", async (c) => {
    const { when, offset = "0", limit = "24" } = c.req.query();
    const all = await releases(when === "upcoming");
    const end = Number(offset) + Number(limit);
    return c.json({ releases: all.slice(Number(offset), end), hasMore: all.length > end });
  });
