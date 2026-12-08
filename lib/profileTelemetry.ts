export type ProfileRange = "30d" | "6m" | "all";

export type PoolStats = {
  version: number;
  artists: {
    total: number;
    medianListeners: number;
    percentiles: { p: number; listeners: number }[];
    buckets: { min: number; max: number | null; share: number }[];
  };
  genres: { key: string; name: string; share: number }[];
  decades: { decade: number; share: number }[];
};

export type GenreArtist = {
  name: string;
  mbid?: string | null;
  artworkUrl?: string;
};

export type GenreLift<Artist extends GenreArtist = GenreArtist> = {
  key: string;
  name: string;
  userShare: number;
  poolShare: number | null;
  lift: number | null;
  artists?: Artist[];
};

export type TasteOverlap = {
  matchPct: number;
  sharedArtists: string[];
  sharedGenres: string[];
  unheardArtists: { name: string; mbid?: string | null; plays: number }[];
};

const norm = (value: string) => value.trim().toLowerCase();
const canonicalGenreKey = (value: string) =>
  value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");

function interpolatePercentile(
  medianListeners: number,
  points: { p: number; listeners: number }[],
) {
  const logVal = Math.log10(medianListeners);
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    if (!prev || !curr || medianListeners > curr.listeners) continue;
    const logPrev = Math.log10(Math.max(1, prev.listeners));
    const logCurr = Math.log10(Math.max(1, curr.listeners));
    const t = logCurr > logPrev ? (logVal - logPrev) / (logCurr - logPrev) : 0;
    return Math.max(1, Math.min(99, Math.round(prev.p + t * (curr.p - prev.p))));
  }
  return null;
}

export function computeObscurityPercentile(
  medianListeners: number,
  pool: PoolStats | null | undefined,
): number | null {
  if (!pool || !Number.isFinite(medianListeners) || medianListeners <= 0) return null;
  const points = [...pool.artists.percentiles]
    .filter((pt) => pt.listeners > 0)
    .sort((a, b) => a.p - b.p);
  const first = points[0];
  const last = points[points.length - 1];
  if (!first || !last) return null;
  if (medianListeners <= first.listeners) return Math.max(1, Math.round(first.p));
  if (medianListeners >= last.listeners) return Math.min(99, Math.round(last.p));
  return interpolatePercentile(medianListeners, points);
}

export function computeGenreLift<Artist extends GenreArtist = GenreArtist>(
  userGenres: { key: string; name: string; share: number; artists?: Artist[] }[],
  pool: PoolStats | null | undefined,
  limit = 6,
): GenreLift<Artist>[] {
  if (!userGenres.length) return [];
  const poolMap = new Map<string, number>();
  for (const g of pool?.genres ?? []) {
    const key = canonicalGenreKey(g.key || g.name);
    if (key) poolMap.set(key, (poolMap.get(key) ?? 0) + g.share);
  }
  const rows: GenreLift<Artist>[] = userGenres
    .filter((g) => g.share > 0)
    .map((g) => {
      const poolShare = poolMap.get(canonicalGenreKey(g.key || g.name)) ?? null;
      const lift = poolShare && poolShare > 0 ? g.share / poolShare : null;
      return {
        key: g.key,
        name: g.name,
        userShare: g.share,
        poolShare,
        lift,
        ...(g.artists?.length && { artists: g.artists }),
      };
    });
  if (!poolMap.size) {
    return rows.sort((a, b) => b.userShare - a.userShare).slice(0, limit);
  }
  const significant = rows.filter((r) => r.userShare >= 0.03);
  const base = significant.length >= 3 ? significant : rows;
  return base
    .sort((a, b) => (b.lift ?? 0) - (a.lift ?? 0) || b.userShare - a.userShare)
    .slice(0, limit);
}

type OverlapSource = {
  artists: { name: string; mbid?: string | null; plays: number }[];
  stats?: {
    genres?: { key: string; name: string; share: number }[];
  } | null;
};

const indexGenres = (source: OverlapSource) =>
  new Map(
    (source.stats?.genres ?? []).flatMap((g) => {
      const key = canonicalGenreKey(g.key || g.name);
      return key ? [[key, g] as const] : [];
    }),
  );

function computeGenreCosine(
  viewerGenres: Map<string, { name: string; share: number }>,
  friendGenres: Map<string, { name: string; share: number }>,
) {
  const sharedGenres: string[] = [];
  if (!viewerGenres.size || !friendGenres.size) return { genreCosine: 0, sharedGenres };
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (const g of viewerGenres.values()) magA += g.share * g.share;
  for (const [key, g] of friendGenres) {
    magB += g.share * g.share;
    const other = viewerGenres.get(key);
    if (!other) continue;
    dot += g.share * other.share;
    sharedGenres.push(g.name);
  }
  const genreCosine = magA > 0 && magB > 0 ? dot / (Math.sqrt(magA) * Math.sqrt(magB)) : 0;
  return { genreCosine, sharedGenres };
}

function compareOverlapArtists(viewer: OverlapSource, friend: OverlapSource) {
  const viewerArtists = new Set(viewer.artists.map((a) => norm(a.name)).filter(Boolean));
  const sharedArtists: string[] = [];
  const unheardArtists: { name: string; mbid?: string | null; plays: number }[] = [];
  for (const a of friend.artists) {
    const key = norm(a.name);
    if (!key) continue;
    if (viewerArtists.has(key)) sharedArtists.push(a.name);
    else unheardArtists.push({ name: a.name, mbid: a.mbid, plays: a.plays });
  }
  const denom = Math.max(1, Math.min(viewerArtists.size, friend.artists.length));
  return { sharedArtists, unheardArtists, artistOverlap: sharedArtists.length / denom };
}

const hasOverlapSignal = (source: OverlapSource) =>
  source.artists.length > 0 || Boolean(source.stats?.genres?.length);

export function computeTasteOverlap(
  viewer: OverlapSource | null | undefined,
  friend: OverlapSource | null | undefined,
): TasteOverlap | null {
  if (!viewer || !friend || !hasOverlapSignal(viewer) || !hasOverlapSignal(friend)) return null;
  const { sharedArtists, unheardArtists, artistOverlap } = compareOverlapArtists(viewer, friend);
  const viewerGenres = indexGenres(viewer);
  const friendGenres = indexGenres(friend);
  const { genreCosine, sharedGenres } = computeGenreCosine(viewerGenres, friendGenres);
  const combined =
    viewerGenres.size && friendGenres.size
      ? genreCosine * 0.65 + artistOverlap * 0.35
      : artistOverlap;
  return {
    matchPct: Math.max(0, Math.min(99, Math.round(combined * 100))),
    sharedArtists: sharedArtists.slice(0, 5),
    sharedGenres: sharedGenres.slice(0, 3),
    unheardArtists: unheardArtists.slice(0, 3),
  };
}
