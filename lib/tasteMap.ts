import * as v from "valibot";
import { artistProbeKeys, matchesArtistKeys, type ArtistMatchFields } from "./artistMatch.ts";
import type { DiscoveryRecommendation } from "./recommendationPipeline.ts";

const DEEPER_NOVELTY = 18;
// High enough that variety in genres and seeds reorders close matches without burying them.
const TOP_SCORE = 500;
const MAX_NOVELTY = 30;
const FAMOUS_ARTISTS = 100;
const SEEDS_TO_EXPLAIN = 100;
const SEEDS_PER_PICK = 4;
const MIN_KNOWN_SHARE = 0.25;
// Artists played once or twice fit well, but left alone they take over a page meant for new ones.
const TRIED_SHARE = 0.65;

const tasteMapSchema = v.object({
  version: v.literal(1),
  recentShare: v.optional(v.boolean(), false),
  dims: v.pipe(v.number(), v.integer(), v.minValue(1)),
  ids: v.string(),
  names: v.array(v.string()),
  images: v.array(v.nullable(v.string())),
  genres: v.array(v.string()),
  tags: v.array(v.array(v.number())),
  pull: v.string(),
  rank: v.string(),
  vectors: v.string(),
  // Maps published before January 2027 have no songs.
  songs: v.optional(
    v.object({
      dims: v.pipe(v.number(), v.integer(), v.minValue(1)),
      ids: v.string(),
      artists: v.string(),
      pull: v.string(),
      rank: v.string(),
      vectors: v.string(),
    }),
  ),
});

type TasteMapFile = v.InferOutput<typeof tasteMapSchema>;

type SongMap = {
  dims: number;
  rows: Map<string, number>;
  /** The row of each song's artist in the artist lists. */
  artists: Int32Array;
  pull: Float32Array;
  rank: Float32Array;
  vectors: Int8Array;
};

export type TasteMap = {
  recentShare: boolean;
  dims: number;
  ids: string[];
  names: string[];
  images: (string | null)[];
  tags: string[][];
  pull: Float32Array;
  rank: Float32Array;
  vectors: Int8Array;
  rows: Map<string, number>;
  songs: SongMap | null;
};

export type TasteArtist = {
  artistName: string;
  mbid: string | null;
  source: string;
  weight: number;
};

const decode = (value: string) => Uint8Array.fromBase64(value);

function decodeIds(value: string) {
  const hex = decode(value).toHex();
  return Array.from({ length: hex.length / 32 }, (_, row) => {
    const id = hex.slice(row * 32, row * 32 + 32);
    return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
  });
}

function parseSongs(file: TasteMapFile["songs"], artistCount: number): SongMap | null {
  if (!file) return null;
  const songs = {
    dims: file.dims,
    rows: new Map(decodeIds(file.ids).map((id, row) => [id, row])),
    artists: new Int32Array(decode(file.artists).buffer),
    pull: new Float32Array(decode(file.pull).buffer),
    rank: new Float32Array(decode(file.rank).buffer),
    vectors: new Int8Array(decode(file.vectors).buffer),
  };
  const { size } = songs.rows;
  if (
    [songs.artists, songs.pull, songs.rank].some(({ length }) => length !== size) ||
    songs.vectors.length !== size * songs.dims ||
    songs.artists.some((row) => row >= artistCount)
  ) {
    throw new Error("The song map is incomplete");
  }
  return songs;
}

export function parseTasteMap(value: unknown): TasteMap {
  const file = v.parse(tasteMapSchema, value);
  const ids = decodeIds(file.ids);
  const genres = file.genres.map((genre) => genre.trim().toLowerCase().replaceAll("-", " "));
  const map = {
    recentShare: file.recentShare,
    dims: file.dims,
    ids,
    names: file.names,
    images: file.images,
    tags: file.tags.map((tags) => tags.flatMap((tag) => genres[tag] ?? [])),
    pull: new Float32Array(decode(file.pull).buffer),
    rank: new Float32Array(decode(file.rank).buffer),
    vectors: new Int8Array(decode(file.vectors).buffer),
    rows: new Map<string, number>(),
    songs: parseSongs(file.songs, ids.length),
  };
  const columns = [map.names, map.images, map.tags, map.pull, map.rank];
  if (
    columns.some(({ length }) => length !== ids.length) ||
    map.vectors.length !== ids.length * map.dims
  ) {
    throw new Error("The taste map is incomplete");
  }
  // The most-listened artist of a name comes first and keeps it.
  for (const [row, mbid] of ids.entries()) {
    map.rows.set(`mbid:${mbid}`, row);
    const name = `name:${map.names[row]?.trim().toLowerCase()}`;
    if (!map.rows.has(name)) map.rows.set(name, row);
  }
  return map;
}

/** Recent plays count for more, so picks follow what someone is into now. */
export const tasteWeight = (plays: number, recentPlays = 0) =>
  Math.log1p(Math.max(0, plays)) + 6 * Math.log1p(Math.max(0, recentPlays));

/** Let new interests compete with a long listening history, including artists outside the map. */
export function discoveryWeights(artists: readonly { plays: number; recent: number }[]) {
  let history = 0;
  let interest = 0;
  const signals = artists.map(({ plays, recent }) => {
    const total = Math.log1p(Math.max(0, plays, recent));
    const month = Math.log1p(Math.max(0, recent));
    const share = total ? (month * month) / total : 0;
    history += total;
    interest += share;
    return { total, share };
  });
  const boost = interest ? Math.min(96, Math.max(6, history / interest)) : 6;
  return signals.map(({ total, share }) => total + boost * share);
}

const findRow = (map: TasteMap, artist: ArtistMatchFields) => {
  for (const key of artistProbeKeys(artist)) {
    const row = map.rows.get(key);
    if (row !== undefined) return row;
  }
  return undefined;
};

function placeArtists(map: TasteMap, artists: TasteArtist[]) {
  const placed = new Map<number, TasteArtist>();
  let known = 0;
  let total = 0;
  for (const artist of artists) {
    total += artist.weight;
    const row = findRow(map, artist);
    if (row === undefined) continue;
    known += artist.weight;
    const current = placed.get(row);
    if (!current || artist.weight > current.weight) placed.set(row, artist);
  }
  if (!placed.size || known < total * MIN_KNOWN_SHARE) return null;
  return [...placed].sort((left, right) => right[1].weight - left[1].weight);
}

function tasteVector({ dims, vectors, pull }: TasteMap, placed: [number, TasteArtist][]) {
  const taste = new Float32Array(dims);
  for (const [row, { weight }] of placed) {
    const scale = weight * (pull[row] ?? 0);
    for (let dim = 0, at = row * dims; dim < dims; dim += 1, at += 1) {
      taste[dim] = (taste[dim] ?? 0) + scale * (vectors[at] ?? 0);
    }
  }
  return taste;
}

function scoreArtists(map: TasteMap, placed: [number, TasteArtist][]) {
  const { dims, vectors } = map;
  const taste = tasteVector(map, placed);
  // An artist always sits closest to themselves, which says nothing about how well they fit.
  const own = new Map(
    placed.map(([row, { weight }]) => [row, weight * (map.pull[row] ?? 0) * dot(map, row, row)]),
  );
  return map.rank.map((rank, row) => {
    let sum = 0;
    for (let dim = 0, at = row * dims; dim < dims; dim += 1, at += 1) {
      sum += (taste[dim] ?? 0) * (vectors[at] ?? 0);
    }
    const itself = own.get(row);
    return itself === undefined ? sum * rank : (sum - itself) * rank * TRIED_SHARE;
  });
}

function dot({ dims, vectors }: TasteMap, left: number, right: number) {
  let sum = 0;
  for (let dim = 0, a = left * dims, b = right * dims; dim < dims; dim += 1, a += 1, b += 1) {
    sum += (vectors[a] ?? 0) * (vectors[b] ?? 0);
  }
  return sum;
}

function explain(map: TasteMap, placed: [number, TasteArtist][], pick: number) {
  return placed
    .slice(0, SEEDS_TO_EXPLAIN)
    .flatMap(([row, artist]) => {
      const share = row === pick ? 0 : artist.weight * (map.pull[row] ?? 0) * dot(map, row, pick);
      return share > 0 ? [{ artist, share }] : [];
    })
    .sort((left, right) => right.share - left.share)
    .slice(0, SEEDS_PER_PICK)
    .map(({ artist }) => artist);
}

/** Rows are ordered by listeners, so a later row is a lesser-known artist. */
const rarity = (row: number, count: number) =>
  row < FAMOUS_ARTISTS || count <= FAMOUS_ARTISTS
    ? 0
    : (MAX_NOVELTY * Math.log(row / FAMOUS_ARTISTS)) / Math.log(count / FAMOUS_ARTISTS);

function toRecommendation(
  map: TasteMap,
  row: number,
  { seeds, score, genres }: { seeds: TasteArtist[]; score: number; genres: ReadonlySet<string> },
): DiscoveryRecommendation {
  const id = map.ids[row] ?? null;
  const tags = map.tags[row] ?? [];
  const scoreSimilarity = Math.round(score);
  const scoreNovelty = Math.round(rarity(row, map.ids.length));
  const scoreTotal = scoreSimilarity + scoreNovelty;
  const sources = [...new Set(seeds.map(({ source }) => source))];
  return {
    id,
    navigateTo: id,
    name: map.names[row] ?? "",
    type: "Artist",
    image: map.images[row] ?? null,
    tags,
    matchedTags: tags.filter((tag) => genres.has(tag)).slice(0, 4),
    supportingSeeds: seeds.map(({ artistName, source, weight }) => ({
      artistName,
      source,
      weight,
    })),
    sourceArtists: seeds.map(({ artistName }) => artistName),
    sourceTypes: sources,
    sourceMix: sources,
    seedCount: seeds.length,
    scoreSimilarity,
    scoreNovelty,
    scoreTotal,
    score: scoreTotal,
    discoveryTier: scoreNovelty >= DEEPER_NOVELTY ? "deeper" : "balanced",
    candidateTagsHydrated: true,
    tagSource: "artist",
  };
}

/** The artists closest to what someone plays, or null when the map knows too little of it. */
export function recommendFromTasteMap(
  map: TasteMap,
  artists: TasteArtist[],
  {
    excludedKeys,
    topGenres,
    limit,
  }: { excludedKeys: ReadonlySet<string>; topGenres: readonly string[]; limit: number },
): DiscoveryRecommendation[] | null {
  const placed = placeArtists(map, artists);
  if (!placed) return null;
  const scores = scoreArtists(map, placed);
  const scoreOf = (row: number) => scores[row] ?? 0;
  const order = Uint32Array.from(scores.keys()).sort(
    (left, right) => scoreOf(right) - scoreOf(left),
  );
  const picks: number[] = [];
  for (const row of order) {
    if (picks.length >= limit || scoreOf(row) <= 0) break;
    const artist = { mbid: map.ids[row], name: map.names[row] };
    if (!matchesArtistKeys(artist, excludedKeys)) picks.push(row);
  }
  const best = scoreOf(picks[0] ?? 0);
  const genres = new Set(topGenres);
  return picks.map((row) =>
    toRecommendation(map, row, {
      seeds: explain(map, placed, row),
      score: (TOP_SCORE * scoreOf(row)) / best,
      genres,
    }),
  );
}

export type SongFit = (recordingId: string | null | undefined) => number | undefined;

/**
 * How well songs suit someone, from the artists they play. The scale is the same for everyone.
 * Undefined for a song that isn't on the map, and null when the map knows too little of them.
 */
export function songFitFromTasteMap(map: TasteMap, artists: TasteArtist[]): SongFit | null {
  const { songs } = map;
  const placed = songs && placeArtists(map, artists);
  if (!placed) return null;
  const { dims, rows, pull, rank, vectors } = songs;
  const weights = new Map(placed.map(([row, { weight }]) => [row, weight]));
  const taste = new Float32Array(dims);
  for (const [song, artist] of songs.artists.entries()) {
    const scale = (weights.get(artist) ?? 0) * (pull[song] ?? 0);
    if (!scale) continue;
    for (let dim = 0, at = song * dims; dim < dims; dim += 1, at += 1) {
      taste[dim] = (taste[dim] ?? 0) + scale * (vectors[at] ?? 0);
    }
  }
  const scores = rank.map((boost, song) => {
    let sum = 0;
    for (let dim = 0, at = song * dims; dim < dims; dim += 1, at += 1) {
      sum += (taste[dim] ?? 0) * (vectors[at] ?? 0);
    }
    return sum * boost;
  });
  const mean = scores.reduce((sum, score) => sum + score, 0) / scores.length;
  const spread = Math.sqrt(
    scores.reduce((sum, score) => sum + (score - mean) ** 2, 0) / scores.length,
  );
  if (!spread) return null;
  return (recordingId) => {
    const score = scores[rows.get(recordingId ?? "") ?? -1];
    return score === undefined ? undefined : (score - mean) / spread;
  };
}
