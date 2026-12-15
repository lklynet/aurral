import { at } from "../audioProfiles/at.ts";
import { distance, featureDistance, tempoCost, normalize, type Profile } from "./profile.ts";

export type Song = Profile & {
  id: number;
  duration: number | null;
  artist: string;
  year: number;
  tags: Map<string, number>;
};

const NEAREST = 32;
const MAX_DISTANCE = 0.78;
const MIN_SONGS = 10;
const MAX_SONGS = 15;

type Link = { song: Song; cost: number };
type Graph = Map<Song, Set<Song>>;
type Group = { songs: Song[]; mean: number; score: number };
type Rest = () => Promise<void>;

function offer(links: Link[], song: Song, cost: number) {
  const cutoff = links[NEAREST - 1]?.cost ?? MAX_DISTANCE;
  if (cost >= cutoff) return cutoff;
  let i = links.length;
  while (i > 0 && at(links, i - 1).cost > cost) i--;
  links.splice(i, 0, { song, cost });
  if (links.length > NEAREST) links.pop();
  return links[NEAREST - 1]?.cost ?? MAX_DISTANCE;
}

async function neighbors(songs: Song[], rest: Rest) {
  const lists = songs.map((): Link[] => []);
  const cutoff = new Float64Array(songs.length).fill(MAX_DISTANCE);
  const tempo = Float64Array.from(songs, (s) => Math.log2(s.bpm));
  for (const [i, a] of songs.entries()) {
    const left = at(lists, i);
    const logTempo = tempo[i] ?? 0;
    for (let j = i + 1; j < songs.length; j++) {
      const limit = Math.max(cutoff[i] ?? 0, cutoff[j] ?? 0);
      const penalty = tempoCost(Math.abs(logTempo - (tempo[j] ?? 0)));
      if (penalty >= limit) continue;
      const b = at(songs, j);
      const cost = featureDistance(a.features, b.features, penalty, limit);
      if (cost >= limit || a.artist === b.artist) continue;
      cutoff[i] = offer(left, b, cost);
      cutoff[j] = offer(at(lists, j), a, cost);
    }
    if (i % 4 === 0) await rest();
  }
  return mutual(songs, lists);
}

function mutual(songs: Song[], lists: Link[][]) {
  const graph: Graph = new Map();
  for (const [i, song] of songs.entries())
    graph.set(song, new Set(at(lists, i).map((link) => link.song)));
  for (const [song, peers] of graph)
    for (const peer of peers) if (!graph.get(peer)?.has(song)) peers.delete(peer);
  return graph;
}

function grow(seed: Song, peers: Set<Song>, graph: Graph) {
  const songs = [seed];
  const artists = new Set([seed.artist]);
  const options = [...peers].map((song) => ({ song, near: graph.get(song), links: 0, sum: 0 }));
  let total = 0;
  let links = 0;
  while (songs.length < MAX_SONGS) {
    const last = at(songs, songs.length - 1);
    let best;
    let lowest = Infinity;
    for (const option of options) {
      if (artists.has(option.song.artist)) continue;
      option.sum += distance(last, option.song);
      if (option.near?.has(last)) option.links++;
      if (option.links < songs.length * 0.55) continue;
      const cost =
        (option.sum - 0.25 * option.links) / songs.length - 0.002 * (option.near?.size ?? 0);
      if (cost < lowest) {
        best = option;
        lowest = cost;
      }
    }
    if (!best) break;
    songs.push(best.song);
    artists.add(best.song.artist);
    total += best.sum;
    links += best.links;
  }
  return scoreGroup(songs, total, links);
}

function scoreGroup(songs: Song[], total: number, links: number) {
  if (songs.length < MIN_SONGS) return;
  const pairs = (songs.length * (songs.length - 1)) / 2;
  const mean = total / pairs;
  const density = links / pairs;
  if (mean > 0.65 || density < 0.7) return;
  return { songs, mean, score: mean + 0.45 * (1 - density) - 0.012 * songs.length };
}

function overlaps(a: Group, b: Group) {
  if (a.songs.some((song) => b.songs.includes(song))) return true;
  if (a.songs.filter((song) => b.songs.some((other) => song.artist === other.artist)).length > 2)
    return true;
  let total = 0;
  const bound = 1.23 * Math.max(a.mean, b.mean) * a.songs.length * b.songs.length;
  for (const song of a.songs) {
    for (const other of b.songs) total += distance(song, other);
    if (total >= bound) return false;
  }
  return true;
}

function sequence(group: Song[]) {
  const central = new Map(
    group.map((song) => [
      song,
      group.reduce((sum, other) => sum + distance(song, other), 0) / group.length,
    ]),
  );
  const paths = group.map((start) => {
    const songs = [start];
    const rest = new Set(group);
    rest.delete(start);
    let cost = central.get(start) ?? 0;
    let last = start;
    while (rest.size) {
      let best = Infinity;
      let next = start;
      for (const song of rest) {
        const step = distance(last, song) + 0.45 * (central.get(song) ?? 0);
        if (step < best) {
          best = step;
          next = song;
        }
      }
      rest.delete(next);
      songs.push(next);
      cost += best;
      last = next;
    }
    return { cost, songs };
  });
  return at(
    paths.sort((a, b) => a.cost - b.cost),
    0,
  ).songs;
}

export async function groupSongs(songs: Song[], rest: Rest) {
  normalize(songs);
  const playable = songs.filter(
    (s) => !s.duration || (s.duration >= 100000 && s.duration <= 480000),
  );
  const graph = await neighbors(playable, rest);
  const candidates: Group[] = [];
  let count = 0;
  for (const [seed, peers] of graph) {
    if (peers.size < MIN_SONGS - 1) continue;
    const group = grow(seed, peers, graph);
    if (group) candidates.push(group);
    if (++count % 64 === 0) await rest();
  }
  const groups: Group[] = [];
  for (const group of candidates.sort((a, b) => a.score - b.score)) {
    if (groups.some((prior) => overlaps(group, prior))) continue;
    groups.push(group);
    if (groups.length === 48) break;
    await rest();
  }
  return groups.map((g) => sequence(g.songs));
}
