import type { D1Database } from "@cloudflare/workers-types/index.ts";
import * as v from "valibot";
import { MBID_PATTERN } from "../../lib/mbid.ts";

const DEFAULT_TRACK_MS = 4 * 60_000;
const MAX_TRACK_MS = 30 * 60_000;
const TOP_LIMIT = 10;
const BLEND_LIMIT = 100;
const TOP_PLAYS_FRESH_MS = 7 * 86_400_000;

const text = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1),
  v.transform((value) => value.slice(0, 500)),
);
const plays = v.pipe(v.number(), v.integer(), v.minValue(1));
const count = v.pipe(v.number(), v.integer(), v.minValue(0));
const rate = v.pipe(v.number(), v.minValue(0), v.maxValue(1));
const mbid = v.nullish(v.pipe(v.string(), v.regex(MBID_PATTERN)));
const top = <Entries extends v.ObjectEntries>(entries: Entries) =>
  v.pipe(v.array(v.object({ ...entries, plays })), v.maxLength(TOP_LIMIT));
const obscurityArtistSchema = v.object({ name: text, listeners: count });
const obscuritySchema = v.object({
  medianListeners: count,
  sampledArtists: count,
  deepest: v.nullish(obscurityArtistSchema),
  mainstream: v.nullish(obscurityArtistSchema),
});

export const nowPlayingSchema = v.object({
  title: text,
  artist: text,
  album: v.nullish(text),
  albumMbid: mbid,
  durationMs: v.nullish(v.pipe(v.number(), v.integer(), v.minValue(1))),
});

export const topPlaysSchema = v.object({
  artists: top({ name: text, mbid }),
  albums: top({ title: text, artist: text, mbid }),
  tracks: top({ title: text, artist: text, mbid, albumMbid: mbid }),
  stats: v.nullish(
    v.object({
      plays: count,
      minutes: count,
      artists: count,
      hours: v.pipe(v.array(count), v.length(24)),
      uniqueTracks: v.optional(count),
      streakDays: v.optional(count),
      albumPlayRate: v.optional(rate),
      discoveryRate: v.optional(rate),
      heatmap: v.optional(v.pipe(v.array(count), v.length(168))),
      genres: v.optional(
        v.pipe(
          v.array(
            v.object({
              key: text,
              name: text,
              share: rate,
              artists: v.optional(v.pipe(v.array(v.object({ name: text, mbid })), v.maxLength(3))),
            }),
          ),
          v.maxLength(12),
        ),
      ),
      decades: v.optional(
        v.pipe(
          v.array(
            v.object({
              decade: v.pipe(v.number(), v.integer(), v.minValue(1900), v.maxValue(2100)),
              share: rate,
            }),
          ),
          v.maxLength(12),
        ),
      ),
      obscurity: v.optional(v.nullish(obscuritySchema)),
    }),
  ),
});

const blendTracksSchema = v.pipe(
  v.array(v.object({ title: text, artist: text })),
  v.maxLength(BLEND_LIMIT),
);

export const sharedTopPlaysSchema = v.object({
  ...topPlaysSchema.entries,
  blendTracks: v.optional(blendTracksSchema),
});

export const setNowPlaying = (
  db: D1Database,
  linkId: string,
  { title, artist, album, albumMbid, durationMs }: v.InferOutput<typeof nowPlayingSchema>,
  now = Date.now(),
) =>
  db
    .prepare(
      `INSERT INTO listening (link_id, now_playing, played_at, playing_until) VALUES (?, ?, ?, ?)
       ON CONFLICT (link_id) DO UPDATE SET
         now_playing = excluded.now_playing, played_at = excluded.played_at,
         playing_until = excluded.playing_until`,
    )
    .bind(
      linkId,
      JSON.stringify({ title, artist, album: album ?? null, ...(albumMbid && { albumMbid }) }),
      now,
      now + Math.min(durationMs ?? DEFAULT_TRACK_MS, MAX_TRACK_MS),
    )
    .run();

export const setTopPlays = (
  db: D1Database,
  linkId: string,
  { blendTracks, ...snapshot }: v.InferOutput<typeof sharedTopPlaysSchema>,
  now = Date.now(),
) =>
  db
    .prepare(
      `INSERT INTO listening (link_id, top_plays, top_plays_at, blend_tracks) VALUES (?, ?, ?, ?)
       ON CONFLICT (link_id) DO UPDATE SET
         top_plays = excluded.top_plays, top_plays_at = excluded.top_plays_at,
         blend_tracks = excluded.blend_tracks`,
    )
    .bind(linkId, JSON.stringify(snapshot), now, blendTracks ? JSON.stringify(blendTracks) : null)
    .run();

export const clearListening = (db: D1Database, linkId: string) =>
  db.prepare("DELETE FROM listening WHERE link_id = ?").bind(linkId).run();

type TopPlays = v.InferOutput<typeof topPlaysSchema>;
type Track = v.InferOutput<typeof storedNowPlaying>;
type Listening = {
  nowPlaying: Track | null;
  lastPlayed: (Track & { at: number }) | null;
  topPlays: TopPlays | null;
};
type ListeningRow = {
  handle: string;
  now_playing: string | null;
  played_at: number | null;
  playing_until: number | null;
  top_plays: string | null;
  top_plays_at: number | null;
};

const storedNowPlaying = v.object({
  title: v.string(),
  artist: v.string(),
  album: v.nullable(v.string()),
  albumMbid: v.optional(v.string()),
});

const stored = <Schema extends v.GenericSchema>(schema: Schema, json: string | null) => {
  try {
    const parsed = v.safeParse(schema, JSON.parse(json ?? "null"));
    return parsed.success ? parsed.output : null;
  } catch {
    return null;
  }
};

const sum = <Entry extends { plays: number }>(
  lists: Entry[][],
  key: (entry: Entry) => string,
  limit: number,
) => {
  const totals = new Map<string, Entry>();
  for (const entry of lists.flat()) {
    const seen = totals.get(key(entry));
    totals.set(key(entry), seen ? { ...seen, plays: seen.plays + entry.plays } : entry);
  }
  return [...totals.values()].sort((a, b) => b.plays - a.plays).slice(0, limit);
};

const lower = (...parts: string[]) => parts.map((part) => part.toLowerCase()).join("\u0000");

const weightedAverage = <Entry>(
  items: Entry[],
  value: (entry: Entry) => number | undefined,
  weight: (entry: Entry) => number,
) => {
  let sumValue = 0;
  let sumWeight = 0;
  for (const item of items) {
    const v = value(item);
    if (v === undefined) continue;
    const w = Math.max(1, weight(item));
    sumValue += v * w;
    sumWeight += w;
  }
  return sumWeight > 0 ? Math.round((sumValue / sumWeight) * 1000) / 1000 : undefined;
};

type NonNullStats = NonNullable<TopPlays["stats"]>;

type MergedGenre = {
  key: string;
  name: string;
  weight: number;
  artists: Map<string, { name: string; mbid?: string | null; score: number }>;
};

function mergeGenreArtists(
  target: MergedGenre["artists"],
  artists: { name: string; mbid?: string | null }[] | undefined,
  baseWeight: number,
) {
  if (!artists?.length) return;
  for (const [index, artist] of artists.entries()) {
    const key = artist.name.toLowerCase();
    const prev = target.get(key);
    const boost = baseWeight * (3 - Math.min(2, index));
    target.set(key, {
      name: prev?.name ?? artist.name,
      mbid: prev?.mbid ?? artist.mbid,
      score: (prev?.score ?? 0) + boost,
    });
  }
}

function mergeWeightedGenres(stats: NonNullStats[]) {
  const genreTotals = new Map<string, MergedGenre>();
  let genreWeight = 0;
  for (const each of stats) {
    if (!each.genres?.length) continue;
    const w = Math.max(1, each.plays);
    genreWeight += w;
    for (const genre of each.genres) {
      const entry: MergedGenre = genreTotals.get(genre.key) ?? {
        key: genre.key,
        name: genre.name,
        weight: 0,
        artists: new Map(),
      };
      const shareWeight = genre.share * w;
      entry.weight += shareWeight;
      mergeGenreArtists(entry.artists, genre.artists, shareWeight);
      genreTotals.set(genre.key, entry);
    }
  }
  if (genreWeight <= 0) return undefined;
  return [...genreTotals.values()]
    .map((entry) => {
      const artists = [...entry.artists.values()]
        .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
        .slice(0, 3)
        .map((artist) => ({ name: artist.name, ...(artist.mbid && { mbid: artist.mbid }) }));
      return {
        key: entry.key,
        name: entry.name,
        share: Math.round((entry.weight / genreWeight) * 10000) / 10000,
        ...(artists.length && { artists }),
      };
    })
    .sort((a, b) => b.share - a.share || a.key.localeCompare(b.key))
    .slice(0, 12);
}

function mergeWeightedDecades(stats: NonNullStats[]) {
  const decadeTotals = new Map<number, number>();
  let decadeWeight = 0;
  for (const each of stats) {
    if (!each.decades?.length) continue;
    const w = Math.max(1, each.plays);
    decadeWeight += w;
    for (const decade of each.decades) {
      decadeTotals.set(decade.decade, (decadeTotals.get(decade.decade) ?? 0) + decade.share * w);
    }
  }
  if (decadeWeight <= 0) return undefined;
  return [...decadeTotals.entries()]
    .map(([decade, weight]) => ({
      decade,
      share: Math.round((weight / decadeWeight) * 10000) / 10000,
    }))
    .sort((a, b) => a.decade - b.decade)
    .slice(0, 12);
}

function mergeObscurities(stats: NonNullStats[]) {
  const obscurities = stats.flatMap((each) =>
    each.obscurity ? [{ obscurity: each.obscurity, weight: Math.max(1, each.plays) }] : [],
  );
  if (!obscurities.length) return undefined;
  const ordered = [...obscurities].sort(
    (a, b) => a.obscurity.medianListeners - b.obscurity.medianListeners,
  );
  const totalWeight = ordered.reduce((acc, row) => acc + row.weight, 0);
  let cumulative = 0;
  let medianListeners = ordered[0]?.obscurity.medianListeners ?? 0;
  for (const row of ordered) {
    cumulative += row.weight;
    if (cumulative * 2 >= totalWeight) {
      medianListeners = row.obscurity.medianListeners;
      break;
    }
  }
  const deepest =
    obscurities
      .flatMap((row) => (row.obscurity.deepest ? [row.obscurity.deepest] : []))
      .sort((a, b) => a.listeners - b.listeners)[0] ?? null;
  const mainstreamCandidate =
    obscurities
      .flatMap((row) => {
        const candidate = row.obscurity.mainstream ?? row.obscurity.deepest;
        return candidate ? [candidate] : [];
      })
      .sort((a, b) => b.listeners - a.listeners)[0] ?? null;
  const mainstream =
    mainstreamCandidate && (!deepest || mainstreamCandidate.name !== deepest.name)
      ? mainstreamCandidate
      : null;
  return {
    medianListeners,
    sampledArtists: Math.max(...obscurities.map((row) => row.obscurity.sampledArtists)),
    deepest,
    mainstream,
  };
}

const mergeStats = (snapshots: TopPlays[]) => {
  const stats = snapshots.flatMap((top) => (top.stats ? [top.stats] : []));
  if (!stats.length) return null;
  const totalPlays = stats.reduce((total, each) => total + each.plays, 0);
  const heatmaps = stats.flatMap((each) => (each.heatmap ? [each.heatmap] : []));
  const uniqueTracks = stats.flatMap((each) =>
    each.uniqueTracks !== undefined ? [each.uniqueTracks] : [],
  );
  const streaks = stats.flatMap((each) => (each.streakDays !== undefined ? [each.streakDays] : []));
  const albumPlayRate = weightedAverage(
    stats,
    (each) => each.albumPlayRate,
    (each) => each.plays,
  );
  const discoveryRate = weightedAverage(
    stats,
    (each) => each.discoveryRate,
    (each) => each.plays,
  );
  const genres = mergeWeightedGenres(stats);
  const decades = mergeWeightedDecades(stats);
  const obscurity = mergeObscurities(stats);
  return {
    plays: totalPlays,
    minutes: stats.reduce((total, each) => total + each.minutes, 0),
    artists: Math.max(...stats.map((each) => each.artists)),
    hours: Array.from({ length: 24 }, (_, hour) =>
      stats.reduce((total, each) => total + (each.hours[hour] ?? 0), 0),
    ),
    ...(uniqueTracks.length && { uniqueTracks: Math.max(...uniqueTracks) }),
    ...(streaks.length && { streakDays: Math.max(...streaks) }),
    ...(albumPlayRate !== undefined && { albumPlayRate }),
    ...(discoveryRate !== undefined && { discoveryRate }),
    ...(heatmaps.length === stats.length && {
      heatmap: Array.from({ length: 168 }, (_, slot) =>
        heatmaps.reduce((total, each) => total + (each[slot] ?? 0), 0),
      ),
    }),
    ...(genres && { genres }),
    ...(decades && { decades }),
    ...(obscurity && { obscurity }),
  };
};

export function mergeTopPlays(snapshots: TopPlays[]): TopPlays | null {
  if (!snapshots.length) return null;
  return {
    stats: mergeStats(snapshots),
    artists: sum(
      snapshots.map((top) => top.artists),
      (entry) => lower(entry.name),
      5,
    ),
    albums: sum(
      snapshots.map((top) => top.albums),
      (entry) => lower(entry.artist, entry.title),
      5,
    ),
    tracks: sum(
      snapshots.map((top) => top.tracks),
      (entry) => lower(entry.artist, entry.title),
      TOP_LIMIT,
    ),
  };
}

function applyFriendListeningRow(
  entry: Omit<Listening, "topPlays"> & { until: number; snapshots: TopPlays[] },
  row: ListeningRow,
  now: number,
) {
  const playing = stored(storedNowPlaying, row.now_playing);
  if (playing) {
    const until = row.playing_until ?? 0;
    if (until > now && until > entry.until) {
      Object.assign(entry, { until, nowPlaying: playing });
    }
    const lastAt = entry.lastPlayed ? entry.lastPlayed.at : 0;
    if (row.played_at && row.played_at > lastAt) {
      entry.lastPlayed = { ...playing, at: row.played_at };
    }
  }
  const top =
    (row.top_plays_at ?? 0) > now - TOP_PLAYS_FRESH_MS && stored(topPlaysSchema, row.top_plays);
  if (top) entry.snapshots.push(top);
}

export async function friendsListening(db: D1Database, accountId: string, now = Date.now()) {
  const { results } = await db
    .prepare(
      `SELECT handles.handle, listening.now_playing, listening.played_at, listening.playing_until,
         listening.top_plays, listening.top_plays_at
       FROM friends AS asked
       JOIN friends AS back ON back.account_id = asked.friend_id AND back.friend_id = asked.account_id
       JOIN handles ON handles.account_id = asked.friend_id
       JOIN links ON links.account_id = asked.friend_id
       JOIN listening ON listening.link_id = links.id
       WHERE asked.account_id = ?1`,
    )
    .bind(accountId)
    .all<ListeningRow>();
  const byHandle = new Map<
    string,
    Omit<Listening, "topPlays"> & { until: number; snapshots: TopPlays[] }
  >();
  for (const row of results) {
    const entry = byHandle.get(row.handle) ?? {
      until: 0,
      nowPlaying: null,
      lastPlayed: null,
      snapshots: [],
    };
    applyFriendListeningRow(entry, row, now);
    byHandle.set(row.handle, entry);
  }
  return new Map(
    [...byHandle].map(([handle, { nowPlaying, lastPlayed, snapshots }]): [string, Listening] => [
      handle,
      { nowPlaying, lastPlayed, topPlays: mergeTopPlays(snapshots) },
    ]),
  );
}

export async function friendsBlendTracks(db: D1Database, accountId: string, now = Date.now()) {
  const { results } = await db
    .prepare(
      `SELECT handles.handle, listening.blend_tracks
       FROM friends AS asked
       JOIN friends AS back ON back.account_id = asked.friend_id AND back.friend_id = asked.account_id
       JOIN handles ON handles.account_id = asked.friend_id
       JOIN links ON links.account_id = asked.friend_id
       JOIN listening ON listening.link_id = links.id
       WHERE asked.account_id = ?1 AND listening.top_plays_at > ?2
         AND listening.blend_tracks IS NOT NULL
       ORDER BY handles.handle, listening.top_plays_at DESC`,
    )
    .bind(accountId, now - TOP_PLAYS_FRESH_MS)
    .all<{ handle: string; blend_tracks: string }>();
  const byHandle = new Map<string, v.InferOutput<typeof blendTracksSchema>[]>();
  for (const row of results) {
    const tracks = stored(blendTracksSchema, row.blend_tracks);
    if (tracks) byHandle.set(row.handle, [...(byHandle.get(row.handle) ?? []), tracks]);
  }
  return [...byHandle].map(([handle, lists]) => {
    const seen = new Set<string>();
    const tracks = [];
    for (
      let rank = 0;
      tracks.length < BLEND_LIMIT && lists.some((list) => rank < list.length);
      rank += 1
    ) {
      for (const track of lists.flatMap((list) => list[rank] ?? [])) {
        const key = lower(track.artist, track.title);
        if (tracks.length < BLEND_LIMIT && !seen.has(key)) {
          seen.add(key);
          tracks.push(track);
        }
      }
    }
    return { handle, tracks };
  });
}
