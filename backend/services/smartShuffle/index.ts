import { at } from "./at.ts";
import { audioAnalysisEnabled } from "../../config/apiContract.ts";
import { db } from "../../config/db-sqlite.ts";
import type { ShuffleLinksRow, LibraryMediaFilesRow } from "../../db/rows.ts";
import { smartShuffleQueue } from "../jobs/queues.ts";
import { pendingGroups } from "../soundGroups/store.ts";
import { toQueueTracks } from "../queueTracks.ts";

const pending = db.prepare<[], { count: number }>(
  "SELECT count(*) AS count FROM shuffle_songs WHERE bpm IS NULL",
);
const hasPending = db.prepare("SELECT 1 FROM shuffle_songs WHERE bpm IS NULL LIMIT 1");

export type AnalysisSchedule = { delayMs: number; waitingForResources?: boolean };

export function scheduleShuffleIndex(
  { delayMs, waitingForResources }: AnalysisSchedule = { delayMs: 60_000 },
) {
  if (audioAnalysisEnabled && (hasPending.get() || pendingGroups(false))) {
    smartShuffleQueue.enqueue(
      { batch: 32, waitingForResources },
      { dedupeKey: "analyze", delayMs, priority: -10 },
    );
  }
}

export function sampleSongs<T>(
  count: number,
  read: (from: number, to: number, limit: number) => T[],
) {
  const end = 2 ** 31;
  const pivot = Math.floor(Math.random() * end);
  const first = read(pivot, end, count);
  return first.length === count ? first : first.concat(read(0, pivot, count - first.length));
}

const seeds = db.prepare<[number, number, number], { source: number }>(`
  SELECT file_id AS source FROM shuffle_songs INDEXED BY shuffle_sample
  WHERE bpm>0 AND sample>=? AND sample<? AND (SELECT 1 FROM shuffle_links LIMIT 1)
    AND EXISTS (SELECT 1 FROM shuffle_links WHERE source=file_id)
  ORDER BY sample LIMIT ?`);
const seedsForTrack = db.prepare<
  [number],
  { source: number }
>(`SELECT id AS source FROM library_media_files
  WHERE track_id=? AND available=1 AND EXISTS(SELECT 1 FROM shuffle_links WHERE source=library_media_files.id)`);
const neighbors = db.prepare<[number], ShuffleLinksRow>(`SELECT * FROM shuffle_links
 WHERE source=? ORDER BY score DESC LIMIT 48`);
const trackFiles = db.prepare<
  [string],
  Pick<LibraryMediaFilesRow, "id" | "track_id">
>(`SELECT id,track_id FROM library_media_files
 WHERE id IN (SELECT value FROM json_each(?)) AND available=1`);

export function continuousLinks(links: ShuffleLinksRow[]) {
  const outgoing = new Map<number, number[]>();
  links.forEach(({ source }, index) => {
    const list = outgoing.get(source) ?? [];
    list.push(index);
    outgoing.set(source, list);
  });
  const next = links.map((link) =>
    (outgoing.get(link.target) ?? []).filter((index) => {
      const candidate = at(links, index);
      const gap = candidate.exit - link.enter;
      return gap >= 15 && gap <= 100 && candidate.target !== link.source;
    }),
  );
  const parents = links.map(() => new Set<number>());
  const children = next.map((row) => new Set(row));
  next.forEach((row, i) => row.forEach((j) => at(parents, j).add(i)));
  const dead = new Set(next.flatMap((row, i) => (row.length && at(parents, i).size ? [] : [i])));
  for (const i of dead) {
    for (const parent of at(parents, i)) {
      const row = at(children, parent);
      row.delete(i);
      if (!row.size) dead.add(parent);
    }
    for (const child of at(children, i)) {
      const row = at(parents, child);
      row.delete(i);
      if (!row.size) dead.add(child);
    }
  }
  const kept = links.flatMap((_, i) => (dead.has(i) ? [] : [i]));
  const remap = new Map(kept.map((i, n) => [i, n]));
  return kept.map((i) => ({
    ...at(links, i),
    next: [...at(children, i)].flatMap((j) => remap.get(j) ?? []),
  }));
}

function neighborhood(seed: number, visited: Set<number>) {
  const files = new Set([seed]);
  const edges: ShuffleLinksRow[] = [];
  for (const file of files) {
    visited.add(file);
    for (const link of neighbors.all(file)) {
      if (files.size < 40) files.add(link.target);
      if (files.has(link.target)) edges.push(link);
    }
  }
  return { files, edges };
}

export function shuffleStation(trackId?: number) {
  if (!audioAnalysisEnabled) return { tracks: [], links: [], remaining: 0 };
  const remaining = pending.get()?.count ?? 0;
  const visited = new Set<number>();
  const starts = trackId
    ? seedsForTrack.all(trackId)
    : sampleSongs(8, (from, to, limit) => seeds.all(from, to, limit));
  for (const seed of starts) {
    if (visited.has(seed.source)) continue;
    const { files, edges } = neighborhood(seed.source, visited);
    if (files.size < 3 || !continuousLinks(edges).length) continue;
    const selected = new Map(
      trackFiles.all(JSON.stringify([...files])).map((f) => [f.track_id, f.id]),
    );
    const tracks = toQueueTracks([...selected.keys()], selected);
    const ids = new Map(
      tracks.map((track) => [selected.get(track.libraryTrackId), track.libraryTrackId]),
    );
    const links = continuousLinks(
      edges.flatMap((edge) => {
        const source = ids.get(edge.source),
          target = ids.get(edge.target);
        return source && target ? [{ ...edge, source, target }] : [];
      }),
    );
    if (links.length) return { tracks, links, remaining };
  }
  return { tracks: [], links: [], remaining };
}
