import * as v from "valibot";
import { libraryScanArtworkQueue } from "./jobs/queues.ts";
import { findChangedAlbumIds } from "./libraryArtwork.ts";

export const libraryScanArtworkSchema = v.object({
  albumIds: v.array(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
});

export function mergeScanArtworkJobs(waiting: unknown, albumIds: readonly number[]) {
  const existing = v.is(libraryScanArtworkSchema, waiting) ? waiting.albumIds : [];
  return { albumIds: [...new Set([...existing, ...albumIds])] };
}

export function enqueueScanArtworkAlbums(albumIds: readonly number[]) {
  if (albumIds.length === 0) return null;
  return libraryScanArtworkQueue.enqueue(
    { albumIds: [...albumIds] },
    { mergeInto: (waiting) => mergeScanArtworkJobs(waiting, albumIds) },
  );
}

export function queueFullScanAlbumArtwork(filePaths: Iterable<string>) {
  const albumIds = findChangedAlbumIds(filePaths, { localOnly: true });
  enqueueScanArtworkAlbums([...albumIds]);
  return albumIds.size;
}
