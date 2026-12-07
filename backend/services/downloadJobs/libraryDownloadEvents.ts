import { db } from "../../config/db-sqlite.ts";
import type { DownloadJobsRow } from "../../db/rows.ts";
import { asAppError } from "../../../lib/errors.ts";
import { logger } from "../logger.ts";

export type LibraryDownloadRef = {
  id: string;
  mbid: string | null;
  artistName: string;
  trackName: string;
  albumMbid: string | null;
  artistMbid: string | null;
  requestGroupId: string | null;
};

export type LibraryDownloadsChange = {
  started: LibraryDownloadRef[];
  finished: string[];
};

export const LIBRARY_DOWNLOADS_CHANNEL = "library-downloads";
export const LIBRARY_DOWNLOADS_CHUNK = 500;

const REF_COLUMNS =
  "id, track_mbid, artist_name, track_name, album_mbid, artist_mbid, request_group_id";

type RefRow = Pick<
  DownloadJobsRow,
  | "id"
  | "track_mbid"
  | "artist_name"
  | "track_name"
  | "album_mbid"
  | "artist_mbid"
  | "request_group_id"
>;

const ACTIVE_LIBRARY = "owner_type = 'library' AND status IN ('pending', 'downloading')";

const selectActiveRefsStmt = db.prepare<[], RefRow>(
  `SELECT ${REF_COLUMNS} FROM download_jobs WHERE ${ACTIVE_LIBRARY} ORDER BY created_at ASC, rowid ASC`,
);
const selectActiveByIdsStmt = db.prepare<[string], RefRow>(
  `SELECT ${REF_COLUMNS} FROM download_jobs
   WHERE id IN (SELECT value FROM json_each(?)) AND ${ACTIVE_LIBRARY}`,
);

const announceStmt = db.prepare<[string, string]>(
  `INSERT INTO announced_library_downloads (job_id, ref) VALUES (?, ?)
   ON CONFLICT(job_id) DO UPDATE SET ref = excluded.ref WHERE ref IS NOT excluded.ref`,
);
const forgetStmt = db.prepare<[string]>("DELETE FROM announced_library_downloads WHERE job_id = ?");
const isAnnouncedStmt = db
  .prepare<[string], number>("SELECT 1 FROM announced_library_downloads WHERE job_id = ?")
  .pluck();

const announcedRefsStmt = db.prepare<[string], { job_id: string; ref: string }>(
  "SELECT job_id, ref FROM announced_library_downloads WHERE job_id IN (SELECT value FROM json_each(?))",
);

const forgetAllStmt = db.prepare("DELETE FROM announced_library_downloads");

const settleAnnouncements = db.transaction((ids: string[]) => {
  const started: LibraryDownloadRef[] = [];
  const finished: string[] = [];
  const active = new Map(
    selectActiveByIdsStmt
      .all(JSON.stringify(ids))
      .flatMap(refsFromRow)
      .map((ref) => [ref.id, ref] as const),
  );
  for (const id of ids) {
    const ref = active.get(id);
    if (ref) {
      if (announceStmt.run(id, JSON.stringify(ref)).changes > 0) started.push(ref);
    } else {
      forgetStmt.run(id);
      finished.push(id);
    }
  }
  return { started, finished };
});

// A worker's message reaches clients after the web process may have announced
// the same job again or finished it. The table says which announcement is current.
export function currentWorkerChange({ started, finished }: LibraryDownloadsChange) {
  const announced = new Map(
    announcedRefsStmt
      .all(JSON.stringify([...started.map((ref) => ref.id), ...finished]))
      .map((row) => [row.job_id, row.ref]),
  );
  return {
    started: started.filter((ref) => announced.get(ref.id) === JSON.stringify(ref)),
    finished: finished.filter((id) => !announced.has(id)),
  };
}

export const forgetAnnouncedLibraryDownloads = () => forgetAllStmt.run();

const refsFromRow = ({ id, ...row }: RefRow): LibraryDownloadRef[] =>
  id
    ? [
        {
          id,
          mbid: row.track_mbid || null,
          artistName: row.artist_name,
          trackName: row.track_name,
          albumMbid: row.album_mbid || null,
          artistMbid: row.artist_mbid || null,
          requestGroupId: row.request_group_id || null,
        },
      ]
    : [];

export const getActiveLibraryRefs = () => selectActiveRefsStmt.all().flatMap(refsFromRow);

const isActiveStatus = (status: string) => status === "pending" || status === "downloading";

async function broadcastChange(change: LibraryDownloadsChange) {
  const { websocketService } = await import("../websocketService.ts");
  websocketService.broadcast(LIBRARY_DOWNLOADS_CHANNEL, {
    type: "library_downloads_changed",
    ...change,
  });
}

// Writers note the ids they touched. One microtask after the synchronous
// run, flush reads those ids' committed rows and announces only the
// difference from announced_library_downloads, which every process shares, so
// a rolled-back write, a stale job object or a no-op update announces nothing.
export class LibraryDownloadChanges {
  declare touched: Set<string>;

  constructor() {
    this.touched = new Set();
  }

  note(id: string) {
    if (this.touched.size === 0) queueMicrotask(() => this.flush());
    this.touched.add(id);
  }

  noteDeleted(job: { id: string; playlistType?: string | null; status: string }) {
    if (job.playlistType !== "library") return;
    if (isActiveStatus(job.status) || isAnnouncedStmt.get(job.id) === 1) this.note(job.id);
  }

  flush() {
    const ids = [...this.touched];
    this.touched = new Set();
    let started: LibraryDownloadRef[];
    let finished: string[];
    try {
      ({ started, finished } = settleAnnouncements(ids));
    } catch (error) {
      logger.warn("downloads", "Could not read Library download changes", {
        error: asAppError(error)?.message || String(error),
      });
      return;
    }
    const rounds = Math.max(
      Math.ceil(started.length / LIBRARY_DOWNLOADS_CHUNK),
      Math.ceil(finished.length / LIBRARY_DOWNLOADS_CHUNK),
    );
    for (let round = 0; round < rounds; round++) {
      const from = round * LIBRARY_DOWNLOADS_CHUNK;
      const to = from + LIBRARY_DOWNLOADS_CHUNK;
      broadcastChange({
        started: started.slice(from, to),
        finished: finished.slice(from, to),
      }).catch((error) => {
        logger.warn("downloads", "Could not announce Library download changes", {
          error: asAppError(error)?.message || String(error),
        });
      });
    }
  }
}
