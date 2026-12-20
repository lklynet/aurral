import * as v from "valibot";
import { db } from "../config/db-sqlite.ts";
import { libraryScanArtworkQueue } from "./jobs/queues.ts";
import { findChangedAlbumIds } from "./libraryArtwork.ts";

export const SCAN_ARTWORK_JOB_BATCH_SIZE = 50;

export const libraryScanArtworkSchema = v.object({
  albumIds: v.array(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
});

function mergeScanArtworkJobs(waiting: unknown, albumIds: readonly number[]) {
  const existing = v.is(libraryScanArtworkSchema, waiting) ? waiting.albumIds : [];
  const merged = [...new Set([...existing, ...albumIds])];
  return merged.length <= SCAN_ARTWORK_JOB_BATCH_SIZE ? { albumIds: merged } : null;
}

export function enqueueScanArtworkAlbums(albumIds: readonly number[]) {
  const unique = [...new Set(albumIds)];
  if (unique.length === 0) return null;
  let lastId: number | null = null;
  db.transaction(() => {
    for (let offset = 0; offset < unique.length; offset += SCAN_ARTWORK_JOB_BATCH_SIZE) {
      const chunk = unique.slice(offset, offset + SCAN_ARTWORK_JOB_BATCH_SIZE);
      lastId = libraryScanArtworkQueue.enqueue(
        { albumIds: chunk },
        chunk.length < SCAN_ARTWORK_JOB_BATCH_SIZE
          ? { mergeInto: (waiting) => mergeScanArtworkJobs(waiting, chunk) }
          : {},
      );
    }
  })();
  return lastId;
}

export function queueFullScanAlbumArtwork(filePaths: Iterable<string>) {
  const albumIds = findChangedAlbumIds(filePaths, { localOnly: true });
  enqueueScanArtworkAlbums([...albumIds]);
  return albumIds.size;
}
